import {useState,useRef,useLayoutEffect,type ReactNode} from 'react'
import {useQuery} from '@tanstack/react-query'
import * as Popover from '@radix-ui/react-popover'
import {Layers,File,FileText,Table2,Folder,Plus,ChevronRight,Check,Search,FolderCheck} from 'lucide-react'
import {api} from './api'
import {type Attachment,type Entry,type Node,type Table} from './schema'
import {Retry} from './ui'
import {source,visibleChips,type Target} from './assistantLogic'
import {useAssistant,skillsQuery} from './relay'

import {emptyHint,pickerNotice,searchFiles} from './pickerLogic'

type Pick=(t:Target)=>void
const symbol={file:File,folder:Folder,table:Table2,memo:FileText,result:FolderCheck}
const kinds={file:'파일',folder:'폴더',table:'AI 표',memo:'메모',result:'완료 결과'}

function Option({target,label,disabled,choose,detail,test}:{target:Target,label:string,disabled?:boolean,choose:Pick,detail?:string,test?:string}){
  const {thread:t}=useAssistant()
  const Icon=symbol[target.kind],added=t.has(target)>=0
  return <button type="button" disabled={disabled||!t.editable} aria-pressed={added} title={disabled?'정상 저장된 항목만 첨부할 수 있습니다.':label}
    data-testid={'ai-pick-'+target.kind+'-'+(test??label)} className="pick-item" onClick={()=>choose(target)}>
    <Icon/><span className="truncate">{label}</span>{detail&&<small className="muted truncate">{detail}</small>}{added&&<Check/>}
  </button>
}

function Files({project,choose,path='',matches,depth=0}:{project:string,choose:Pick,path?:string,matches?:Entry[],depth?:number}){
  const [open,set]=useState<string[]>([])
  const base='/projects/'+project+'/data?path='
  const dir=useQuery({queryKey:['data',project,path],enabled:!matches,queryFn:({signal})=>api.page<Entry>(base+encodeURIComponent(path),signal)})
  return <>
    {!path&&!matches&&dir.data?.entry_version&&<Option target={{kind:'folder',path:'',entry_version:dir.data.entry_version}} label="Data_Folder 전체" detail="output 제외" choose={choose}/>}
    {!matches&&dir.error&&<Retry error={dir.error} retry={dir.refetch}/>}
    {!matches&&dir.isPending&&<p className="muted pick-hint" role="status">폴더를 불러오는 중…</p>}
    {(matches??dir.data?.items)?.map(f=>{
      if(f.path.toLowerCase()==='output')return null
      const expanded=open.includes(f.path)
      return <div key={f.path}>
        <div className="pick-row" style={{paddingLeft:Math.min(depth*12,60)}}>
          {!matches&&f.kind==='folder'&&<button type="button" aria-expanded={expanded} aria-label={f.name+' 하위 목록'} className="icon-btn" onClick={()=>set(expanded?open.filter(x=>x!==f.path):[...open,f.path])}><ChevronRight/></button>}
          <Option target={source(f)} label={matches?f.path:f.name} test={f.path} choose={choose}/>
        </div>
        {expanded&&!matches&&<Files project={project} choose={choose} path={f.path} depth={depth+1}/>}
      </div>
    })}
  </>
}

function Picker({choose}:{choose:Pick}){
  const {thread:t,dirty}=useAssistant()
  const [term,filter]=useState('')
  const base='/projects/'+t.project
  const query=term.trim().toLowerCase()
  const files=useQuery({queryKey:['data',t.project,'search',query],enabled:!!query,queryFn:({signal})=>
    searchFiles(query,path=>api.page<Entry>(base+'/data?path='+encodeURIComponent(path),signal))})
  const docs=useQuery({queryKey:['tree',t.project,'assistant',query],queryFn:async({signal})=>{
    const parents=[''],rows:Node[]=[]
    for(const parent of parents){
      const {items}=await api.page<Node>(base+'/documents'+(query?'?q='+encodeURIComponent(query):parent?'?parent_id='+parent:''),signal)
      for(const item of items)if(item.kind==='folder'&&!query)parents.push(item.id);else rows.push(item)
    }
    return rows
  }})
  const tables=useQuery({queryKey:['tables',t.project],queryFn:({signal})=>api.page<Table>(base+'/tables',signal)})
  const refs=t.messages.flatMap(m=>'step'in m&&m.step.execution?.state==='success'&&m.step.proposal.generation===t.scope?.generation&&m.step.proposal.conversation_id===t.scope.conversation_id?
    m.step.execution.report?.batch_id?[]:m.step.execution.references.filter(r=>r.kind==='result'&&(r.expires_at===null||r.expires_at>Date.now())):[])
  const found=files.data?.items??[]
  const sheets=tables.data?.items.filter(x=>x.name.toLowerCase().includes(query))??[]
  const memos=docs.data?.filter(d=>d.kind==='memo')??[]
  const results=refs.filter(r=>r.label.toLowerCase().includes(query))
  const notice=pickerNotice(query,found.length+sheets.length+memos.length+results.length,
    query?[files,tables,docs]:[tables,docs],!!files.data?.truncated)
  const tableHint=emptyHint('table',query,sheets.length,tables)
  const memoHint=emptyHint('memo',query,memos.length,docs)
  return <>
    <div className="pick-filter"><Search/><input autoFocus type="search" data-testid="ai-attach-search" value={term} onChange={e=>filter(e.target.value)} placeholder="폴더·파일·표·메모 찾기" aria-label="첨부 검색"/></div>
    <div className="pick-list">
      {notice&&<p className="muted pick-hint" role="status" data-testid="ai-pick-status">{notice}</p>}
      {(!query||!!found.length)&&<h4>Data_Folder</h4>}
      {query&&files.error&&<Retry error={files.error} retry={files.refetch}/>}
      <Files project={t.project} choose={choose} matches={query?found:undefined}/>
      {(!query||!!sheets.length)&&<h4>AI 표</h4>}
      {tableHint&&<p className="muted pick-hint">{tableHint}</p>}
      {tables.error&&<Retry error={tables.error} retry={tables.refetch}/>}
      {sheets.map(x=>
        <Option key={x.id} target={{kind:'table',table_id:x.id,version:x.attempted_version}} label={x.name}
          disabled={dirty(x.document_id)||x.good_version!==x.attempted_version||!!x.error_code||x.spec.needs_review}
          detail={(docs.data?.find(d=>d.id===x.document_id)?.name??'')+' '+x.range_a1} choose={choose}/>)}
      {(!query||!!memos.length)&&<h4>메모</h4>}
      {memoHint&&<p className="muted pick-hint">{memoHint}</p>}
      {docs.error&&<Retry error={docs.error} retry={docs.refetch}/>}
      {memos.map(d=><Option key={d.id} disabled={dirty(d.id)} target={{kind:'memo',document_id:d.id,version:d.version}} label={d.name} detail={'v'+d.version} choose={choose}/>)}
      {!!results.length&&<h4>완료 결과</h4>}
      {results.map(r=><Option key={r.reference_id} target={{kind:'result',reference_id:r.reference_id}} label={r.label} choose={choose}/>)}
    </div>
  </>
}

function Chip({a,remove,disabled,paired}:{a:Attachment,remove?:()=>void,disabled:boolean,paired?:boolean}){
  const Icon=symbol[a.kind]
  return <button type="button" className="chip on" title={a.id+' · '+kinds[a.kind]+' · '+a.label+(paired?' · 두 폴더 함께 해제':'')} disabled={disabled}
    data-testid={remove?'ai-attachment-'+a.id:undefined} onClick={remove} aria-label={a.label+(paired?' · 두 폴더 함께 해제':' 첨부 해제')}>
    <Icon/><span className="truncate">{a.label}</span><span className="chip-x">×</span>
  </button>
}
function Fold({actions,mirrors}:{actions:ReactNode,mirrors:ReactNode}){
  const {thread:t,act}=useAssistant()
  const items=t.attachments
  const [count,show]=useState(0),[all,expand]=useState(false)
  const mirror=useRef<HTMLDivElement>(null)
  const disabled=!t.editable
  useLayoutEffect(()=>{
    const el=mirror.current!
    function measure(){
      const widths=Array.from(el.children,x=>x.getBoundingClientRect().width)
      show(visibleChips(el.getBoundingClientRect().width,widths.slice(0,2),widths.slice(2,2+items.length),widths.slice(2+items.length)))
    }
    const observer=new ResizeObserver(measure)
    observer.observe(el)
    for(const child of el.children)observer.observe(child)
    measure()
    return ()=>observer.disconnect()
  },[items])
  const cut=Math.max(items.length-count,0)
  return <div className="ctx-bar">
    <div className="chip-mirror" aria-hidden ref={mirror}>{mirrors}
      {items.map(a=><Chip key={a.id} a={a} disabled/>)}
      {items.map((a,i)=><button className="chip" key={a.id+'-more'}>+{i+1}개</button>)}
    </div>
    {actions}
    {items.slice(0,count).map((a,i)=><Chip key={a.id} a={a} disabled={disabled} paired={!!t.linked(i).length} remove={()=>void act(()=>t.remove(i))}/>)}
    {!!cut&&<Popover.Root open={all} onOpenChange={expand}>
      <Popover.Trigger className="chip" data-testid="ai-more">+{cut}개</Popover.Trigger>
      <Popover.Portal><Popover.Content className="af picker" side="top" sideOffset={6}><h4>첨부 {items.length}개</h4>
        {items.map((a,i)=><div key={a.id} className="pick-row"><span className="mono">{a.id}</span><Chip a={a} disabled={disabled} paired={!!t.linked(i).length} remove={()=>void act(()=>t.remove(i))}/></div>)}
      </Popover.Content></Popover.Portal>
    </Popover.Root>}
  </div>
}
export function ContextChips({open,set,selected}:{open:boolean,set:(b:boolean)=>void,selected:()=>void}){
  const {thread:t,act}=useAssistant()
  const skills=useQuery({...skillsQuery,enabled:!!t.project})
  const skill=t.scope?skills.data?.items.find(x=>x.id===t.scope?.skill_id):
    t.review?undefined:skills.data?.items.find(x=>x.is_default)
  const attachLabel=<><Plus/>첨부</>
  const skillLabel=<><Layers/><span className="truncate">{skill?.name??(t.scope?.skill_id?'스킬 확인':'스킬 없음')}</span></>
  const style='chip'+(skill?' on':'')
  const choose=(target:Target)=>{
    const index=t.has(target)
    set(false)
    void act(()=>index<0?t.add(target):t.remove(index)).then(done=>{if(done)selected()})
  }
  return <Fold mirrors={<><button className="chip">{attachLabel}</button><button className={style}>{skillLabel}</button></>} actions={<>
    <Popover.Root open={open} onOpenChange={set}>
      <Popover.Trigger className="chip" disabled={!t.editable||!!t.review} data-testid="ai-attach">{attachLabel}</Popover.Trigger>
      <Popover.Portal><Popover.Content className="af picker" side="top" sideOffset={6} align="start" collisionPadding={12}
        onCloseAutoFocus={e=>e.preventDefault()}>
        <Picker choose={choose}/>
      </Popover.Content></Popover.Portal>
    </Popover.Root>
    <Popover.Root>
      <Popover.Trigger disabled={!t.editable||!!t.review} data-testid="ai-skill" className={style} title={skill?.name}>{skillLabel}</Popover.Trigger>
      <Popover.Portal><Popover.Content className="af picker" side="top" align="start" sideOffset={6}>
        <h4>스킬 하나 선택</h4>
        {skills.error&&<Retry error={skills.error} retry={skills.refetch}/>}
        <Popover.Close className="pick-item" data-testid="ai-skill-none" onClick={()=>void act(()=>t.set(t.targets,null))}>스킬 없음{!skill&&<Check/>}</Popover.Close>
        {skills.data?.items.map(s=><Popover.Close key={s.id} data-testid={'ai-skill-'+s.name} className="pick-item" onClick={()=>void act(()=>t.set(t.targets,s.id))}>
          <span className="truncate">{s.name}</span>{s.is_default&&<small className="muted">기본</small>}{s.id===skill?.id&&<Check/>}
        </Popover.Close>)}
        {!skills.data?.items.length&&<p className="muted">Settings의 스킬에서 먼저 만들어 주세요.</p>}
      </Popover.Content></Popover.Portal>
    </Popover.Root>
  </>}/>
}
