import {useState} from 'react'
import * as Tabs from '@radix-ui/react-tabs'
import {useQuery} from '@tanstack/react-query'
import {FileText} from 'lucide-react'
import {api} from './api'
import {useAssistant} from './relay'
import {Retry} from './ui'
import {defaultLogStream,logPagePath,logRange,outputTargets,type LogStream} from './executionParts'
import type {Execution,LogPage} from './schema'
import './execution-details.css'

type LogProps={item:Execution,tail?:string}

function LogText({item,stream,tail}:LogProps&{stream:LogStream}){
  const {thread:t}=useAssistant()
  const [offsets,setOffsets]=useState([0])
  const offset=offsets.at(-1)!
  const stats=item.report!.log_stats[stream]
  const log=useQuery({queryKey:[...t.key,'log',item.execution_id,stream,offset],gcTime:0,
    queryFn:({signal})=>api.get<LogPage>(logPagePath(item.execution_id,stream,offset),signal)})
  if(log.error)return <Retry retry={()=>log.refetch()} error={log.error}/>
  const page=log.data
  if(!page)return <div className="log-info" role="status">로그 불러오는 중…</div>
  return <>
    <div className="log-info">{logRange(page,offset)}
      {(stats.disk_error||stats.drain_incomplete)&&' · 로그 수집 불완전'}
    </div>
    {stream==='stderr'&&page.stored_bytes<page.total_bytes&&tail&&
      <div className="log-tail" data-testid="ai-log-tail">마지막 오류 요약<pre>{tail}</pre></div>}
    <pre data-testid="ai-log-text" key={offset} tabIndex={0} aria-label={stream+' 원문'}>{page.text}</pre>
    {(offset>0||!page.eof)&&<div className="log-pages">
      {offset>0&&<button className="btn btn-ghost btn-sm" data-testid="ai-log-first"
        onClick={()=>setOffsets([0])}>처음으로</button>}
      {offsets.length>2&&<button className="btn btn-ghost btn-sm" onClick={()=>setOffsets(offsets.slice(0,-1))}>이전 부분</button>}
      {!page.eof&&<button className="btn btn-ghost btn-sm" data-testid="ai-log-next"
        onClick={()=>setOffsets([...offsets,page.next_offset])}>다음 부분</button>}
    </div>}
  </>
}

export function Logs({item,tail}:LogProps){
  const [expanded,open]=useState(false)
  if(!item.report)return null
  const {stdout,stderr}=item.report.log_stats
  const streams=['stdout','stderr'] as const
  return <details onToggle={e=>open(e.currentTarget.open)}>
    <summary data-testid="ai-log-summary">실행 로그 보기 · stdout {stdout.total_bytes.toLocaleString('ko')} B · stderr {stderr.total_bytes.toLocaleString('ko')} B</summary>
    {expanded&&<Tabs.Root key={item.execution_id} defaultValue={defaultLogStream(item.report)}>
      <Tabs.List className="seg log-tabs" aria-label="실행 로그 종류">
        {streams.map(s=><Tabs.Trigger key={s} value={s} data-testid={'ai-log-'+s}>{s}</Tabs.Trigger>)}
      </Tabs.List>
      {streams.map(s=><Tabs.Content key={s} value={s}>
        <LogText stream={s} item={item} tail={tail}/>
      </Tabs.Content>)}
    </Tabs.Root>}
  </details>
}

export function OutputLinks({item,compact=false,disabled=false}:{item:Execution,compact?:boolean,disabled?:boolean}){
  const {result,thread}=useAssistant()
  const targets=outputTargets(item,thread.project)
  if(!targets.length)return null
  return <div className={compact?'output-chips':'output-rows'}>
    {targets.map(({path,label,bytes})=><button key={path} disabled={disabled} type="button" title={label}
      className="output-link" data-testid={compact?'ai-output-chip':'ai-output-open'} onClick={()=>result(path)}>
      <FileText aria-hidden="true"/><bdi className="truncate">{label}</bdi>
      {!compact&&<small>{bytes.toLocaleString('ko')} B</small>}
      <span>확인하러 가기</span>
    </button>)}
  </div>
}
