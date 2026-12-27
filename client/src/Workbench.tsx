import {AssistantContext,Thread} from './relay'
import {assistantOnEntry} from './assistantPanel'
import type {Citation} from './schema'
import type {Target} from './assistantLogic'
import {lazy,Suspense,useState,useRef,useMemo,useReducer,useEffect,useLayoutEffect,useCallback} from 'react'
import {useQuery,useQueryClient} from '@tanstack/react-query'
import {History,Ellipsis,Save,X,FileUp,FileDown,FolderPlus,Table2,FileText,PanelsTopLeft} from 'lucide-react'
import {toast} from 'sonner'
import {host,listen} from './bridge'
import {api,type DocNode,type DocumentDto} from './api'
import type {Revision,Project,Table} from './schema'
import type {EditorHandle} from './editor'
import {CloseGate,Session} from './session'
import {Icon,Item,Menu,Modal,ActionDialog,Retry,report,type Action} from './ui'
import Layout from './Layout'
import Memo from './Memo'
import ErrorBoundary from './ErrorBoundary'
import {Destination,Explorer,FileIcon,Search,nodes} from './Explorer'
import Settings from './Settings'
import DataFolder from './DataFolder'

const Sheet=lazy(()=>import('./sheet/SheetEditor'))
class Space {
  tabs:string[]=[]
  active=''
  selected:string|null=null
  expanded=new Set<string>()
  docs=new Map<string,Session>()
  result?:{path:string}
  constructor(readonly project:string,readonly thread:Thread){}
  select(id:string){
    this.active=id
    if(!this.tabs.includes(id))this.tabs.push(id)
  }
  drop(id:string){
    const index=this.tabs.indexOf(id)
    this.tabs=this.tabs.filter(t=>t!==id)
    this.docs.delete(id)
    if(id===this.active)this.active=this.tabs[Math.min(index,this.tabs.length-1)]??''
  }
}
function Editor({s,active,onSave}:{s:Session,active:boolean,onSave:()=>Promise<DocumentDto|null>}){
  const Component=s.doc.kind==='sheet'?Sheet:Memo
  const launched=useRef(false),mounted=useRef(true)
  useLayoutEffect(()=>{mounted.current=true;return ()=>{mounted.current=false}},[])
  const attach=useCallback((handle:EditorHandle|null)=>{
    s.editor=handle
    if(!handle)return
    if(s.state==='loading'){s.state='ready';queueMicrotask(s.notify)}
    if(!s.importing||launched.current)return
    launched.current=true
    const file=s.importing
    queueMicrotask(async()=>{
      try{
        if(!mounted.current)return
        await handle.importXlsx!(file)
        if(!mounted.current)return
        s.importing=null
        await s.save(()=>mounted.current)
        if(mounted.current)toast.success('워크북을 가져왔습니다.')
      }catch(e){
        if(!mounted.current)return
        if(s.importing)s.importError=true
        s.importing=null
        s.failed(e instanceof Error?e.message:'워크북을 확인해 주세요.')
      }
    })
  },[s])
  return <Suspense fallback={<div className="empty">시트를 여는 중…</div>}>
    <Component ref={attach} onSave={onSave} doc={s.doc} active={active} dirty={s.dirty} onChange={()=>{if(mounted.current)s.touch()}} onError={message=>{if(mounted.current)s.failed(message)}}/>
  </Suspense>
}
function HistoryList({s,close}:{s:Session,close:()=>void}){
  const url='/documents/'+s.doc.id,client=useQueryClient()
  const query=useQuery({queryKey:['history',s.doc.project_id,s.doc.id,s.doc.version],queryFn:({signal})=>api.page<Revision>(url+'/revisions',signal)})
  const [picked,pick]=useState<number>(),[busy,wait]=useState(false)
  async function restore(){
    wait(true)
    try{
      const doc=await api.write<DocumentDto>(url+'/restore','POST',{version:picked,expected_version:s.doc.version})
      s.reset(doc)
      void client.invalidateQueries({queryKey:['tree',doc.project_id]})
      void client.invalidateQueries({queryKey:['tables',doc.project_id]})
      close()
    }catch(e){report(e);wait(false)}
  }
  return <Modal title="버전 이력" close={()=>{if(!busy)close()}}><div data-action-busy={busy} className="dialog-body">
    {query.error&&<Retry error={query.error} retry={query.refetch}/>}
    {query.data?.items.map(r=><button key={r.version} className={'tree-item'+(r.version===picked?' active':'')} disabled={r.version===s.doc.version} onClick={()=>pick(r.version)}>
      <span className="mono">v{r.version}</span>{new Date(r.created_at).toLocaleString('ko-KR',{hour12:false})}{r.version===s.doc.version&&' · 현재'}
    </button>)}
  </div><footer className="dialog-foot"><button className="btn btn-primary" onClick={restore} disabled={!picked||busy}>선택한 버전으로 복원</button></footer></Modal>
}

export default function Workbench(){
  const client=useQueryClient()
  const [,redraw]=useReducer(n=>n+1,0)
  const [aiChoice,setAI]=useState<boolean>(),[current,choose]=useState(''),[busy,lock]=useState(false)
  const [dialog,modal]=useState<''|'search'|'settings'|'history'>('')
  const [action,ask]=useState<Action>(),[moving,move]=useState<DocNode>()
  const [opening,loading]=useState<DocNode>(),[loadError,fail]=useState<unknown>()
  const xlsx=useRef<HTMLInputElement>(null),target=useRef<string|null>(null)
  const spaces=useRef(new Map<string,Space>()).current
  const projects=useQuery({queryKey:['projects'],queryFn:({signal})=>api.page<Project>('/projects?archived=false',signal)})
  const list=projects.data?.items??[]
  const project=list.find(p=>p.id===current)??list[0],pid=project?.id??''
  if(!spaces.has(pid))spaces.set(pid,new Space(pid,new Thread(pid,client)))
  const space=spaces.get(pid)!,s=space.docs.get(space.active)
  // 초안을 지우거나 실행이 끝나도 현재 작업 중인 패널은 접지 않는다.
  const kind=s?.doc.kind
  const ai=useMemo(()=>assistantOnEntry(aiChoice,kind,space.thread),[aiChoice,kind,space.thread,space.active])
  const previous=useRef(space.thread)
  useLayoutEffect(()=>{
    if(previous.current===space.thread)return
    previous.current.leave()
    previous.current=space.thread
  },[space.thread])
  const tables=useQuery({queryKey:['tables',pid],enabled:!!pid,queryFn:({signal})=>api.page<Table>('/projects/'+pid+'/tables',signal)})
  const [gate]=useState(()=>new CloseGate(lock,(request_id,canClose)=>{host('close_result',{request_id,canClose}).catch(()=>gate.cancel(request_id))}))
  const openingSeq=useRef(0)
  function refresh(p:string){
    for(const kind of ['tree','tables','find'])void client.invalidateQueries({queryKey:[kind,p]})
  }
  async function save(t:Session,live=()=>true){
    const sent=await t.save(live)
    if(sent)refresh(t.doc.project_id)
    return sent
  }
  async function saveForAttachment(w:Space,tab:Session){
    const epoch=tab.epoch, id=tab.doc.id
    const live=()=>previous.current===w.thread && w.active===id && w.docs.get(id)===tab &&
      !gate.id && epoch===tab.epoch && !!tab.editor
    if(!live())return null
    await tab.editor!.commit()
    await save(tab,live)
    return live()&&!tab.dirty&&!tab.pending&&!tab.error?tab.doc:null
  }
  async function flush(live:()=>boolean,only?:Session){
    if(document.querySelector('[data-settings-dirty=true]')){
      toast('설정 변경을 저장하거나 버린 뒤 다시 닫아 주세요.')
      return false
    }
    if(gate.id&&document.querySelector('[data-action-busy=true]'))return false
    for(const w of spaces.values())for(const tab of w.docs.values()){
      if(only&&tab!==only)continue
      try{
        await save(tab,live)
        if(live()&&tab.dirty)await save(tab,live)
        if(!live()||tab.dirty)return false
      }catch(e){
        if(live()){
          choose(w.project);w.select(tab.doc.id);redraw()
          if(!tab.error)tab.failed(e instanceof Error?e.message:'저장하지 못했습니다.')
        }
        return false
      }
    }
    return live() && Array.from(spaces.values()).every(w=>Array.from(w.docs.values()).every(t=>
      (only&&only!==t)||(!t.dirty&&!t.pending&&!t.importing&&!t.importError&&!t.conflict&&!t.error)))
  }
  const showDialog=async(which:typeof dialog)=>{
    try{await s?.editor?.commit();modal(which)}catch(e){report(e)}
  }
  function saveCurrent(){
    if(s)save(s).then(sent=>{if(sent)toast.success('저장했습니다.')}).catch(report)
  }
  useLayoutEffect(()=>{
    const off=listen<{request_id:string}>('prepare_close',({request_id})=>{void gate.run(request_id,flush)})
    const cancel=listen<{request_id:string}>('close_cancelled',e=>gate.cancel(e.request_id))
    function shortcut(e:KeyboardEvent){
      if(busy){e.preventDefault();e.stopImmediatePropagation();return}
      if(e.isComposing||e.keyCode===229||document.querySelector('[role=dialog], [role=menu]'))return
      if(e.ctrlKey&&!e.shiftKey&&['s','k'].includes(e.key.toLowerCase())){
        e.preventDefault();e.stopImmediatePropagation()
        if(e.key.toLowerCase()==='k')void showDialog('search')
        else saveCurrent()
      }
    }
    const guard=(e:Event)=>{if(busy&&e.isTrusted){e.preventDefault();e.stopImmediatePropagation()}}
    const guarded=['beforeinput','paste','cut','drop','pointerdown']
    guarded.forEach(name=>window.addEventListener(name,guard,true))
    window.addEventListener('keydown',shortcut,true)
    return ()=>{
      off();cancel()
      guarded.forEach(name=>window.removeEventListener(name,guard,true))
      window.removeEventListener('keydown',shortcut,true)
    }
  })
  useLayoutEffect(()=>{
    document.querySelector('.tab.active')?.scrollIntoView({block:'nearest',inline:'nearest'})
  },[pid,space.active])
  async function leave(then:()=>void,only?:Session){
    if(busy)return
    lock(true)
    try{if(await flush(()=>!gate.id,only))then()}
    finally{if(!gate.id)lock(false)}
  }
  function changing(){
    if(space.thread.reviewing){
      toast('전처리를 중지하거나 완료한 후 프로젝트를 전환하세요.')
      setAI(true)
      return false
    }
    return true
  }
  function switchProject(id:string){
    if(!changing())return
    if(id!==pid)void leave(()=>{openingSeq.current++;loading(undefined);fail(null);choose(id)})
  }
  function projectDialog(){
    if(!changing())return
    ask({title:'새 프로젝트',initial:'내 프로젝트',confirm:'만들기',apply:async name=>{
      const p=await api.write<Project>('/projects','POST',{name})
      await projects.refetch()
      switchProject(p.id)
    }})
  }
  async function activate(id:string){
    const seq=++openingSeq.current
    loading(undefined);fail(null)
    if(id===space.active)return
    try{await s?.editor?.commit()}catch(e){report(e);return}
    if(seq===openingSeq.current&&!gate.id&&(space.tabs.includes(id)||id==='data')){
      space.select(id);redraw()
    }
  }
  function show(doc:DocumentDto,file?:File){
    const session=new Session(doc,redraw)
    session.importing=file??null
    space.docs.set(doc.id,session)
    space.select(doc.id)
    redraw()
  }
  async function open(item:DocNode){
    if(item.kind==='folder'){
      if(item.id&&space.expanded.has(item.id))space.expanded.delete(item.id)
      else if(item.id)space.expanded.add(item.id)
      space.selected=item.id&&space.expanded.has(item.id)?item.id:item.parent_id??null
      redraw();return
    }
    if(space.docs.has(item.id))return activate(item.id)
    const seq=++openingSeq.current
    loading(item);fail(null)
    try{
      await s?.editor?.commit()
      const doc=await client.fetchQuery({queryKey:['document',pid,item.id],queryFn:({signal})=>api.get<DocumentDto>('/documents/'+item.id,signal)})
      if(seq===openingSeq.current&&!gate.id){show(doc);loading(undefined)}
    }catch(e){if(seq===openingSeq.current)fail(e)}
  }
  async function openDocument(w:Space,id:string){
    const root=nodes(w.project,null)
    const seq=openingSeq.current
    const live=()=>!gate.id && seq===openingSeq.current && previous.current===w.thread && w.active==='data'
    void client.invalidateQueries({queryKey:['find',w.project]})
    await client.cancelQueries({queryKey:root.queryKey,exact:true})
    const items=await client.fetchQuery({...root,staleTime:0})
    if(!live())return
    const sheet=items.find(n=>n.id===id&&n.kind==='sheet')
    if(!sheet)throw Error('생성한 시트를 목록에서 확인할 수 없습니다. 프로젝트를 다시 열어 주세요.')
    await open(sheet)
  }
  function add(kind:DocNode['kind']|'xlsx',parent:string|null,file?:File){
    if(kind==='xlsx'){target.current=parent;xlsx.current?.click();return}
    const name={folder:'폴더',memo:'메모',sheet:'시트'}[kind]
    ask({title:file?'워크북 가져오기':'새 '+name,initial:file?file.name.replace(/\.xlsx$/i,''):'새 '+name,confirm:file?'가져오기':'만들기',apply:async name=>{
      await s?.editor?.commit()
      openingSeq.current++;loading(undefined);fail(null)
      const doc=await api.write<DocumentDto>('/projects/'+pid+'/documents','POST',{name,parent_id:parent,kind})
      if(parent)space.expanded.add(parent)
      if(kind!=='folder')show(doc,file)
      refresh(pid);redraw()
    }})
  }
  async function update(n:DocNode,changes?:{name?:string,parent_id?:string|null}){
    const tab=space.docs.get(n.id)
    if(tab&&changes)await save(tab)
    if(tab?.pending)await tab.pending
    const latest=tab?.doc??n
    const result=await api.write<DocumentDto>('/documents/'+n.id,changes?'PATCH':'DELETE',{expected_version:latest.version,...changes})
    if(!changes){space.drop(n.id);if(n.id===space.selected)space.selected=null}
    else if(tab){tab.doc=result;tab.editor?.saved(result)}
    if(changes?.parent_id)space.expanded.add(changes.parent_id)
    refresh(pid);redraw()
  }
  function edit(n:DocNode,op:'rename'|'delete'|'move'){
    if(op==='move'){move(n);return}
    if(op==='rename')ask({title:'이름 변경',initial:n.name,apply:name=>update(n,{name})})
    else ask({title:'삭제',detail:'‘'+n.name+'’ 문서와 저장하지 않은 변경을 삭제할까요?',confirm:'삭제',apply:()=>update(n)})
  }
  async function locate(n:DocNode){
    if(n.kind!=='folder')return open(n)
    let parent:string|null=n.id
    while(parent){
      space.expanded.add(parent)
      const node:DocNode=await api.get('/documents/'+parent)
      parent=node.parent_id
    }
    space.selected=n.id;redraw()
    requestAnimationFrame(()=>document.querySelector<HTMLElement>('[data-testid="tree-'+n.id+'"]')?.focus())
  }
  async function download(){
    if(!s?.editor?.exportXlsx)return
    const url=URL.createObjectURL(await s.editor.exportXlsx())
    const link=document.createElement('a')
    link.href=url;link.download=s.doc.name.replace(/\.xlsx$/i,'')+'.xlsx'
    link.click();setTimeout(()=>URL.revokeObjectURL(url),30000)
  }
  async function jump(c:Citation,target:Target){
    if(target.kind!=='table'||target.version!==c.version)throw Error('표 버전이 달라졌습니다.')
    const check=openingSeq.current
    const doc=await client.fetchQuery({queryKey:['document',pid,c.document_id],queryFn:({signal})=>api.get<DocumentDto>('/documents/'+c.document_id,signal)})
    if(check!==openingSeq.current||gate.id)return
    const table=doc.tables.find(x=>x.id===target.table_id)
    if(doc.project_id!==pid||!table||doc.version!==c.version||table.sheet_id!==c.sheet_id||
      table.good_version!==c.version||table.attempted_version!==c.version||table.error_code||table.spec.needs_review)
      throw Error('현재 버전에서 확인할 수 없는 출처입니다.')
    await open(doc)
    const seq=openingSeq.current
    const start=performance.now()
    while(seq===openingSeq.current&&!gate.id&&space.active===doc.id){
      await new Promise(requestAnimationFrame)
      if(seq!==openingSeq.current||gate.id||space.active!==doc.id)return
      const tab=space.docs.get(doc.id)
      if(!tab||tab.doc.version!==c.version||tab.dirty||tab.error)throw Error('저장한 표 버전을 다시 확인하세요.')
      if(tab.editor?.jump){
        tab.editor.jump(table,c.source_cell)
        setAI(choice=>choice??true)
        return
      }
      if(performance.now()-start>10000)throw Error('시트가 열리면 다시 확인하세요.')
    }
  }
  const context={
    thread:space.thread,reveal:()=>setAI(true),jump,
    result:(path:string)=>{space.result={path};void activate('data');redraw()},
    dirty:(id:string)=>{const tab=space.docs.get(id);return !!(tab?.dirty||tab?.error||tab?.pending)}
  }
  const data=()=>{void activate('data')}
  const settings=()=>{void showDialog('settings')}
  const close=()=>modal('')
  const tree=<Explorer project={pid} active={space.active} selected={space.selected} expanded={space.expanded} open={open} edit={edit} add={add} settings={settings} data={data} tables={new Set(tables.data?.items.map(t=>t.document_id))}/>
  return <div className="af app">
    <AssistantContext.Provider value={context}>
    <Layout left={tree} project={project} projects={list} switchProject={switchProject} create={projectDialog} search={()=>void showDialog('search')} showAI={ai} setAI={setAI}>
      <header className="tabs">
        <div className="tab-list" onWheel={e=>{if(!e.deltaX)e.currentTarget.scrollLeft+=e.deltaY}}>
          {space.tabs.map(id=>{
            const t=space.docs.get(id),name=t?.doc.name??'Data_Folder'
            return <div className={'tab'+(id===space.active?' active':'')} key={id}>
              <button className="flex items-center gap-1" data-testid={'tab-'+id} onClick={()=>activate(id)} aria-pressed={id===space.active}>
                <FileIcon kind={t?.doc.kind??'data'}/><span className="truncate tab-name">{name}</span>{t?.dirty&&<span title="미저장">•</span>}
              </button>
              <Icon label={name+' 닫기'} onClick={()=>{
                const remove=()=>{space.drop(id);redraw()}
                if(t)void leave(remove,t);else remove()
              }}><X size={13}/></Icon>
            </div>
          })}
        </div>
        <div className="tab-actions">
          <Icon label="저장 (Ctrl+S)" data-testid="save" disabled={!s||s.state==='saving'} onClick={saveCurrent}><Save/></Icon>
          <Menu align="end" trigger={<Icon label="문서 메뉴" data-testid="more"><Ellipsis/></Icon>}>
            <Item disabled={!pid} onClick={()=>add('xlsx',space.selected)}><FileUp/>워크북 가져오기</Item>
            <Item data-testid="export-xlsx" disabled={s?.doc.kind!=='sheet'} onClick={()=>download().catch(report)}><FileDown/>워크북 내보내기</Item>
            <Item disabled={!s} onClick={()=>s&&leave(()=>modal('history'),s)}><History/>버전 이력</Item>
          </Menu>
          {!ai&&<button data-testid="ai-open" className="btn btn-soft btn-sm" onClick={()=>setAI(true)}>✦ AI 열기</button>}
        </div>
      </header>
      <input type="file" ref={xlsx} hidden data-testid="import-xlsx" accept=".xlsx" onChange={e=>{const file=e.target.files?.[0];if(file)add('sheet',target.current,file);e.target.value=''}}/>
      {opening&&(loadError?<Retry error={loadError} retry={()=>open(opening)}/>:<div className="muted">문서를 여는 중…</div>)}
      {projects.error&&<Retry error={projects.error} retry={projects.refetch}/>}
      {!space.tabs.length&&!projects.isPending&&<div className="empty">
        <span className="mark"><PanelsTopLeft/></span>
        <h2>{project?.name??'ArkFlow'}</h2>
        {project?<div className="flex gap-2">
          <button className="btn btn-outline" onClick={()=>add('sheet',space.selected)}><Table2/>새 시트</button>
          <button className="btn btn-outline" onClick={()=>add('memo',space.selected)}><FileText/>새 메모</button>
        </div>:<button className="btn btn-primary" data-testid="new-project" onClick={projectDialog}><FolderPlus/>새 프로젝트</button>}
      </div>}
      {Array.from(spaces.values()).flatMap(w=>w.tabs.map(id=>{
        const tab=w.docs.get(id),active=pid===w.project&&space.active===id
        return <section className={'view'+(active?' active':'')+(tab?'':' folder-view')} key={w.project+id} hidden={!active} data-state={tab?.state}>
          {tab?.importing&&<div className="notice">워크북을 확인하고 있습니다…</div>}
          {tab?.error&&<div className="notice" role="alert">{tab.error}
            {tab.importError?<button className="btn btn-outline" onClick={()=>edit(tab.doc,'delete')}>가져오기 취소</button>:tab.conflict?
              <button className="btn btn-outline" onClick={()=>ask({title:'현재 저장본 열기',detail:'미저장 변경을 버리고 현재 저장본으로 바꿀까요?',apply:async()=>tab.reset(await api.get('/documents/'+id))})}>저장본 열기</button>:
              <button className="btn btn-outline" onClick={saveCurrent}>다시 시도</button>}
          </div>}
          {tab?<ErrorBoundary key={tab.epoch} session={tab}><Editor s={tab} active={active} onSave={()=>saveForAttachment(w,tab)}/></ErrorBoundary>:<DataFolder project={w.project} active={active} openDocument={id=>openDocument(w,id)} ask={ask} reveal={w.result} consumed={()=>{w.result=undefined}}/>}
        </section>
      }))}
    </Layout>
    </AssistantContext.Provider>
    {action&&<ActionDialog action={action} close={()=>ask(undefined)}/>}
    {moving&&<Destination item={moving} project={pid} move={parent_id=>update(moving,{parent_id})} close={()=>move(undefined)}/>}
    {dialog==='settings'&&<Settings project={pid} projects={list} close={close} skillChanged={id=>{
      for(const w of spaces.values())if(w.thread.scope?.skill_id===id)
        w.thread.invalidate('스킬이 변경되어 이전 첨부 권한을 해제했습니다.')
    }}/>}
    {dialog==='search'&&<Search project={pid} close={close} data={data} settings={settings} select={n=>locate(n).catch(report)}/>}
    {dialog==='history'&&s&&<HistoryList s={s} close={close}/>}
    {busy&&<div className="af-busy" aria-label="문서 저장 중"/>}
  </div>
}
