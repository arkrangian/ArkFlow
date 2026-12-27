import {proposalSummary,resultTargets} from './batchLogic'
import {createContext,useContext,useSyncExternalStore} from 'react'
import {useMutation,type QueryClient} from '@tanstack/react-query'
import {api,ApiError} from './api'
import {host,listen,HostError} from './bridge'
import {explain} from './ui'
import type {Citation,Execution,Prompt,Proposal,Scope,Operations,SkillHead,Entry,Node,Table} from './schema'
import {checkedPrompt,attachmentPlan,targetKey,submission,reviewScope,source,type Target,type Review,type Submission} from './assistantLogic'

export const skillsQuery={queryKey:['skills'],queryFn:({signal}:{signal:AbortSignal})=>api.page<SkillHead>('/skills',signal)}
export type Progress={
  proposal_id:string,execution_id:string,stage?:string,current?:number,total?:number,
  elapsed_ms:number,cpu_percent:number,peak_memory_bytes:number,
  completed?:number,failed?:number,remaining?:number,output_bytes?:number,metric?:{name:string,value:number}
}
export type Step={
  proposal:Proposal,state:string,progress?:Progress,execution?:Execution,stopping?:boolean,
  executionId?:string,summary:string[],error?:string,relayed?:boolean,
  preview?:Preview,preparingResult?:boolean,prepareFailed?:boolean,phase?:string,stderrTail?:string
}
type Message={question:string}|{answer:string,citations:Citation[],scope:Scope,targets:Target[],execution?:Execution}|{step:Step}|{preview:Preview}
export type Preview={prompt:Prompt,title:string,summary?:string,copied?:boolean,expired?:boolean}

const previewOf=(m:Message)=>'preview'in m?m.preview:'step'in m?m.step.preview:undefined

// 서버가 이번 조회에 생성한 블록의 표시용 건수만 읽는다. 답변과 파일 경로는 해석하지 않는다.
function readSummary({text}:Prompt){
  const block=/<read_result>(.*?)<\/read_result>/s.exec(text)
  if(block)try{
    const page=JSON.parse(block[1])
    switch(page.tool){
      case 'read_memo':return '조회 완료 · read_memo'
      case 'list_files':case 'read_columns':case 'read_csv_slice':case 'read_table':{
        const rows=page.files??page.columns??page.rows??page.records
        if(Array.isArray(rows))return '조회 완료 · '+page.tool+' '+rows.length.toLocaleString('ko')+'건'
      }
    }
  }catch{ /* 조회 형식이 달라도 원문은 유지한다. */ }
  return '조회 완료'
}

// 문서와 패널의 수명은 독립적이다. 응답은 요청 당시 프로젝트의 대화에만 기록한다.
export class Thread {
  scope?:Scope
  targets:Target[]=[]
  messages:Message[]=[]
  draft=''
  reply=''
  pasting=false
  review?:Review
  private epoch=0
  private attempt?:Submission
  private continuation?:string
  waiting?:Prompt
  preview?:Preview
  previewOpen=false
  pending?:Step
  reviewing=false
  busy=false
  error=''
  diagnostic?:string
  private version=0
  private subscribers=new Set<()=>void>()
  private resultKeys=new WeakMap<Step,string>()
  readonly project:string
  private client:QueryClient
  constructor(project:string,client:QueryClient){this.project=project;this.client=client}
  subscribe=(fn:()=>void)=>{this.subscribers.add(fn);return ()=>{this.subscribers.delete(fn)}}
  snapshot=()=>this.version
  notify=()=>{this.version++;for(const f of this.subscribers)f()}
  attachmentSnapshot=()=>[this.scope?.conversation_id,this.scope?.generation,this.editable,!!this.review].join('/')
  get editable(){return !!this.project&&!this.busy&&!this.reviewing}
  get key(){return ['assistant',this.project,this.scope?.conversation_id,this.scope?.generation]}
  get attachments(){return this.scope?.attachments??[]}
  private resetTurn(reason:string,keepMode=false){
    if(this.preview){
      if(reason==='delivered')this.preview.copied=true
      else this.preview.expired=true
    }
    this.attempt=undefined
    if(this.pending)this.pending.state=reason
    this.pending=undefined
    this.waiting=undefined
    this.preview=undefined
    this.previewOpen=false
    if(!keepMode)this.pasting=false
  }
  private async discard(s:Scope){
    try{await api.write('/conversations/'+s.conversation_id,'DELETE',{generation:s.generation})}
    catch(e){if(!(e instanceof ApiError&&['EXPIRED','STALE_SCOPE','NOT_FOUND'].includes(e.code)))throw e}
  }
  leave(){
    const old=this.scope
    if(!old&&!this.busy)return
    this.invalidate('프로젝트 전환으로 이전 대화의 첨부 권한을 해제했습니다.')
    if(old)void this.discard(old).catch(()=>{})
  }
  invalidate(message:string,retain=true){
    this.epoch++
    this.expirePreviews()
    if(!retain)this.review=undefined
    else if(this.scope&&(this.attachments.length||this.scope.skill_id))
      this.review=reviewScope(this.scope,this.targets)

    this.resetTurn('invalidated',retain)
    this.continuation=undefined
    this.client.removeQueries({queryKey:this.key})
    this.scope=undefined
    this.targets=[]
    this.diagnostic=undefined
    this.error=message
    this.notify()
  }
  async run(action:()=>Promise<void>){
    if(!this.editable)return false
    const epoch=this.epoch
    this.busy=true
    this.error=''
    this.diagnostic=undefined
    this.notify()
    try{await action();return true}
    catch(error){
      if(epoch!==this.epoch)return false
      if((error instanceof ApiError||error instanceof HostError)&&error.code==='EXPIRED'){
        this.resetTurn('invalidated',true)
        this.error='실행 제안이 만료되었습니다. 새 제안을 요청해 주세요.'
      }else if((error instanceof ApiError||error instanceof HostError)&&error.code==='STALE_SCOPE'){
        const previous=this.scope
        this.invalidate('첨부 범위가 변경되었습니다. 원본을 다시 확인해 주세요.')
        if(previous)void this.discard(previous).catch(()=>{})
      }else{
        this.error=explain(error)
        if(error instanceof HostError)this.diagnostic=error.diagnostic
      }
      return false
    }finally{this.busy=false;this.notify()}
  }
  async clear(){
    if(this.scope)await this.discard(this.scope)
    this.invalidate('',false)
    this.messages=[]
    this.draft=this.reply=''
  }
  has(target:Target){return this.targets.findIndex(t=>targetKey(target)===targetKey(t))}
  private async initialize(targets:Target[],choice?:string|null){
    // null은 명시적인 ‘스킬 없음’이다. 기본값은 새 대화 최초 요청에서 한 번만 결정한다.
    const epoch=this.epoch
    const defaults=choice===undefined&&!this.scope?await this.client.fetchQuery(skillsQuery):undefined
    const skill_id=choice!==undefined?choice:this.scope?this.scope.skill_id:
      defaults?.items.find(x=>x.is_default)?.id??null
    if(epoch!==this.epoch)throw Error('대화가 변경되었습니다.')
    const fresh=!this.scope
    let s=this.scope??await api.write<Scope>('/projects/'+this.project+'/conversations','POST')
    if(s.project_id!==this.project)throw Error('프로젝트를 확인해 주세요.')
    try{
      await this.client.cancelQueries({queryKey:this.key})
      if(epoch!==this.epoch)throw Error('대화가 변경되었습니다.')
      if(!fresh||targets.length||skill_id!==s.skill_id){
        const updated=await api.write<Scope>('/conversations/'+s.conversation_id+'/scope','PUT',{
          expected_generation:s.generation,targets,skill_id
        })
        if(updated.project_id!==this.project||updated.conversation_id!==s.conversation_id||
           s.generation>=updated.generation||updated.attachments.length!==targets.length||updated.skill_id!==skill_id)
          throw new ApiError(409,'STALE_SCOPE','대화 범위를 다시 확인해 주세요.')
        s=updated
      }
      if(epoch!==this.epoch)throw Error('대화가 변경되었습니다.')
    }catch(error){
      if(fresh||epoch!==this.epoch)void this.discard(s).catch(()=>{})
      throw error
    }
    this.expirePreviews()
    this.resetTurn('invalidated',true)
    this.continuation=undefined
    this.targets=targets
    this.scope=s
    this.review=undefined
    this.client.setQueryData([...this.key,'scope'],s)
    return s
  }
  private async current(){
    if(this.review)throw Error('변경된 첨부를 다시 확인하거나 목록을 지워 주세요.')
    return this.scope??this.initialize([])
  }
  async set(targets:Target[],skill_id?:string|null){
    if(this.review)throw Error('이전 첨부 목록을 먼저 확인해 주세요.')
    await this.initialize(targets,skill_id)
  }
  async recheck(dirty:(id:string)=>boolean){
    const review=this.review
    if(!review)return
    const base='/projects/'+this.project
    const unavailable=()=>Error('목록에서 원본을 찾을 수 없거나 변경 사항이 있습니다. 저장 상태를 확인하거나 목록을 지운 뒤 다시 선택해 주세요.')
    const targets:Target[]=[]
    for(const {target} of review.selection){
      if(!target)continue
      if(target.kind==='table'){
        const tables=await this.client.fetchQuery({queryKey:['tables',this.project],staleTime:0,
          queryFn:({signal})=>api.page<Table>(base+'/tables',signal)})
        const table=tables.items.find(t=>t.id===target.table_id)
        if(!table||table.good_version!==table.attempted_version||table.spec.needs_review||table.error_code||dirty(table.document_id))
          throw unavailable()
        targets.push({...target,version:table.attempted_version})
      }else if(target.kind==='memo'){
        const memo=await this.client.fetchQuery({queryKey:['tree',this.project,'check',target.document_id],staleTime:0,
          queryFn:({signal})=>api.get<Node>('/documents/'+target.document_id,signal)})
        if(memo.project_id!==this.project||memo.kind!=='memo'||dirty(memo.id))throw unavailable()
        targets.push({...target,version:memo.version})
      }else{
        const parent=target.path.split('/').slice(0,-1).join('/')
        const dir=await this.client.fetchQuery({queryKey:['data',this.project,parent],staleTime:0,
          queryFn:({signal})=>api.page<Entry>(base+'/data?path='+encodeURIComponent(parent),signal)})
        const row=dir.items.find(f=>f.path===target.path&&f.kind===target.kind)
        if(row)targets.push(source(row))
        else if(!target.path&&target.kind==='folder'&&dir.entry_version)targets.push({...target,entry_version:dir.entry_version})
        else throw unavailable()
      }
    }
    if(this.review!==review)return
    if(review.skill_id){
      const skills=await this.client.fetchQuery({...skillsQuery,staleTime:0})
      if(!skills.items.some(s=>s.id===review.skill_id))throw unavailable()
    }
    if(this.review===review)await this.initialize(targets,review.skill_id)
  }
  async attachSavedTable(target:Extract<Target,{kind:'table'}>,revoked:boolean){
    if(!revoked)return this.add(target)
    // 저장 시 서버에서 이 문서를 참조한 대화 전체의 권한이 사라진다.
    if(this.targets.length!==1||this.has(target)<0){
      this.invalidate('시트가 변경되었습니다. 이전 첨부 목록을 다시 확인해 주세요.')
      return
    }
    const skill=this.scope?.skill_id
    this.invalidate('',false)
    const epoch=this.epoch
    try{await this.set([target],skill)}
    catch(error){
      if(epoch===this.epoch)this.error=explain(error)
      throw error
    }
  }
  async add(target:Target){
    if(this.has(target)>=0)throw Error('이미 첨부되어 있습니다.')
    await this.addMany([target])
  }
  async addMany(targets:Target[]){
    if(this.review)throw Error('이전 첨부 목록을 먼저 확인해 주세요.')
    await this.set(attachmentPlan(this.targets,targets,this.attachments))
  }
  // 한 쌍으로 승인한 가상 폴더를 해제할 때도 같은 요청에서 둘 다 해제한다.
  linked(index:number){
    const target=this.targets[index]
    if(target?.kind!=='result')return []
    for(const m of this.messages){
      if(!('step'in m)||!m.step.execution?.report?.batch_id)continue
      const refs=m.step.execution.references.map(r=>r.reference_id)
      if(refs.includes(target.reference_id))return refs
    }
    return []
  }
  remove(index:number){
    const refs=this.linked(index)
    return this.set(this.targets.filter((t,i)=>i!==index&&!(t.kind==='result'&&refs.includes(t.reference_id))))
  }
  private expirePreviews(){
    for(const message of this.messages){
      const preview=previewOf(message)
      if(preview)preview.expired=true
    }
  }
  private show(prompt:Prompt,title:string,step?:Step,summary?:string){
    const preview={prompt:checkedPrompt(prompt,this.attachments),title,summary}
    if(step)step.preview=preview
    else this.messages.push({preview})
    this.preview=preview
    this.previewOpen=false
    this.waiting=prompt
  }
  async includeAll(){
    const preview=this.preview,s=this.scope
    if(!preview||preview.expired||!s)return
    const prompt=await api.write<Prompt>('/conversations/'+s.conversation_id+'/prompt','POST',{
      generation:s.generation,question:'',full_context:true,rebuild_turn_id:preview.prompt.turn_id
    })
    if(this.scope!==s||this.preview!==preview)return
    if(prompt.mode!=='full')throw Error('전체 문맥을 다시 확인해 주세요.')
    const replacement={...preview,prompt:checkedPrompt(prompt,this.attachments),copied:false}
    const message=this.messages.find(m=>previewOf(m)===preview)
    if(!message)throw Error('전송할 단계가 변경되었습니다.')
    if('preview'in message)message.preview=replacement
    else if('step'in message)message.step.preview=replacement
    preview.expired=true
    this.preview=replacement
    this.previewOpen=false
    this.waiting=prompt
    this.attempt=undefined
  }
  copied(preview:Preview){
    if(preview!==this.preview||preview.expired)return
    preview.copied=true
    this.previewOpen=false
    this.pasting=true
    this.notify()
  }
  private async ask(){
    const message={question:this.draft}
    this.messages.push(message)
    this.draft=''
    this.notify()
    let confirmed=false
    try{
      const s=await this.current()
      if(this.scope!==s)return
      const prompt=await api.write<Prompt>('/conversations/'+s.conversation_id+'/prompt','POST',{
        generation:s.generation,question:message.question,continue_from:this.continuation
      })
      if(this.scope!==s)return
      checkedPrompt(prompt,this.attachments)
      this.resetTurn('invalidated')
      this.continuation=undefined
      this.show(prompt,'프롬프트 복사')
      confirmed=true
    }finally{
      // 응답을 기다리는 동안 사용자가 다음 초안을 썼다면 두 입력 모두 남긴다.
      const index=this.messages.indexOf(message)
      if(!confirmed&&index!==-1){
        this.messages.splice(index,1)
        this.draft=message.question+(this.draft?'\n'+this.draft:'')
      }
    }
  }
  async submit(){
    if(!this.pasting)return this.ask()
    const s=await this.current()
    if(this.scope!==s)return
    const reply=this.reply,turn=this.waiting?.turn_id
    const attempt=this.attempt=submission(s,reply,turn,this.attempt)
    const out=await api.write<Operations['applyReply']['result']>('/conversations/'+s.conversation_id+'/reply','POST',attempt.body,attempt.key)
    if(this.scope!==s)return
    // 파일 연결은 이번 응답이 소비한 바로 앞 실행의 전송 원문으로 한정한다.
    const last=this.messages.at(-1)
    const previous=last&&'step'in last?last.step:undefined
    const execution=turn&&previous?.preview&&previous.preview===this.preview&&previous.preview.prompt.turn_id===turn&&
      !previous.preview.expired&&previous.execution?.report?.state==='success'&&previous.execution.report.outputs.length
      ?previous.execution:undefined
    this.resetTurn('delivered')
    this.continuation=undefined
    if(out.status==='final'){
      this.continuation=turn
      this.messages.push({answer:out.answer,citations:out.citations,scope:s,targets:this.targets,execution})
    }else if(out.status==='read_result'){
      this.show(out.prompt,'조회 결과 복사',undefined,readSummary(out.prompt))
      this.pasting=true
    }else if(out.status==='pending_approval'){
      this.offer(out.proposal,s)
    }else throw Error('지원하지 않는 응답입니다.')
    if(this.reply===reply)this.reply=''
  }
  private offer(proposal:Proposal,s:Scope,resumeId?:string){
    const summary=proposalSummary(proposal,s,resumeId)
    this.pending={proposal,state:proposal.state,summary}
    this.messages.push({step:this.pending})
  }
  async resume(id:string){
    const s=this.scope
    if(!s||this.pending||this.preview||!s.attachments.some(a=>a.kind==='folder')||
       !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))
      throw Error('처음과 같은 원본 폴더를 첨부하고 재개하세요.')
    const {conversation_id,generation}=s
    const proposal=await api.write<Proposal>('/batches/'+id+'/resume','POST',{conversation_id,generation})
    if(s!==this.scope)return
    this.resetTurn('invalidated')
    this.continuation=undefined
    this.offer(proposal,s,id)
  }
  async connectResults(step:Step,tables:Target[]){
    const s=this.scope,p=step.proposal,last=this.messages.at(-1)
    if(!s||p.conversation_id!==s.conversation_id||p.generation!==s.generation||
       !last||!('step'in last)||last.step!==step||!step.execution||this.preview||
       tables.some(t=>t.kind!=='table'||!this.targets.includes(t))||tables.length>18)
      throw Error('결과를 연결할 첨부 범위를 확인해 주세요.')
    const targets=[...resultTargets(p,step.execution),...tables]
    const question=[...this.messages].reverse().find(m=>'question'in m)?.question
      ??'선별한 원본과 변환 결과를 짝별로 집계해 주세요.'
    await this.set(targets,s.skill_id)
    const next=this.scope
    if(!next||next===s)return
    step.relayed=true
    const prompt=await api.write<Prompt>('/conversations/'+next.conversation_id+'/prompt','POST',
      {generation:next.generation,question})
    if(this.scope===next)this.show(prompt,'분석 프롬프트 복사')
  }
  private checkTime(step:Step){
    // 서버가 5분 만료 제안을 청소했더라도 계속 유효한 대화는 버리지 않는다.
    if(Date.now()>=step.proposal.expires_at)throw new HostError('EXPIRED')
  }
  async reject(step:Step){
    if(step!==this.pending)return
    this.checkTime(step)
    const p=step.proposal
    await api.write('/proposals/'+p.proposal_id+'/reject','POST',{generation:p.generation})
    this.resetTurn('rejected')
  }
  private currentStep(step:Step){
    const last=this.messages.at(-1),p=step.proposal
    return !!last&&'step'in last&&last.step===step&&this.scope?.conversation_id===p.conversation_id&&this.scope.generation===p.generation
  }
  async readExecution(step:Step){
    const id=step.executionId,s=this.scope
    if(!id||!s||!this.currentStep(step))return
    const key=[...this.key,'execution',id]
    const item=await this.client.fetchQuery({queryKey:key,queryFn:({signal})=>api.get<Execution>('/executions/'+id,signal)})
    if(this.scope!==s||!this.currentStep(step))return
    if(item.execution_id!==id||item.project_id!==this.project||!item.report||item.report.state!==item.state||
      (item.report.batch_id??null)!==(step.proposal.batch_id??null))throw Error('실행 종료 상태를 확인해 주세요.')
    step.execution=item
    step.state=item.report.state
    step.error=''
    this.notify()
    for(const queryKey of [['storage'],['data',this.project]]){
      await this.client.cancelQueries({queryKey})
      void this.client.invalidateQueries({queryKey})
    }
    if(step.proposal.kind==='run_python'&&(step.state==='success'||step.state==='failed'))
      await this.relay(step)
  }
  async approve(step:Step){
    if(step!==this.pending||this.reviewing)return
    this.checkTime(step)
    const {proposal_id,generation}=step.proposal
    if(generation!==this.scope?.generation||step.proposal.conversation_id!==this.scope?.conversation_id)
      throw Error('다시 확인할 제안입니다.')
    this.reviewing=true
    step.state='reviewing'
    this.pending=undefined
    this.notify()
    const off=listen<(Progress&{phase?:string})|{proposal_id:string,phase:string}>('execution_progress',progress=>{
      if(progress.proposal_id!==proposal_id||!this.currentStep(step))return
      if(!('execution_id'in progress)){
        if(step.state!=='reviewing'||!['env_check','env_install','staging','awaiting_approval'].includes(progress.phase))return
        step.phase=progress.phase
      }else{
        if(!progress.execution_id||!['reviewing','running'].includes(step.state)||
           (step.executionId&&step.executionId!==progress.execution_id)||
           ![progress.elapsed_ms,progress.cpu_percent,progress.peak_memory_bytes].every(Number.isFinite))return
        step.executionId=progress.execution_id
        step.progress={...step.progress,...progress}
        step.phase='running'
        step.state='running'
      }
      this.notify()
    })
    try{
      const out=await host<{state:string,execution_id:string,code?:string,stage?:string,diagnostic?:string,stderr_tail?:string|null}>('review_proposal',{proposal_id,generation})
      if(!this.currentStep(step)){step.state='invalidated';return}
      if(out.state==='rejected'){step.state='rejected';return}
      if(!out.execution_id||(step.executionId&&step.executionId!==out.execution_id))throw Error('실행 번호를 다시 확인해 주세요.')
      step.executionId=out.execution_id
      if(step.proposal.kind==='run_python'&&typeof out.stderr_tail==='string')step.stderrTail=out.stderr_tail.slice(-1024)
      await this.readExecution(step)
      if(this.currentStep(step)&&out.state==='failed'&&step.execution?.state==='failed'&&out.code){
        const failure=new HostError(out.code,out.stage,out.diagnostic)
        this.error=failure.message
        this.diagnostic=failure.diagnostic
      }
    }catch(error){
      // 실행 영수증을 확인하고 나면 후속 요청 오류로 실행 상태를 되돌리지 않는다.
      if(step.execution)throw error
      if(error instanceof HostError&&['STALE_SCOPE','EXPIRED'].includes(error.code)){
        step.state='invalidated'
      }else{
        step.state='unconfirmed'
        if(!(error instanceof HostError&&error.diagnostic))step.error=explain(error)
      }
      throw error
    }finally{
      off()
      this.reviewing=false
      this.notify()
    }
  }
  async stop(step:Step){
    if(step.state!=='running'||!step.executionId||step.stopping)return
    step.stopping=true
    this.notify()
    try{
      const result=await host<{stopped:boolean}>('stop_execution',{execution_id:step.executionId})
      if(!result.stopped&&step.state==='running')throw Error('실행 상태를 확인해 주세요.')
    }catch(e){step.stopping=false;step.error=explain(e);this.notify()}
  }
  async relay(step:Step){
    const s=this.scope
    if(!s||!this.currentStep(step)||!step.execution||step.proposal.batch_id||step.preparingResult||step.relayed)return
    const key=this.resultKeys.get(step)??crypto.randomUUID()
    this.resultKeys.set(step,key)
    step.preparingResult=true
    step.prepareFailed=false
    this.notify()
    try{
      const prompt=await api.write<Prompt>('/conversations/'+s.conversation_id+'/result','POST',{
        generation:s.generation,execution_id:step.execution.execution_id
      },key)
      if(this.scope!==s||!this.currentStep(step))return
      this.resetTurn('invalidated')
      this.show(prompt,'실행 결과 복사',step)
      step.relayed=true
    }catch(error){
      if(this.scope!==s)return
      if(error instanceof ApiError&&['STALE_SCOPE','EXPIRED'].includes(error.code))throw error
      step.prepareFailed=true
    }finally{
      step.preparingResult=false
      this.notify()
    }
  }
}

export const AssistantContext=createContext<{
 thread:Thread,reveal:()=>void,jump:(c:Citation,t:Target)=>Promise<void>,result:(path:string)=>void,dirty:(id:string)=>boolean
}>(null!)
export function useAssistant(attachmentsOnly=false){
  const context=useContext(AssistantContext)
  const t=context.thread
  useSyncExternalStore<number|string>(t.subscribe,attachmentsOnly?t.attachmentSnapshot:t.snapshot)
  const {mutateAsync}=useMutation({
    mutationKey:t.key,retry:false,mutationFn:(fn:()=>Promise<void>)=>t.run(fn),gcTime:0
  })
  return {...context,act:mutateAsync}
}
