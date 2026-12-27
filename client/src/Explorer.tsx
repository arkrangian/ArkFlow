import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import * as Context from '@radix-ui/react-context-menu'
import {Command} from 'cmdk'
import {FileText,Folder,FolderOpen,FolderPlus,FilePlus2,Table2,ChevronRight,ChevronDown,Settings,FolderInput,FileUp} from 'lucide-react'
import {api,type DocNode} from './api'
import {Menu,Icon,Item,Modal,Retry} from './ui'

export const nodes=(project:string,parent:string|null)=>({
  queryKey:['tree',project,parent],
  queryFn:({signal}:{signal:AbortSignal})=>api.page<DocNode>('/projects/'+project+'/documents'+(parent?'?parent_id='+parent:''),signal).then(p=>p.items)
})
export function FileIcon({kind}:{kind:DocNode['kind']|'data'}){
  if(kind==='sheet')return <Table2 color="var(--green)"/>
  if(kind==='data')return <FolderInput color="var(--accent)"/>
  return kind==='folder'?<Folder/>:<FileText/>
}
export interface TreeProps {
  project:string
  active:string
  selected:string|null
  expanded:Set<string>
  open:(item:DocNode)=>void
  add:(kind:DocNode['kind']|'xlsx',parent:string|null)=>void
  edit:(item:DocNode,op:'rename'|'delete'|'move')=>void
  settings:()=>void
  data:()=>void
  tables:Set<string>
}
function Branch({tree:t,parent,level}:{tree:TreeProps,parent:string|null,level:number}){
  const result=useQuery(nodes(t.project,parent))
  return <>
    {result.error&&<Retry retry={result.refetch} error={result.error}/>}
    {result.data?.map(n=>{
      const folder=n.kind==='folder',open=t.expanded.has(n.id)
      return <div key={n.id}>
        <Context.Root><Context.Trigger asChild>
          <button title={n.name} data-testid={'tree-'+n.id} className={'tree-item'+(t.active===n.id||folder&&t.selected===n.id?' active':'')} style={{paddingLeft:8+level*14}} onClick={()=>t.open(n)} aria-expanded={folder?open:undefined}>
            {folder?(open?<><ChevronDown/><FolderOpen/></>:<><ChevronRight/><Folder/></>):<FileIcon kind={n.kind}/>}
            <span className="truncate">{n.name}</span>
            {t.tables.has(n.id)&&<span className="tree-dot" title="AI 표"/>}
          </button></Context.Trigger>
          <Context.Portal><Context.Content className="af menu">
            {folder&&(['sheet','memo','folder'] as const).map(kind=><Context.Item key={kind} className="menu-row" onSelect={()=>t.add(kind,n.id)}>새 {{folder:'폴더',sheet:'시트',memo:'메모'}[kind]}</Context.Item>)}
            <Context.Item className="menu-row" onSelect={()=>t.edit(n,'rename')}>이름 변경</Context.Item>
            <Context.Item className="menu-row" onSelect={()=>t.edit(n,'move')}>이동…</Context.Item>
            <Context.Item className="menu-row" onSelect={()=>t.edit(n,'delete')}>삭제…</Context.Item>
          </Context.Content></Context.Portal>
        </Context.Root>
        {folder&&open&&<Branch tree={t} parent={n.id} level={level+1}/>}
      </div>
    })}
  </>
}
export function Explorer(t:TreeProps){
  return <aside className="sidebar" data-testid="sidebar">
    <div className="sb-top"><span className="sb-title">워크스페이스</span>
      <div className="flex gap-1">
        <Icon data-testid="new-folder" label="새 폴더" disabled={!t.project} onClick={()=>t.add('folder',t.selected)}><FolderPlus/></Icon>
        <Menu align="end" trigger={<Icon label="새 문서" data-testid="new-document" disabled={!t.project}><FilePlus2/></Icon>}>
          <Item data-testid="new-sheet" onClick={()=>t.add('sheet',t.selected)}><Table2/>새 시트</Item>
          <Item data-testid="new-memo" onClick={()=>t.add('memo',t.selected)}><FileText/>새 메모</Item>
          <Item onClick={()=>t.add('xlsx',t.selected)}><FileUp/>워크북 가져오기</Item>
        </Menu>
      </div>
    </div>
    <div className="sb-tree" onClick={e=>{if(e.target===e.currentTarget)t.open({kind:'folder',id:''} as DocNode)}}>
      {t.project&&<><Branch key={t.project} tree={t} parent={null} level={0}/>
        <div className="tree-sep"/>
        <button className={'tree-item'+(t.active==='data'?' active':'')} data-testid="open-data" onClick={t.data}><FileIcon kind="data"/>Data_Folder</button>
      </>}
    </div>
    <footer className="sb-footer"><button className="settings-entry" data-testid="settings" onClick={t.settings}><Settings/>Settings</button></footer>
  </aside>
}

export function Search({project,close,select,settings,data}:{project:string,close:()=>void,select:(n:DocNode)=>void,settings:()=>void,data:()=>void}){
  const [q,set]=useState('')
  const term=q.trim()
  const query=useQuery({queryKey:['find',project,term],enabled:!!project,queryFn:({signal})=>api.page<DocNode>('/projects/'+project+'/documents'+(term?'?q='+encodeURIComponent(term):''),signal)})
  return <Modal title="빠르게 열기" custom close={close}><Command label="검색" shouldFilter={false}>
    <Command.Input className="cmd-input" data-testid="search-input" value={q} onValueChange={set} maxLength={120} placeholder="파일·폴더·설정 빠르게 열기…"/>
    <Command.List className="cmd-list">
      {query.error&&<Retry retry={query.refetch} error={query.error}/>}
      <Command.Empty className="dialog-body">{query.isFetching?'검색 중…':'결과가 없습니다.'}</Command.Empty>
      {query.data?.items.map(n=><Command.Item key={n.id} value={n.id} className="cmd-row" onSelect={()=>{close();select(n)}}><FileIcon kind={n.kind}/>{n.name}</Command.Item>)}
      {project&&'data_folder'.includes(term.toLowerCase())&&<Command.Item className="cmd-row" onSelect={()=>{close();data()}}><FolderInput/>Data_Folder</Command.Item>}
      {'settings 설정 저장소'.includes(term.toLowerCase())&&<Command.Item className="cmd-row" onSelect={()=>{close();setTimeout(settings,0)}}><Settings/>Settings</Command.Item>}
    </Command.List>
  </Command></Modal>
}
export function Destination({project,item,move,close}:{project:string,item:DocNode,move:(id:string|null)=>Promise<void>,close:()=>void}){
  const [path,set]=useState<DocNode[]>([]),[error,fail]=useState(''),[busy,wait]=useState(false)
  const parent=path.at(-1)?.id??null,folders=useQuery(nodes(project,parent))
  return <Modal title={item.name+' 이동'} close={close}>
    <div className="dialog-body">
      <button className="menu-row" onClick={()=>set([])}>최상위</button>
      {path.map((p,i)=><button className="menu-row" key={p.id} onClick={()=>set(path.slice(0,i+1))}>› {p.name}</button>)}
      <div className="menu-rule"/>
      {folders.data?.filter(f=>f.kind==='folder'&&f.id!==item.id).map(f=><button key={f.id} className="menu-row" onClick={()=>set([...path,f])}><Folder/>{f.name}</button>)}
      {error&&<div className="notice">{error}</div>}
    </div>
    <footer className="dialog-foot"><button className="btn btn-primary" disabled={busy||parent===item.parent_id} onClick={()=>{wait(true);move(parent).then(close).catch(e=>{fail(e.message);wait(false)})}}>여기로 이동</button></footer>
  </Modal>
}
