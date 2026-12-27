import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {Wrench} from 'lucide-react'
import {host,HostError} from './bridge'
import {DiagnosticCopy,Retry,explain} from './ui'
import type {ToolHead} from './schema'

// 경로와 인자는 네이티브 등록 창에서만 다룬다. 브라우저는 공개된 도구 요약만 받는다.
export default function Tools({project}:{project:string}){
  const client=useQueryClient()
  const key=['tools',project]
  const request=(action:'list'|'manage')=>host<{tools:ToolHead[]}>('tool_settings',{project_id:project,action})
  const list=useQuery({queryKey:key,enabled:!!project,queryFn:()=>request('list'),retry:false,staleTime:0})
  const manage=useMutation({retry:false,mutationFn:async()=>{
    await client.cancelQueries({queryKey:key})
    return request('manage')
  },onSuccess:async data=>{
    await client.cancelQueries({queryKey:key})
    client.setQueryData(key,data)
  }})
  return <>
    <h2>로컬 도구</h2>
    <div className="flex items-center gap-2">
      <p className="flex-1 muted">{project?'실행 파일이나 명령줄을 등록하고 표본으로 확인합니다.':'프로젝트를 먼저 선택하세요.'}</p>
      <button className="btn btn-primary" data-testid="tools-manage" disabled={!project||list.isFetching||manage.isPending}
        onClick={()=>manage.mutate()}><Wrench/>{manage.isPending?'관리 중…':'도구 등록·관리…'}</button>
    </div>
    {manage.error&&<div className="notice" role="alert">{explain(manage.error)}
      {manage.error instanceof HostError&&manage.error.diagnostic&&<DiagnosticCopy text={manage.error.diagnostic}/>}
    </div>}
    {list.error&&<Retry error={list.error} retry={list.refetch}/>}
    {list.data&&<>
      <h3>검증한 도구 · {list.data.tools.length}개</h3>
      {!list.data.tools.length&&<p className="muted">테스트를 통과한 도구만 AI 대화에 사용할 수 있습니다.</p>}
      {list.data.tools.map(tool=><div key={tool.tool_id} className="storage-card" data-testid={'tool-'+tool.tool_id}>
        <div className="flex items-center gap-2">
          <strong className="flex-1 truncate">{tool.label}</strong>
          <span className="mono">{tool.tool_id}</span>
        </div>
        <span className="muted">입력 형식 · {tool.extensions.join(' · ')}</span>
      </div>)}
    </>}
  </>
}
