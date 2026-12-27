import type {Execution,LogPage,Report} from './schema'

export type LogStream='stdout'|'stderr'

export function defaultLogStream(report:Report):LogStream{
  return report.state==='failed'&&report.log_stats.stderr.total_bytes>0?'stderr':'stdout'
}

export function logPagePath(id:string,stream:LogStream,offset:number){
  return '/executions/'+encodeURIComponent(id)+'/log?stream='+stream+'&offset='+offset+'&limit_bytes=65536'
}

export function logRange(page:LogPage,offset:number){
  const {stored_bytes:stored,total_bytes:total,next_offset:end}=page
  const bytes=(n:number)=>n.toLocaleString('ko')+' B'
  const range=stored===0?'보관된 로그 없음':(stored<total?'앞부분 보관 ':'보관량 ')+bytes(stored)
  const part=stored>0&&(offset>0||!page.eof)?' · '+(offset+1).toLocaleString('ko')+'–'+bytes(end):''
  return range+' / 총 '+bytes(total)+part
}

// 파일명은 현재 프로젝트의 완료 영수증에서만 가져온다. 배치는 별도 결과 경로를 쓴다.
export function outputTargets(item:Execution,project:string){
  const {report,execution_id:id}=item
  if(item.project_id!==project||item.state!=='success'||report?.state!=='success'||report.batch_id||
      !/^[a-zA-Z0-9_-]+$/.test(id))return []
  return report.outputs.filter(o=>o.path.split('/').every(part=>part!==''&&part!=='.'&&part!=='..'&&!/[\\:\u0000-\u001f]/.test(part)))
    .map(o=>({path:'output/'+id+'/'+o.path,label:o.path,bytes:o.size_bytes}))
}
