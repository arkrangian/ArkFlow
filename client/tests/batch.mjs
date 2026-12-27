// Chrome의 네이티브 경계만 합성한다. 브라우저와 로컬 API는 실제 빌드다.
// 이 시험은 코드를 실행하지 않는다. 실제 승인 창, 도구, 격리 실행은 게시 앱 인수에서 검증한다.
import {chrome} from './chrome.mjs'
import {join} from 'node:path'
import {mkdirSync,writeFileSync,readFileSync,readdirSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

const digest=data=>createHash('sha256').update(data).digest('hex')
const environment_sha256=JSON.parse(readFileSync('../server/analysis.lock.json','utf8')).environment_sha256
const {version}=JSON.parse(readFileSync('../version.json','utf8'))
const diagnostic=(stage,code,detail)=>({stage,code,
  diagnostic:'app='+version+' | stage='+stage+' | code='+code+' | env='+environment_sha256.slice(0,12)+' | detail='+detail})
const tool={tool_id:'convert_series',label:'표본 변환',extensions:['.bin'],config_sha256:digest('합성 도구 설정')}
const statsZero={total_bytes:0,head_bytes:0,tail_bytes:0,stored_bytes:0,disk_error:false,drain_incomplete:false}
const baseReport={
  log_stats:{stdout:statsZero,stderr:statsZero},relay_excerpt:{stdout:'',stderr:'',stdout_omitted_bytes:0,stderr_omitted_bytes:0}
}
const frame=(name,meta,code)=>'<arkflow_tool name="'+name+'">\n<meta>'+JSON.stringify(meta)+'</meta>\n'+
  (code?'<code>\n'+code+'</code>\n':'')+'</arkflow_tool>'
const selectionCode=`import arkflow, csv, json
a,b=arkflow.inputs()
pairs=[]
for source in sorted(a.glob('*.csv')):
    with source.open(encoding='utf-8') as f:
        row=next(csv.DictReader(f))
    if row['Condition']=='A':
        name=source.stem+'.bin'
        assert (b/name).is_file()
        pairs.append({'pair_id':source.stem,'source':{'input_id':'src_01','path':source.name},'tool_input':{'input_id':'src_02','path':name}})
(arkflow.output_dir()/'selection.json').write_text(json.dumps({'schema':2,'pairs':pairs}),encoding='utf-8')
`
const sumCode=`import arkflow, csv, json
def values(folder,key):
    pairs=json.loads((folder/'manifest.json').read_text(encoding='utf-8'))['files']
    result={}
    for pair in pairs:
        with (folder/pair['staged_name']).open(encoding='utf-8') as f:
            result[pair['pair_id']]=int(next(csv.DictReader(f))[key])
    return result
a,b=arkflow.inputs()
source=values(a,'Base')
converted=values(b,'Converted')
assert source.keys()==converted.keys()
total=sum(source[k]+converted[k] for k in source)
(arkflow.output_dir()/'summary.csv').write_text(f'Total\\n{total}\\n',encoding='utf-8')
`
const sampleSets=Array.from({length:60},(_,i)=>({
  id:'P'+String(i+1).padStart(3,'0'),condition:i%2===0?'A':'B',value:i+1
}))
const pairs=sampleSets.filter(s=>s.condition==='A').map(s=>({
  pair_id:s.id,source:{input_id:'src_01',path:s.id+'.csv'},tool_input:{input_id:'src_02',path:s.id+'.bin'}
}))
const selected=Buffer.from(JSON.stringify({schema:2,pairs}))
let target
const result=await chrome(async ({wait,send,evaluate:js,shot,stats,evidence,dir,nativeToken,api})=>{
  target=join(evidence,'batch.json')
  const native=async(path,method='GET',data)=>{
    const headers={Authorization:'Bearer '+nativeToken}
    if(method!=='GET')headers['Idempotency-Key']=randomUUID()
    if(data!==undefined)headers['Content-Type']='application/json'
    const res=await fetch(api+'/api/v1'+path,{method,headers,body:JSON.stringify(data)})
    const out=await res.json()
    assert.ok(res.ok,method+' '+path+' '+res.status+' '+(out.error?.code??'')+' '+(out.error?.message??''))
    return out
  }
  const take=async command=>{
    const signature='m=>m.command==='+JSON.stringify(command)
    await wait('sent.some('+signature+')')
    return js('sent.splice(sent.findIndex('+signature+'),1)[0]')
  }
  const reply=(msg,out)=>js('deliver({data:'+JSON.stringify({ok:true,request_id:msg.request_id,result:out})+'})')
  const click=async id=>{
    const selector='by('+JSON.stringify(id)+')'
    await wait(selector+'&&!'+selector+'.disabled')
    // 연속 프레임과 히트 테스트로 대상을 확인한다.
    const {x,y}=await js(`(async()=>{
      const el=${selector}
      el.scrollIntoView({block:'nearest'})
      let last=''
      const end=performance.now()+15000
      while(performance.now()<end){
        await new Promise(requestAnimationFrame)
        const r=el.getBoundingClientRect(),next=[r.left,r.top,r.width,r.height].join(',')
        const x=r.left+r.width/2,y=r.top+r.height/2
        if(last===next&&r.width&&r.height&&el.contains(document.elementFromPoint(x,y)))return {x,y}
        last=next
      }
      throw Error('클릭 위치를 확인할 수 없습니다. '+el.dataset.testid)
    })()`)
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y})
    for(const type of ['mousePressed','mouseReleased'])
      await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1})
  }
  const attach=async()=>{
    for(const [i,folder] of ['Group_A','Group_B'].entries()){
      await click('ai-attach')
      await click('ai-pick-folder-'+folder)
      await wait('by("ai-feed").dataset.attachments==="'+(i+1)+'"&&!by("ai-attach").disabled')
    }
  }
  const submit=async text=>{
    await wait('by("ai-input").value===""')
    await click('ai-input')
    await send('Input.insertText',{text})
    await wait('by("ai-input").value==='+JSON.stringify(text))
    // 전송 영역을 덮은 일시 알림이 사라진 다음 실제 포인터를 보낸다.
    await wait('!qa("[data-sonner-toast]")')
    await click('ai-send')
  }
  const copy=async()=>{
    await wait('by("ai-copy-now")&&!by("ai-copy-now").disabled')
    assert.equal(await js('!!by("ai-preview")'),false)
    await click('ai-preview-again')
    await wait('by("ai-prompt-text")')
    const text=await js('by("ai-prompt-text").value')
    assert.ok(text.length>0&&text.length<=240000)
    await click('ai-copy')
    await wait('!by("ai-preview")||by("ai-copy-done")')
    if(await js('!!by("ai-copy-done")')){
      await send('Input.dispatchKeyEvent',{type:'rawKeyDown',code:'KeyC',key:'c',modifiers:2,windowsVirtualKeyCode:67})
      await send('Input.dispatchKeyEvent',{type:'keyUp',code:'KeyC',key:'c',modifiers:2,windowsVirtualKeyCode:67})
      await click('ai-copy-done')
    }
    await wait('!by("ai-preview")&&by("ai-reply").getAttribute("aria-pressed")==="true"')
    return text
  }
  const clear=async()=>{
    await click('ai-new')
    await click('ai-new-confirm')
    await wait('by("ai-feed").dataset.attachments==="0"&&!qa(".modal")')
  }
  await click('new-project')
  await click('name-confirm')
  await click('open-data')
  await wait('qa(".file-row")')
  const projects=join(dir,'Workspace','projects')
  const [projectId]=readdirSync(projects)
  assert.match(projectId,/^[a-f0-9-]{36}$/)
  const base=join(projects,projectId),store=join(base,'Data_Folder')
  for(const folder of ['Group_A','Group_B'])mkdirSync(join(store,folder))
  for(const {id,condition,value} of sampleSets){
    writeFileSync(join(store,'Group_A',id+'.csv'),'Condition,Base\n'+condition+','+value+'\n',{flag:'wx'})
    writeFileSync(join(store,'Group_B',id+'.bin'),Buffer.from([value,0,1]),{flag:'wx'})
  }
  await click('settings')
  await click('settings-tools')
  const list=await take('tool_settings')
  assert.deepEqual(list.payload,{project_id:projectId,action:'list'})
  await reply(list,{tools:[]})
  await click('tools-manage')
  const denied=await take('tool_settings')
  const blocked=diagnostic('Stage','PATH_BLOCKED','access_denied')
  await js('deliver({data:'+JSON.stringify({ok:false,request_id:denied.request_id,error:blocked})+'})')
  await wait('by("diagnostic-copy")&&qa(".notice")?.textContent.includes("접근 권한")')
  await js('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async()=>{throw Error()}}});true')
  await click('diagnostic-copy')
  await wait('by("diagnostic-text")?.value&&document.activeElement===by("diagnostic-text")')
  assert.equal(await js('by("diagnostic-text").value'),blocked.diagnostic)
  assert.equal(await js('by("diagnostic-text").selectionEnd-by("diagnostic-text").selectionStart'),blocked.diagnostic.length)
  await js('delete navigator.clipboard')
  stats.diagnosticFallback=true
  await click('tools-manage')
  const manage=await take('tool_settings')
  assert.deepEqual(manage.payload,{project_id:projectId,action:'manage'})
  assert.deepEqual(await native('/tools/catalog','PUT',{tools:[tool]}),{count:1})
  await reply(manage,{tools:[tool]})
  await wait('by("tool-convert_series")')
  await shot('batch-tools')
  for(const type of ['rawKeyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
  await wait('!qa(".modal")')

  let eventId=0
  const approvals=new Set()
  const approve=async kind=>{
    await wait('by("ai-approve")')
    assert.equal(await js('sent.some(m=>m.command==="review_proposal")'),false)
    await click('ai-approve')
    const request=await take('review_proposal')
    const {proposal_id,generation}=request.payload
    assert(!approvals.has(proposal_id))
    approvals.add(proposal_id)
    const path='/proposals/'+proposal_id
    const proposal=await native(path)
    assert.equal(proposal.kind,kind)
    assert.equal(proposal.state,'pending_approval')
    const isPython=kind==='run_python'
    const envelope=await native(path+'/prepare','POST',isPython?{generation,environment_sha256}:{generation})
    const bytes=Buffer.from(envelope.plan_bytes_base64,'base64')
    assert.equal(digest(bytes),envelope.plan_sha256)
    const plan=JSON.parse(bytes)
    assert.equal(plan.project_id,projectId)
    assert.equal(plan.proposal_id,proposal_id)
    assert.equal(plan.generation,generation)
    const manifest=JSON.parse(Buffer.from(plan.manifest_bytes_base64,'base64'))
    assert.equal(digest(Buffer.from(plan.manifest_bytes_base64,'base64')),plan.manifest_sha256)
    const {execution_id}=plan
    const emit=payload=>js('deliver({data:'+JSON.stringify({event:'execution_progress',seq:++eventId,payload})+'})')
    const phases=isPython?[['env_check','분석 환경 확인 중'],['env_install','최초 분석 환경 설치 중']]:[]
    for(const [phase,label] of [...phases,['staging','입력 파일 준비 중'],['awaiting_approval','승인 창 확인 대기 중']]){
      await emit({phase,proposal_id})
      await wait('[...document.querySelectorAll(".step-title")].at(-1)?.innerText.includes('+JSON.stringify(label)+')')
      assert.equal(await js('!!by("ai-stop")'),false)
    }
    const receipt=await native(path+'/consume','POST',{generation,plan_sha256:envelope.plan_sha256,execution_id})
    assert.equal(receipt.first_consume,true)
    if(isPython){
      await emit({phase:'running',proposal_id,execution_id,current:100,total:200,stage:'행 집계',elapsed_ms:320,cpu_percent:10,peak_memory_bytes:12000000})
      await wait('by("ai-progress-count")?.textContent==="100 / 200 (50%)"&&qa(".progress-note progress")?.value===100&&by("ai-stop")')
      stats.proposalAndRunProgress=true
    }
    const finish=async (outputs,state='success')=>{
      const report={...baseReport,state,outputs,exit_code:state==='success'?0:1}
      if(!isPython)report.batch_id=plan.batch_id
      if(state!=='success')report.error_code=state==='failed'?'TOOL_FAILED':'STOPPED'
      const result=await native('/executions/'+execution_id+'/finish','POST',report)
      assert.equal(result.state,state)
      const failure=state==='failed'?diagnostic('Run','PROCESS_ERROR','process_error'):null
      await reply(request,{execution_id,state,...failure})
      await wait('[...document.querySelectorAll(".step-card")].at(-1)?.dataset.state==='+JSON.stringify(state))
      if(failure){
        await wait('by("ai-error")?.textContent.includes("실행 로그")&&by("diagnostic-copy")')
        await js('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.diagnosis=text}}});true')
        await click('diagnostic-copy')
        await wait('window.diagnosis')
        assert.equal(await js('window.diagnosis'),failure.diagnostic)
        await js('delete navigator.clipboard')
        stats.diagnosticCopy=true
      }
      return result
    }
    const progress=async current=>{
      const payload={proposal_id,execution_id,stage:current+' / 30 변환 · 완료 '+(current-1)+' · 실패 0 · 남음 '+(31-current),current:current-1,total:30,completed:current-1,remaining:31-current,
        failed:0,output_bytes:(current-1)*24,elapsed_ms:current*100,cpu_percent:12,peak_memory_bytes:4000000}
      await emit(payload)
      await wait('[...document.querySelectorAll("[data-testid=ai-batch-counts]")].at(-1)?.innerText.includes("'+current+' / 30")')
    }
    return {plan,manifest,finish,progress}
  }
  const saveOutput=(dir,path,data)=>{
    const bytes=Buffer.from(data)
    writeFileSync(join(dir,path),bytes,{flag:'wx'})
    return {path,size_bytes:bytes.length,sha256:digest(bytes)}
  }
  const python=async (code,name,data)=>{
    const operation=await approve('run_python')
    const {plan,finish,manifest}=operation
    assert.equal(plan.code,code)
    const output=join(base,'.internal','staging',plan.execution_id,'output')
    mkdirSync(output,{recursive:true})
    const result=await finish([saveOutput(output,name,data)])
    assert.equal(digest(readFileSync(join(store,'output',plan.execution_id,name))),digest(data))
    return {plan,manifest,result}
  }
  const analyses=[]
  let lastSummary
  for(const interruption of ['none','failed','stopped']){
    if(analyses.length)await clear()
    const before=approvals.size
    await attach()
    await submit('두 폴더에서 Condition A만 선별해서 변환하고 짝별 Base와 Converted 합계를 구해 주세요.')
    const question=await copy()
    for(const value of ['src_01','src_02','Condition',tool.tool_id])assert.ok(question.includes(value),value)
    const inputs=['src_01','src_02']
    await submit(frame('run_python',{inputs,explanation:'두 폴더에서 조건을 확인합니다.'},selectionCode))
    const first=await python(selectionCode,'selection.json',selected)
    assert.deepEqual(first.manifest.map(f=>f.files.length),[60,60])
    const selection=first.result.references.find(r=>r.kind==='selection')
    assert.ok(selection)
    await wait('by("ai-copy-now")?.textContent.trim()==="실행 결과 복사"&&!by("ai-copy-now").disabled')
    assert.equal(await js('document.querySelectorAll("[data-testid=ai-current]").length'),1)
    assert.equal(await js('document.querySelectorAll("[data-testid=ai-history]").length'),1)
    assert.equal(await js('!!by("ai-result-prepare")'),false)
    stats.autoPrepared=true
    const next=await copy()
    assert.ok(next.includes(selection.reference_id)&&next.includes('selection_ref'))
    await submit(frame('run_local_tool',{explanation:'선별한 파일만 순서대로 변환합니다.',
      tool_id:tool.tool_id,selection_ref:selection.reference_id}))
    await wait('by("ai-batch-counts")?.innerText.includes("남은 30개")')
    assert.equal(await js('!!by("ai-export")'),false)
    let op=await approve('run_local_tool')
    const {batch_id,proposal_id,execution_id,manifest_sha256,selection_sha256,source_execution_id}=op.plan
    const id=batch_id
    assert.equal(source_execution_id,first.plan.execution_id)
    assert.equal(selection_sha256,digest(selected))
    assert.deepEqual(op.plan.pairs.map(p=>p.pair_id),pairs.map(p=>p.pair_id))
    const journal=join(base,'.internal','executions',id,'batch.json')
    const published=join(store,'output',id)
    const items=pairs.map(({pair_id})=>({pair_id,state:'pending'}))
    const head={batch_id,project_id:projectId,tool_id:tool.tool_id,config_sha256:tool.config_sha256,
      manifest_sha256,selection_sha256,source_execution_id}
    const outputs=[]
    const produce=(from,to)=>{
      for(let index=from;index<to;index++){
        const row=items[index]
        assert.equal(row.state,'pending')
        const pair=pairs[index]
        const value=readFileSync(join(store,'Group_B',pair.tool_input.path))[0]
        mkdirSync(join(published,row.pair_id),{recursive:true})
        const out=saveOutput(published,row.pair_id+'/result.csv','Record,Converted\n'+row.pair_id+','+(value*2)+'\n')
        outputs.push(out)
        Object.assign(row,{state:'success',child_execution_id:randomUUID(),proposal_id:op.plan.proposal_id,
          execution_id:op.plan.execution_id,sha256:out.sha256,size_bytes:out.size_bytes})
      }
    }
    const writeJournal=()=>writeFileSync(journal,JSON.stringify({...head,items}))
    produce(0,14)
    await op.progress(15)
    if(interruption==='none')await shot('batch-progress')
    if(interruption!=='none'){
      if(interruption==='stopped'){
        await click('ai-stop')
        const stopped=await take('stop_execution')
        assert.equal(stopped.payload.execution_id,execution_id)
        await native('/executions/'+execution_id+'/stop','POST')
        await reply(stopped,{stopped:true})
      }
      items[14].state=interruption
      writeJournal()
      const partial=await op.finish(outputs,interruption)
      assert.equal(partial.report.outputs.length,14)
      assert.equal(partial.references.length,0)
      await wait('by("ai-resume")?.innerText.includes("16개")')
      assert.equal(await js('!!by("ai-connect-results")'),false)
      assert.equal(await js('!!by("ai-copy-now")||!!by("ai-result-prepare")'),false)
      assert.equal(readdirSync(published).length,14)
      await shot('batch-'+interruption)
      if(interruption==='stopped'){
        await clear()
        await attach()
        await click('ai-resumable')
        const request=await take('list_resumable')
        assert.equal(request.payload.project_id,projectId)
        await reply(request,{batches:[{batch_id,tool_id:tool.tool_id,completed:14,total:30}]})
        await click('ai-resume-'+batch_id)
      }else await click('ai-resume')
      await wait('by("ai-approve")&&[...document.querySelectorAll("[data-testid=ai-batch-counts]")].at(-1).innerText.includes("남은 16개")')
      op=await approve('run_local_tool')
      assert.equal(op.plan.batch_id,batch_id)
      assert.notEqual(op.plan.execution_id,execution_id)
      assert.notEqual(op.plan.proposal_id,proposal_id)
      assert.equal(op.plan.completed_count,14)
      for(const out of outputs)assert.equal(digest(readFileSync(join(published,out.path))),out.sha256)
      items[14].state='pending'
      await op.progress(15)
    }
    produce(14,30)
    writeJournal()
    const converted=await op.finish(outputs)
    assert.equal(converted.references.length,2)
    assert.equal(new Set(outputs.map(o=>o.path)).size,30)
    assert.equal(readdirSync(published).length,30)
    assert.equal(new Set(items.map(row=>row.child_execution_id)).size,30)
    for(const out of outputs)assert.equal(digest(readFileSync(join(published,out.path))),out.sha256)
    const generation=Number(await js('by("ai-feed").dataset.generation'))
    await click('ai-connect-results')
    assert.equal(Number(await js('by("ai-feed").dataset.generation')),generation)
    await click('ai-connect-confirm')
    const summary=await copy()
    assert.equal(Number(await js('by("ai-feed").dataset.generation')),generation+1)
    const viewsSection=JSON.parse(summary.match(/<views>(.*?)<\/views>/s)[1])
    const assigned=JSON.parse(summary.match(/<scope>(.*?)<\/scope>/s)[1])
    assert.deepEqual(assigned.map(a=>a.id),['src_03','src_04'])
    assert.deepEqual(viewsSection.inputs,{src_03:'selected_source',src_04:'converted_results'})
    assert.deepEqual(viewsSection.pair_ids,pairs.map(pair=>pair.pair_id))
    assert.equal(viewsSection.missing,0)
    const representatives=Array.from(summary.matchAll(/<representative>(.*?)<\/representative>/gs),m=>JSON.parse(m[1]))
    for(const [input_id,header] of [['src_03','Base'],['src_04','Converted']]){
      const sample=representatives.find(row=>row.input_id===input_id)
      assert.ok(sample&&JSON.stringify(sample.samples).includes(header),'재프로파일링 누락 '+header)
    }
    await submit(frame('run_python',{inputs:Object.keys(viewsSection.inputs),explanation:'검증한 짝별로 합산합니다.'},sumCode))
    const views=['selected_source','converted_results'].map(name=>JSON.parse(readFileSync(
      join(base,'.internal','executions',batch_id,'views',name,'manifest.json'))))
    const [sources,targets]=views.map(view=>{
      assert.equal(view.schema,2)
      assert.equal(view.files.length,30)
      return new Map(view.files.map(row=>{
        const data=readFileSync(join(store,row.source_path))
        assert.equal(digest(data),row.source_sha256)
        return [row.pair_id,Number(data.toString().split('\n')[1].split(',')[1])]
      }))
    })
    const total=[...sources].reduce((sum,[key,n])=>sum+n+targets.get(key),0)
    assert.equal(total,2700)
    const aggregate=await python(sumCode,'summary.csv','Total\n'+total+'\n')
    assert.deepEqual(aggregate.manifest.map(input=>input.files.length),[31,31])
    lastSummary=aggregate.plan.execution_id
    const count=approvals.size-before
    assert.equal(count,interruption==='none'?3:4)
    analyses.push({interruption,scopeFiles:120,selected:30,kept:interruption==='none'?0:14,
      resumed:interruption==='none'?0:16,reviewRequests:count,converted:outputs.length,sum:total,profiled:true})
    if(interruption==='none')await shot('batch-summary')
    await click('ai-attachment-src_03')
    await wait('by("ai-feed").dataset.attachments==="0"&&!by("ai-attach").disabled')
    assert.equal(await js('!!by("ai-error")'),false)
  }
  stats.scenarios=analyses
  assert(await js('by("data-check-output").disabled'))
  await click('entry-output')
  await wait('document.querySelectorAll(".file-row").length===9')
  assert(await js('document.querySelectorAll(".file-choice input:disabled").length===9'))
  const names=await js('[...document.querySelectorAll(".file-row")].map(el=>el.querySelector(".truncate").textContent)')
  assert.equal(names.filter(n=>/^\d{2}-\d{2} \d{2}:\d{2} · 일괄 변환 · 30개 완료$/.test(n)).length,3)
  assert.equal(names.filter(n=>/^\d{2}-\d{2} \d{2}:\d{2} · Python 분석 · 결과 1개$/.test(n)).length,6)
  await shot('batch-output-labels')
  const summary='entry-output/'+lastSummary
  await click(summary)
  await wait('qa(".crumb .cur")?.textContent.includes("Python 분석 · 결과 1개")')
  assert.equal(await js('qa(".crumb .cur").title'),lastSummary)
  await click(summary+'/summary.csv')
  await wait('qa(".preview-body td")?.textContent==="2700"')
  assert(await js('by("data-check-output/'+lastSummary+'/summary.csv").disabled'))
  assert(await js('!by("preview-open-csv-sheet").disabled && !by("preview-export-csv-xlsx").disabled'))
  stats.resultLabels={batch:3,python:6,uuidNavigation:true,outputAttachmentBlocked:true,csvActions:true}
  stats.nativeBoundary='브라우저 시험용 합성 네이티브 응답 · 실제 격리 실행은 EXE 별도 시험'
})
writeFileSync(target,JSON.stringify(result,null,2)+'\n')
console.log(result)
