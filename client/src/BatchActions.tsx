import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {RotateCcw,FolderCheck} from 'lucide-react'
import {host} from './bridge'
import {Modal,Retry} from './ui'
import {type Step,useAssistant} from './relay'

type Batch={batch_id:string,tool_id:string,completed:number,total:number}

export function ResumeMenu(){
  const {thread:t,act}=useAssistant()
  const [open,show]=useState(false)
  const query=useQuery({
    queryKey:[...t.key,'resumable'],enabled:open,retry:false,gcTime:0,staleTime:0,
    queryFn:()=>host<{batches:Batch[]}>('list_resumable',{project_id:t.project})
  })
  if(!t.attachments.some(a=>a.kind==='folder')||t.preview||t.pending||t.reviewing)return null
  return <>
    <button className="btn btn-ghost btn-sm" data-testid="ai-resumable" disabled={!t.editable}
      onClick={()=>show(true)}><RotateCcw/>중단한 배치</button>
    {open&&<Modal title="중단한 배치" close={()=>show(false)}>
      <div className="dialog-body">
        <p className="muted">처음과 같은 폴더와 스킬을 첨부해 주세요. 기존 결과를 확인한 후 남은 항목만 새로 승인합니다.</p>
        {query.error&&<Retry error={query.error} retry={query.refetch}/>}
        {query.isPending&&<p>목록 확인 중…</p>}
        {query.data&&!query.isFetching&&!query.data.batches.length&&<p>중단한 배치가 없습니다.</p>}
        {query.data?.batches.map(b=><div className="flex items-center gap-2" key={b.batch_id}>
          <span className="flex-1 truncate">{b.tool_id} · {b.completed}/{b.total}개 완료</span>
          <button className="btn btn-outline btn-sm" disabled={!t.editable||query.isFetching} data-testid={'ai-resume-'+b.batch_id}
            onClick={()=>{show(false);void act(()=>t.resume(b.batch_id))}}>남은 {b.total-b.completed}개 재개…</button>
        </div>)}
      </div>
      <footer className="dialog-foot"><button className="btn btn-outline" onClick={()=>show(false)}>닫기</button></footer>
    </Modal>}
  </>
}

export function BatchStatus({step}:{step:Step}){
  const p=step.proposal,report=step.execution?.report,g=step.progress
  if(step.state==='running'&&g?.stage)return <div className="step-sub" role="status" data-testid="ai-batch-counts">{g.stage}</div>
  const total=p.total_count??0
  const completed=report?.outputs.length??g?.completed??p.completed_count??0
  const bytes=report?.outputs.reduce((n,o)=>n+o.size_bytes,0)??g?.output_bytes??0
  const failed=report?(report.state==='failed'?1:0):g?.failed??0
  return <div className="step-sub" data-testid="ai-batch-counts" role="status">
    {report?<>전체 {total}개 · 완료 {completed}개 · 실패 {failed}개 · 남음 {total-completed-failed}개</>:
      step.state==='running'?<>{g?.current??completed} / {total} · 완료 {completed} · 실패 {failed} · 남음 {g?.remaining??total-completed-failed}</>:
      <>전체 {total}개 · 완료 {completed}개 · 남은 {total-completed}개</>}
    {(report||step.state==='running')&&<div>확정 출력 {bytes.toLocaleString('ko')} B</div>}
  </div>
}

export function BatchFiles({step}:{step:Step}){
  const {result}=useAssistant()
  const report=step.execution?.report
  if(!report?.batch_id||!report.outputs.length)return null
  return <details>
    <summary>확정 결과 {report.outputs.length}개 보기</summary>
    <div className="batch-files">
      {report.outputs.map(o=><button key={o.path} className="btn btn-ghost btn-sm" title={o.path}
        onClick={()=>result('output/'+report.batch_id+'/'+o.path)}>{o.path}</button>)}
    </div>
  </details>
}

export function BatchActions({step}:{step:Step}){
  const {thread:t,act}=useAssistant()
  const [open,show]=useState(false),[tables,choose]=useState<number[]>([])
  const report=step.execution?.report,id=report?.batch_id
  if(!id||t.preview)return null
  if(report.state!=='success')return <button className="btn btn-outline btn-sm" data-testid="ai-resume" disabled={!t.editable}
    onClick={()=>void act(()=>t.resume(id))}>남은 {(step.proposal.total_count??0)-report.outputs.length}개 재개…</button>
  return <>
    <button className="btn btn-soft btn-sm" data-testid="ai-connect-results" disabled={!t.editable}
      onClick={()=>{choose([]);show(true)}}><FolderCheck/>분석에 연결…</button>
    {open&&<Modal title="분석에 연결" close={()=>show(false)}>
      <div className="dialog-body">
        <p>현재 첨부를 다음 두 폴더로 교체하고 대표 파일을 확인합니다.</p>
        <div className="storage-card">
          <div>선별 원본 · {report.outputs.length}개 <span className="muted mono">selected_source</span></div>
          <div>변환 결과 · {report.outputs.length}개 <span className="muted mono">converted_results</span></div>
        </div>
        {t.attachments.some(a=>a.kind==='table')&&<h3>함께 첨부할 AI 표</h3>}
        {t.attachments.map((a,i)=>a.kind==='table'&&<label className="flex items-center gap-2" key={a.id}>
          <input type="checkbox" checked={tables.includes(i)} onChange={e=>choose(e.target.checked?[...tables,i]:tables.filter(n=>n!==i))}/>
          <span className="truncate">{a.label}</span>
        </label>)}
      </div>
      <footer className="dialog-foot">
        <button className="btn btn-outline" onClick={()=>show(false)}>취소</button>
        <button className="btn btn-primary" data-testid="ai-connect-confirm" disabled={!t.editable}
          onClick={()=>{show(false);void act(()=>t.connectResults(step,tables.map(i=>t.targets[i])))}}>연결하고 프롬프트 확인</button>
      </footer>
    </Modal>}
  </>
}
