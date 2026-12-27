import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {QueryClient} from '@tanstack/react-query'

// 브라우저·HTTP 경계만 대체해 실제 Thread의 비동기 전이와 Query 캐시를 검사한다.
const entry=new URL('../src/relay.ts',import.meta.url).href
const shim={
  './api':'export const api={};export class ApiError extends Error{constructor(status,code){super(code);this.code=code}}',
  './ui':'export const explain=e=>e.message',
  './bridge':`
    export class HostError extends Error{}
    export const channel={}
    export const listen=(event,cb)=>{channel[event]=cb;return ()=>delete channel[event]}
    export const host=(...args)=>channel.call(...args)`
}
const url=name=>'data:text/javascript,'+encodeURIComponent(shim[name])
const hooks=registerHooks({resolve(specifier,context,next){
  if(context.parentURL===entry){
    if(Object.hasOwn(shim,specifier))return {shortCircuit:true,url:url(specifier)}
    if(specifier.startsWith('./'))return next(specifier+'.ts',context)
  }
  return next(specifier,context)
}})
const {Thread}=await import(entry)
hooks.deregister()
const {api,ApiError}=await import(url('./api'))
const {channel}=await import(url('./bridge'))
function create(){
  const thread=new Thread('project',new QueryClient({defaultOptions:{queries:{retry:false}}}))
  thread.scope={conversation_id:'c',generation:1,project_id:'project',attachments:[],skill_id:null}
  return thread
}
function prompt(text='질문',mode='full'){
  return {turn_id:crypto.randomUUID(),text,mode,utf16_units:text.length,attachments:[],omissions:[]}
}
function pending(t,state='success'){
  const step={state:'pending_approval',proposal:{proposal_id:'proposal',conversation_id:'c',generation:1,
    kind:'run_python',expires_at:Date.now()+60000},summary:[]}
  t.pending=step
  t.messages.push({step})
  channel.call=async()=>({state,execution_id:'e',stderr_tail:state==='failed'?'마지막 오류':null})
  api.get=async()=>({execution_id:'e',project_id:'project',state,references:[],
    report:{state,outputs:state==='success'?[{path:'result.csv',size_bytes:123}]:[]}})
  return step
}
const final={status:'final',answer:'답변',citations:[]}

test('UI-05 질문은 즉시 표시하며 실패 시 초안 복원, 입력 중 추가 초안 보존',async()=>{
  for(const next of ['','새 입력']){
    const t=create()
    const response=Promise.withResolvers()
    api.write=()=>response.promise
    t.draft='질문'
    const done=t.run(()=>t.submit())
    assert.equal(t.draft,'')
    assert.deepEqual(t.messages,[{question:'질문'}])
    t.draft=next
    response.reject(Error('다시 시도'))
    assert.equal(await done,false)
    assert.equal(t.messages.length,0)
    assert.equal(t.draft,next?'질문\n새 입력':'질문')
  }
})

test('UI-05 질문과 조회는 한 단계씩 남기고 전체 문맥 교체·범위 만료 시 이전 복사 차단',async()=>{
  const t=create()
  t.draft='질문'
  api.write=async()=>prompt()
  await t.submit()
  const first=t.preview
  assert.deepEqual(t.messages,[{question:'질문'},{preview:first}])
  assert.equal(t.pasting,false)
  t.previewOpen=true
  t.copied(first)
  assert.equal(t.previewOpen,false)
  t.reply='조회 요청'
  api.write=async()=>({status:'read_result',prompt:prompt('<read_result>{"tool":"list_files","files":[1,2]}</read_result>','delta')})
  await t.submit()
  assert.equal(first.copied,true)
  const read=t.preview
  assert.equal(read.summary,'조회 완료 · list_files 2건')
  api.write=async()=>prompt('전체')
  await t.includeAll()
  assert.equal(t.messages.length,3)
  assert.equal(t.messages[2].preview,t.preview)
  assert.equal(t.preview.prompt.text,'전체')
  t.pasting=false
  t.copied(read)
  assert.equal(t.pasting,false)
  const current=t.preview
  t.invalidate('만료')
  t.copied(current)
  assert.equal(t.pasting,false)
  assert.ok(first.expired&&read.expired&&current.expired)
  assert.equal(t.preview,undefined)
})

test('UI-05 준비 단계는 승인 제안으로만 받고 실행 후 다른 실행·뒤늦은 준비 알림은 무시',async()=>{
  const t=create(),step=pending(t)
  const result=Promise.withResolvers()
  channel.call=()=>result.promise
  api.write=async()=>prompt('결과')
  const done=t.run(()=>t.approve(step))
  const event=channel.execution_progress
  event({proposal_id:'other',phase:'staging'})
  assert.equal(step.phase,undefined)
  for(const phase of ['env_check','env_install','staging','awaiting_approval']){
    event({proposal_id:'proposal',phase})
    assert.equal(step.phase,phase)
    assert.equal(step.state,'reviewing')
    assert.equal(step.executionId,undefined)
  }
  const update={proposal_id:'proposal',execution_id:'e',phase:'running',elapsed_ms:80,cpu_percent:55,peak_memory_bytes:1337,
    stage:'처리 중',current:67,total:200}
  event(update)
  event({proposal_id:'proposal',phase:'env_install'})
  event({...update,execution_id:'elsewhere',current:150})
  assert.equal(step.phase,'running')
  assert.deepEqual(step.progress,update)
  result.resolve({execution_id:'e',state:'success'})
  assert.equal(await done,true)
  assert.equal(step.state,'success')
  assert.equal(channel.execution_progress,undefined)
})

test('UI-05 실행 성공과 원문 준비 실패를 분리하고 같은 키로 준비만 재시도한다',async()=>{
  const t=create(),step=pending(t),calls=[]
  let approvals=0
  channel.call=async()=>{approvals++;return {execution_id:'e',state:'success'}}
  api.write=async(...args)=>{
    calls.push(args)
    assert.equal(step.preparingResult,true)
    assert.equal(step.state,'success')
    if(calls.length===1)throw Error('응답 유실')
    return prompt('결과','delta')
  }
  assert.equal(await t.run(()=>t.approve(step)),true)
  assert.equal(step.state,'success')
  assert.ok(step.prepareFailed&&!step.preparingResult)
  assert.equal(t.preview,undefined)
  await t.run(()=>t.relay(step))
  assert.ok(!step.prepareFailed&&step.relayed)
  assert.equal(step.preview,t.preview)
  assert.ok(calls[0][3])
  assert.deepEqual(calls[0],calls[1])
  t.copied(step.preview)
  t.copied(step.preview)
  await t.relay(step)
  assert.equal(calls.length,2)
  assert.equal(approvals,1)
})

test('UI-05 검증된 결과는 해당 실행 직후 답변에만 연결하며 실패·조회 후에는 생략',async()=>{
  for(const scenario of ['success','failed','read']){
    const t=create(),step=pending(t,scenario==='failed'?'failed':'success')
    api.write=async()=>prompt('결과','delta')
    assert.equal(await t.run(()=>t.approve(step)),true)
    assert.equal(step.stderrTail,scenario==='failed'?'마지막 오류':undefined)
    assert.equal(t.preview,step.preview)
    assert.equal(t.pasting,false)
    api.write=async()=>prompt('전체 결과')
    await t.includeAll()
    assert.equal(step.preview,t.preview)
    t.copied(step.preview)
    if(scenario==='read'){
      api.write=async()=>({status:'read_result',prompt:prompt('조회')})
      t.reply='추가 조회'
      await t.submit()
      t.copied(t.preview)
    }
    t.reply='결과 응답'
    api.write=async()=>final
    await t.submit()
    assert.equal(t.messages.at(-1).execution,scenario==='success'?step.execution:undefined)
    t.draft='추가 요청'
    api.write=async()=>prompt('다음')
    await t.submit()
    t.copied(t.preview)
    t.reply='result.csv'
    api.write=async()=>final
    await t.submit()
    assert.equal(t.messages.at(-1).execution,undefined)
  }
})

test('UI-05 범위 만료 시 게시 결과는 유지하고 전송 원문과 실행 권한만 철회',async()=>{
  const t=create(),step=pending(t)
  api.write=async(_,method)=>{if(method!=='DELETE')throw new ApiError(409,'STALE_SCOPE')}
  assert.equal(await t.run(()=>t.approve(step)),false)
  assert.equal(step.state,'success')
  assert.equal(t.scope,undefined)
  assert.equal(t.preview,undefined)
  assert.ok(!step.prepareFailed&&!step.preparingResult)
})

test('UI-05 준비 중 대화 철회 시 지연 결과는 타임라인에 반영하지 않는다',async()=>{
  const t=create(),step=pending(t)
  const result=Promise.withResolvers(),started=Promise.withResolvers()
  api.write=async()=>{started.resolve();return result.promise}
  const done=t.run(()=>t.approve(step))
  await started.promise
  t.invalidate('만료')
  result.resolve(prompt())
  await done
  assert.equal(step.preview,undefined)
  assert.equal(t.preview,undefined)
})

test('UI-05 중지·배치 실행은 자동 결과 준비 대상에서 제외',async()=>{
  for(const batch of [false,true]){
    const t=create(),step=pending(t,batch?'success':'stopped')
    if(batch){
      step.proposal.kind='run_local_tool'
      step.proposal.batch_id='b'
      const get=api.get
      api.get=async()=>{const item=await get();item.report.batch_id='b';return item}
    }
    let calls=0
    api.write=async()=>{calls++}
    assert.equal(await t.run(()=>t.approve(step)),true)
    assert.equal(calls,0)
    assert.equal(t.preview,undefined)
  }
})
