import {BatchActions,BatchFiles,BatchStatus,ResumeMenu} from './BatchActions'
import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {Plus,Sparkles,X,Check,ArrowUpRight,Loader2,ClipboardCopy} from 'lucide-react'
import {toast} from 'sonner'
import {DiagnosticCopy,Modal,report} from './ui'
import {useAssistant,type Step,type Thread} from './relay'
import {canMention,exportText} from './assistantLogic'
import {ContextChips} from './AssistantPicker'
import {Logs,OutputLinks} from './ExecutionDetails'
import {isFollowing,phaseLabel,progressText,completedTitle} from './timelineView'
import './assistant.css'

export function NewChat(){
  const {thread:t,act}=useAssistant()
  const [show,ask]=useState(false)
  const clear=()=>void act(()=>t.clear()).then(done=>{if(done)ask(false)})
  return <>
    <button className="btn btn-ghost btn-sm" data-testid="ai-new" disabled={!t.editable} title={t.reviewing?'실행 종료 후 새로 시작할 수 있습니다.':undefined}
      onClick={()=>t.pending||t.draft||t.reply||t.messages.length||t.preview?ask(true):clear()}><Plus/>새 대화</button>
    {show&&<Modal title="새 대화" close={()=>ask(false)}><div className="dialog-body">이전 대화의 첨부 권한, 승인 대기 제안과 입력 중인 초안을 모두 버릴까요?</div>
      <footer className="dialog-foot"><button className="btn btn-outline" onClick={()=>ask(false)}>취소</button>
        <button className="btn btn-primary" data-testid="ai-new-confirm" disabled={!t.editable} onClick={clear}>버리고 시작</button></footer>
    </Modal>}
  </>
}

function TimelineRow({preview}:{preview:NonNullable<Thread['preview']>}){
  const {thread:t}=useAssistant()
  const [history,open]=useState(false)
  if(t.preview===preview)return <PromptActions key={preview.prompt.turn_id} preview={preview}/>
  return <>
    <button className="relay-past" data-testid="ai-history" onClick={()=>open(true)} title="전송 원문 보기">
      <Check size={14}/><span className="truncate">{completedTitle(preview)}</span><ArrowUpRight size={13}/>
    </button>
    {history&&<Modal title="이전 전송 원문" close={()=>open(false)}>
      <div className="dialog-body prompt-confirm">
        <p>이전 단계의 기록입니다. 새로 보내려면 현재 첨부 범위에서 프롬프트를 생성하세요.</p>
        <pre className="history-source" tabIndex={0} onCopy={e=>e.preventDefault()}>{preview.prompt.text}</pre>
      </div>
    </Modal>}
  </>
}

function PromptActions({preview}:{preview:NonNullable<Thread['preview']>}){
  const {thread:t,act}=useAssistant()
  const box=useRef<HTMLTextAreaElement>(null)
  const [manual,fallback]=useState(false)
  const [copying,wait]=useState(false)
  const {prompt:p}=preview
  const open=(select=false)=>{fallback(select);t.previewOpen=true;t.notify()}
  const close=()=>{t.previewOpen=false;t.notify()}
  useEffect(()=>{
    if(!manual||!t.previewOpen)return
    // Dialog 포털이 마운트되고 기본 포커스 처리를 마친 뒤 복사할 원문을 선택한다.
    const frame=requestAnimationFrame(()=>{
      box.current?.focus()
      box.current?.select()
    })
    return ()=>cancelAnimationFrame(frame)
  },[manual,t.previewOpen])
  async function copy(){
    if(!t.editable||copying||t.preview!==preview)return
    wait(true)
    // 클립보드 쓰기는 네트워크 응답이나 자동 효과가 아닌 이 버튼에서만 시작한다.
    try{
      await navigator.clipboard.writeText(p.text)
      if(t.preview!==preview)return
      t.copied(preview)
      toast.success('복사했습니다.',{position:'top-center',id:'assistant-copy'})
    }catch{
      if(t.preview===preview)open(true)
    }finally{wait(false)}
  }
  const mode=p.mode==='full'?'전체':'차분'
  const summary='첨부 '+p.attachments.length+'개 · '+p.utf16_units.toLocaleString('ko')+'자 · '+mode
  return <>
    <section className="relay-current" data-testid="ai-current">
      <div className="relay-heading">
        <strong>{preview.title==='실행 결과 복사'?'실행 결과':preview.title==='조회 결과 복사'?'조회 결과':'프롬프트 준비'}</strong>
      <span className="muted" data-testid="ai-mode-info" data-mode={p.mode} data-units={p.utf16_units}>{summary}</span>
      </div>
      <div className="relay-actions">
      <button className="btn btn-primary btn-sm" data-testid="ai-copy-now" disabled={copying||!t.editable} onClick={copy}><ClipboardCopy size={13}/>{preview.title}</button>
      <button className="btn btn-ghost btn-sm" data-testid="ai-preview-again" disabled={copying||!t.editable} onClick={()=>open()}>전송 원문 보기</button>
      {p.mode==='delta'&&<button className="btn btn-ghost btn-sm" data-testid="ai-full-context" disabled={copying||!t.editable}
        onClick={()=>void act(()=>t.includeAll())}>전체 문맥 다시 포함</button>}
      </div>
    </section>
    {t.previewOpen&&<Modal title={preview.title} close={close}>
      <div className="dialog-body prompt-confirm" data-testid="ai-preview">
        <strong>전송 범위 · {summary}</strong>
        {p.attachments.map(a=><div key={a.id}><span className="mono">{a.id}</span> · {a.label}</div>)}
        {p.omissions.map((o,i)=><div key={i} className="muted">{o.section} · {o.reason} · {o.removed_units}자 생략</div>)}
        <p>AI 대화에 전달할 내용입니다. 민감한 정보가 있는지 확인하세요.</p>
        <textarea className="textarea" ref={box} readOnly rows={12} aria-label="전송 원문" value={p.text} data-testid="ai-prompt-text"/>
        {manual&&<p role="status">원문을 선택했습니다. Ctrl+C로 복사한 뒤 완료를 눌러 주세요.</p>}
      </div>
      <footer className="dialog-foot">
        <button className="btn btn-outline" onClick={close}>취소</button>
        {manual?<button className="btn btn-primary" data-testid="ai-copy-done" onClick={()=>t.copied(preview)}>수동 복사 완료</button>
          :<button className="btn btn-primary" data-testid="ai-copy" disabled={copying} onClick={copy}>{preview.title}</button>}
      </footer>
    </Modal>}
  </>
}

function Recheck(){
  const {thread:t,act,dirty}=useAssistant()
  const review=t.review
  if(!review)return null
  return <div className="pending-review" data-testid="ai-stale">
    <div>이전 첨부 · 전송 제외</div>
    <ul>{review.selection.map((item,index)=><li key={index}>{item.label}{!item.target&&' · 결과 참조 만료'}</li>)}</ul>
    <div className="flex gap-2">
      <button className="btn btn-outline btn-sm" data-testid="ai-recheck" disabled={!t.editable}
        onClick={()=>void act(()=>t.recheck(dirty))}>변경된 첨부 다시 확인</button>
      <button className="btn btn-ghost btn-sm" data-testid="ai-stale-dismiss" disabled={!t.editable}
        onClick={()=>t.invalidate('',false)}>목록 지우기</button>
    </div>
  </div>
}

function Composer(){
  const {thread:t,act}=useAssistant()
  const [popover,open]=useState(false)
  const input=useRef<HTMLTextAreaElement>(null)
  const composing=useRef(false),trigger=useRef(-1),keyboard=useRef(false)
  const paste=t.pasting,value=paste?t.reply:t.draft
  const limit=240000
  const enabled=t.editable&&!t.pending&&!t.review&&value.trim()&&value.length<=limit
  function send(){if(enabled)void act(()=>t.submit())}
  function change(pasting:boolean){t.pasting=pasting;t.notify();input.current?.focus()}
  useLayoutEffect(()=>{
    const box=input.current!
    box.style.height='auto'
    box.style.height=Math.min(200,Math.max(76,box.scrollHeight))+'px'
  },[value])
  function picked(){
    const index=trigger.current
    trigger.current=-1
    if(index<0||!input.current||!canMention(t.draft,index,t.pasting,false))return
    t.draft=t.draft.slice(0,index)+t.draft.slice(index+1)
    t.notify()
    requestAnimationFrame(()=>{input.current?.focus();input.current?.setSelectionRange(index,index)})
  }
  return <div className="composer-wrap">
    {t.error&&<div className="notice" role="alert" data-testid="ai-error">{t.error}
      {t.diagnostic&&<DiagnosticCopy key={t.diagnostic} text={t.diagnostic}/>}
      <button aria-label="알림 닫기" onClick={()=>{t.error='';t.diagnostic=undefined;t.notify()}}><X size={13}/></button>
    </div>}
    <Recheck/>
    <ResumeMenu/>
    <div className="composer" data-mode={paste?'reply':'question'}>
      <ContextChips open={popover} set={v=>{if(v)trigger.current=-1;open(v)}} selected={picked}/>
      <textarea ref={input} aria-label={paste?'AI 응답 붙여넣기':'질문 입력'} data-testid="ai-input" value={value} disabled={!t.project}
        placeholder={paste?'AI 응답 원문을 여기에 붙여넣으세요… (Ctrl+Enter)':t.project?'질문을 입력하거나 @ 로 폴더·표·메모를 첨부하세요… (Ctrl+Enter)':'먼저 프로젝트를 만들어 주세요.'}
        onCompositionStart={()=>{composing.current=true;keyboard.current=false}}
        onCompositionEnd={()=>{composing.current=false;keyboard.current=false}}
        onPaste={e=>{
          keyboard.current=false
          // 전체 응답 붙여넣기에서는 textarea의 자동 줄바꿈 정규화 전 원문을 보관한다.
          const el=e.currentTarget
          if(!paste||composing.current||el.selectionStart!==0||el.selectionEnd!==el.value.length)return
          const text=e.clipboardData.getData('text/plain')
          if(!text)return
          e.preventDefault()
          t.reply=text
          t.notify()
        }}
        onKeyUp={()=>{keyboard.current=false}}
        onKeyDown={e=>{
          keyboard.current=false
          if(e.nativeEvent.isComposing||composing.current||e.keyCode===229)return
          if(e.ctrlKey&&e.key==='Enter'){e.preventDefault();send();return}
          keyboard.current=e.key==='@'
        }}
        onChange={e=>{
          const box=e.currentTarget,v=box.value,index=box.selectionStart-1,ev=e.nativeEvent as InputEvent
          if(paste)t.reply=v;else t.draft=v
          if(keyboard.current&&t.editable&&ev.inputType==='insertText'&&ev.data==='@'&&canMention(v,index,paste,ev.isComposing||composing.current)){
            trigger.current=index;open(true)
          }
          keyboard.current=false
          t.notify()
        }}/>
      {value.length>limit&&<div className="notice">240,000자 이내로 줄여 주세요. 현재 {value.length.toLocaleString('ko')}자</div>}

      <div className="composer-foot">
        <div className="seg">
          <button data-testid="ai-question" aria-pressed={!paste} className={paste?'':'active'} onClick={()=>change(false)}>질문 입력</button>
          <button data-testid="ai-reply" aria-pressed={paste} className={paste?'active':''} onClick={()=>change(true)}>AI 응답 붙여넣기</button>
        </div>
        <button className="btn btn-primary btn-sm" data-testid="ai-send" disabled={!enabled} onClick={send}>{paste?'응답 적용':'프롬프트 생성'}</button>
      </div>
    </div>
  </div>
}

const labels:Record<string,string>={
  pending_approval:'Python 전처리 실행 제안',reviewing:'승인 창 검토 중',running:'전처리 실행 중',rejected:'거절한 제안',invalidated:'범위 변경으로 만료된 제안',
  unconfirmed:'실행 확인 필요',success:'전처리 완료',failed:'실행 실패',stopped:'실행 중지'
}
function StepCard({step}:{step:Step}){
  const {thread:t,act}=useAssistant()
  const p=step.proposal,item=step.execution,report=item?.report,g=step.progress
  const latest=t.scope?.conversation_id===p.conversation_id&&t.scope?.generation===p.generation&&
    t.messages.at(-1)===t.messages.find(m=>'step'in m&&m.step===step)
  const status=step.state
  const pending=t.pending===step
  const python=p.kind==='run_python',batch=!!p.batch_id,code=p.code??''
  const title=pending&&!python?(batch?'배치 변환 제안':'로컬 도구 실행 제안'):labels[status]
  const active=status==='running'||status==='reviewing'
  const progress=g&&progressText(g.current,g.total)
  const measurement=status==='running'?g:item
  return <section className="step-card" data-focus={latest&&(pending||active||!!step.prepareFailed||step.preview===t.preview&&!!step.preview)} data-testid={item||status==='running'?'ai-execution':'ai-proposal'} data-state={status}>
    <div className="step-top"><strong className="step-title">
        {active&&<Loader2 className="relay-spinner" aria-hidden size={15}/>}
        {status==='reviewing'?phaseLabel(step.phase):title??'실행 상태 확인 필요'}
      </strong>
      <span className="mono">{python?p.inputs.join(' · '):p.tool_id}</span>
    </div>
    {pending&&<>
      <div className="step-sub ai-text"><b>AI 설명</b> · {p.explanation}</div>
      <div className="step-sub"><b>확인한 입력</b>
        {step.summary.map(v=><div key={v}>{v}</div>)}
        <span className="muted">최대 {p.limits.memory_bytes/1048576} MiB · CPU {p.limits.cpu_ms/1000}초 · 경과 {p.limits.wall_ms/1000}초</span>
      </div>
    </>}
    {batch&&<BatchStatus step={step}/>}
    {measurement&&<div className="step-sub">
      <span className="mono">{(measurement.elapsed_ms/1000).toFixed(1)}초 · CPU {measurement.cpu_percent.toFixed(1)}% · 최대 {(measurement.peak_memory_bytes/1048576).toFixed(1)} MiB</span>
      {g&&status==='running'&&<div className="progress-note">{!batch&&(g.stage||'실행 중')} {g.metric&&g.metric.name+' '+g.metric.value}
        {progress&&<span data-testid="ai-progress-count">{progress}</span>}
        <progress aria-label="실행 진행률" value={progress?g.current:undefined} max={progress?g.total:1}/></div>}
      {report&&<div>출력 {report.outputs.length}개{report.error_code&&' · '+report.error_code}</div>}
    </div>}
    {python&&<details>
      <summary>제안 코드 보기 · {code.split('\n').length-(code.endsWith('\n')?1:0)}줄</summary>
      <pre>{code}</pre><div className="mono log-info">SHA-256 {p.code_sha256}</div>
    </details>}
    {item&&python&&<Logs item={item} tail={step.stderrTail}/>}
    {item&&!batch&&<OutputLinks item={item}/>}
    {batch&&<BatchFiles step={step}/>}
    {step.error&&<div className="notice">{step.error}</div>}
    <div className="step-actions">
      {pending&&<>
        <button disabled={!t.editable} className="btn btn-primary btn-sm" data-testid="ai-approve" onClick={()=>void act(()=>t.approve(step))}>실행 승인…</button>
        <button disabled={!t.editable} className="btn btn-outline btn-sm" data-testid="ai-reject" onClick={()=>void act(()=>t.reject(step))}>거절</button>
      </>}
      {status==='running'&&<button className="btn btn-outline btn-sm" data-testid="ai-stop" disabled={step.stopping} onClick={()=>void t.stop(step)}>■ 중지</button>}
      {step.executionId&&status==='unconfirmed'&&<button className="btn btn-outline btn-sm" disabled={!t.editable} onClick={()=>void act(()=>t.readExecution(step))}>종료 상태 확인</button>}
      {latest&&item&&!step.relayed&&batch&&<BatchActions step={step}/>}
      {latest&&item&&!python&&!step.relayed&&!batch&&<button disabled={!t.editable} data-testid="ai-result-prepare" className="btn btn-soft btn-sm" onClick={()=>void act(()=>t.relay(step))}>실행 결과 준비</button>}
      {python&&<button className="btn btn-ghost btn-sm" data-testid={pending?'ai-export':undefined} onClick={()=>exportText('analysis.py',code)}>.py 내보내기</button>}
    </div>
    {step.preparingResult&&<div className="step-sub" role="status">AI 전달용 프롬프트 준비 중…</div>}
    {latest&&step.prepareFailed&&<div className="step-sub" role="alert">AI 전달용 프롬프트 준비 실패 · <button
      className="btn btn-soft btn-sm" data-testid="ai-retry-result" disabled={!t.editable}
      onClick={()=>void act(()=>t.relay(step))}>다시 준비</button></div>}
    {step.preview&&<TimelineRow preview={step.preview}/>}
  </section>
}

export default function Assistant(){
  const {thread:t,jump}=useAssistant()
  const feed=useRef<HTMLDivElement>(null)
  const follow=useRef(true)
  useLayoutEffect(()=>{follow.current=true},[t])
  useLayoutEffect(()=>{
    const box=feed.current
    if(box&&follow.current)box.scrollTop=box.scrollHeight
  },[t,t.snapshot()])
  return <>
    <div className="ai-feed" ref={feed} onScroll={e=>{follow.current=isFollowing(e.currentTarget)}} data-testid="ai-feed" data-attachments={t.attachments.length} data-generation={t.scope?.generation}>
      {!t.messages.length&&<div className="empty">
        <span className="mark"><Sparkles/></span><strong>어떤 데이터를 살펴볼까요?</strong>
        <p>자료를 첨부하고 질문을 작성해 주세요.<br/>복사한 프롬프트를 AI 대화창에 전달하시면 됩니다.</p>
      </div>}
      {t.messages.map((m,i)=>'question'in m?<div key={i} className="msg-user ai-text">{m.question}</div>
        :'preview'in m?<TimelineRow key={m.preview.prompt.turn_id} preview={m.preview}/>
        :'step'in m?<StepCard key={m.step.proposal.proposal_id} step={m.step}/>
        :<div className="msg-ai" data-testid="ai-answer" key={i}>
          <div className="ai-text">{m.answer}</div>
          <div className="answer-links">{m.citations.map(c=>{
            const index=m.scope.attachments.findIndex(a=>a.id===c.attachment_id)
            const target=m.targets[index]
            if(target?.kind!=='table')return null
            return <button className="cite" data-testid={'ai-source-'+c.source_cell} key={c.attachment_id+c.source_cell}
              disabled={t.scope?.conversation_id!==m.scope.conversation_id||t.scope?.generation!==m.scope.generation}
              onClick={()=>jump(c,target).catch(report)}>{c.source_cell}</button>
          })}
          {m.execution&&<OutputLinks compact item={m.execution}
            disabled={t.scope?.conversation_id!==m.scope.conversation_id||t.scope?.generation!==m.scope.generation}/>}
          </div>
        </div>)}
    </div>
    <Composer/>
  </>
}
