import type {Execution,Proposal,Scope} from './schema'
import type {Target} from './assistantLogic'

export function proposalSummary(p:Proposal,s:Scope,resumeId?:string){
  if(p.conversation_id!==s.conversation_id||p.generation!==s.generation||p.state!=='pending_approval'||
    p.kind==='tool_test'||!p.inputs.length||new Set(p.inputs).size!==p.inputs.length)
    throw Error('승인 대상을 다시 확인해 주세요.')
  const python=p.kind==='run_python'
  if(python?(!p.code||!p.code_sha256||p.tool_id||p.batch_id||p.selection_ref):
    (p.kind!=='run_local_tool'||!p.tool_id||!p.config_sha256||p.code!=null||p.code_sha256!=null))
    throw Error('실행 유형을 다시 확인해 주세요.')
  if(resumeId&&(p.batch_id!==resumeId||python))throw Error('재개할 배치가 다릅니다.')
  if(p.batch_id){
    if(!p.selection_ref||!p.total_count||p.total_count>200||(p.completed_count??0)<0||(p.completed_count??0)>=p.total_count)
      throw Error('배치 수량을 다시 확인해 주세요.')
  }else if(p.selection_ref||(!python&&p.inputs.length!==1))throw Error('도구 입력을 확인해 주세요.')
  return p.inputs.map(id=>{
    const target=s.attachments.find(t=>t.id===id)
    if(!target||target.kind==='memo'||(!python&&target.kind!==(p.batch_id?'folder':'file')))
      throw Error('실행 입력을 확인해 주세요.')
    return id+' · '+target.label
  })
}

// 참조 두 개가 모두 같은 배치에 속할 때만 함께 새 범위에 넣는다.
export function resultTargets(p:Proposal,item:Execution):Target[]{
  const report=item.report,refs=item.references
  if(!p.batch_id||report?.batch_id!==p.batch_id||item.state!=='success'||report.state!=='success'||
    report.outputs.length!==p.total_count||refs.length!==2||new Set(refs.map(r=>r.reference_id)).size!==2)
    throw Error('모든 변환이 끝난 후 결과를 연결할 수 있습니다.')
  return ['selected_source','converted_results'].map(label=>{
    const r=refs.find(r=>r.kind==='result'&&r.label===label)
    if(!r||(r.expires_at!==null&&r.expires_at<=Date.now()))throw Error('결과 참조를 다시 확인해 주세요.')
    return {kind:'result',reference_id:r.reference_id}
  })
}
