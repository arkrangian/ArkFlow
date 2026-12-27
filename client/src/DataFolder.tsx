import {useAssistant} from './relay'
import {isOutput,source} from './assistantLogic'
import {useEffect,useRef,useState,type DragEvent} from 'react'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import * as Context from '@radix-ui/react-context-menu'
import {ArrowLeft,Upload,File,Folder,Plus,Download,FilePlus2,FolderPlus,Table2,Paperclip} from 'lucide-react'
import {toast} from 'sonner'
import {api} from './api'
import {host,HostError,listen} from './bridge'
import type {Entry,ImportReport,Preview} from './schema'
import {Menu,Item,Icon,Retry,type Action,report} from './ui'

type Progress={import_id:string,done_bytes:number,total_bytes:number,request_id:string}
const bytes=(n:number)=>n>=1048576?(n/1048576).toFixed(1)+' MB':n>=1024?Math.ceil(n/1024)+' KB':n+' B'
const tabular=(n:Entry)=>n.kind==='file' && /\.(csv|tsv)$/i.test(n.name)
type Props={
  project:string,active:boolean,ask:(a:Action)=>void,reveal?:{path:string},consumed:()=>void,
  openDocument:(id:string)=>Promise<void>
}
export default function DataFolder({project,active,ask,reveal,consumed,openDocument}:Props){
  const chat=useAssistant(true)
  const client=useQueryClient(),[path,go]=useState(''),[selection,select]=useState(''),[filter,find]=useState('')
  const [progress,track]=useState<Progress>(),[busy,wait]=useState(false),[over,highlight]=useState(false),[fallback,pick]=useState(false)
  const [issues,show]=useState<string[]>([])
  const [checked,check]=useState(()=>new Set<string>())
  const id=useRef(''),list=useRef<HTMLDivElement>(null)
  const base='/projects/'+project+'/data',key=['data',project,path]
  const query=useQuery({queryKey:key,enabled:active,queryFn:({signal})=>api.page<Entry>(base+'?path='+encodeURIComponent(path),signal)})
  // 표시명은 목록과 경로 탐색에서만 쓴다. 읽기·반출·삭제는 원래 경로와 버전을 그대로 쓴다.
  const output=useQuery({queryKey:['data',project,'output'],enabled:active&&path.startsWith('output/'),
    queryFn:({signal})=>api.page<Entry>(base+'?path=output',signal)})
  const rows=query.data?.items??[],entry=rows.find(n=>n.path===selection)
  const preview=useQuery({queryKey:['preview',project,path,selection,entry?.entry_version],enabled:active&&entry?.kind==='file',
    queryFn:({signal})=>api.get<Preview>(base+'/preview?'+new URLSearchParams({path:selection,entry_version:entry!.entry_version}),signal)})
  const doc=preview.data
  useEffect(()=>listen<Progress>('import_progress',p=>{if(id.current===p.request_id)track(p)}),[])
  useEffect(()=>{
    const clear=()=>highlight(false)
    window.addEventListener('blur',clear)
    window.addEventListener('dragend',clear)
    return ()=>{window.removeEventListener('blur',clear);window.removeEventListener('dragend',clear)}
  },[])
  async function refresh(){
    await client.cancelQueries({queryKey:key})
    await client.invalidateQueries({queryKey:['data',project]})
    void client.invalidateQueries({queryKey:['storage']})
  }
  async function begin(kinds:string[],files?:File[]){
    if(!query.data||locked)return
    wait(true);show([]);pick(false)
    try{
      const result=await host<ImportReport>(files?'drop_import':'pick_import',{project_id:project,target:path,target_version:query.data.entry_version,kinds,count:kinds.length},files,value=>id.current=value)
      const errors=result.items.filter(n=>n.status!=='imported')
      show(errors.map(n=>n.path+' · '+(n.status==='skipped'?'이름 중복':n.status==='cancelled'?'취소':n.error==='QUOTA_EXCEEDED'?'공간 부족':'복사 실패')))
      toast(result.state==='cancelled'?'복사 취소':(result.items.length-errors.length)+'개 항목 복사 완료')
    }catch(e){
      if(e instanceof HostError&&e.code==='PICK_REQUIRED')pick(true)
      else report(e)
    }finally{
      id.current='';track(undefined)
      await refresh();wait(false)
    }
  }
  const eligible=(e:DragEvent)=>e.isTrusted&&!locked&&active&&query.data&&e.dataTransfer.types.includes('Files')
  function drop(e:DragEvent){
    highlight(false);e.preventDefault()
    if(!eligible(e))return
    const entries=Array.from(e.dataTransfer.items).filter(item=>item.kind==='file'),files=Array.from(e.dataTransfer.files)
    if(!files.length||files.length!==entries.length||files.length>20000)return pick(true)
    const kinds=[]
    for(const [i,item] of entries.entries()){
      const ent=item.webkitGetAsEntry?.()
      if(!ent||!ent.isDirectory&&!ent.isFile||ent.name!==files[i].name)return pick(true)
      kinds.push(ent.isDirectory?'folder':'file')
    }
    void begin(kinds,files)
  }
  function navigate(next:string){
    if(locked)return
    go(next);select('');check(new Set());show([]);find('');pick(false)
    if(list.current)list.current.scrollTop=0
  }
  const itemPayload=(n:Entry)=>({project_id:project,path:n.path,entry_version:n.entry_version})
  const transfer=useMutation({
    retry:false,gcTime:0,
    mutationFn:async({entry,command}:{entry:Entry,command:'open_csv_sheet'|'export_csv_xlsx'})=>{
      if(!tabular(entry)||!active)return
      const payload=itemPayload(entry)
      if(command==='open_csv_sheet'){
        const {id,warnings}=await host<{id:string,warnings:string[]}>(command,payload)
        if(warnings.length)toast.warning(warnings.join(' · '))
        await openDocument(id)
      }else{
        await host(command,payload)
        toast.success('XLSX 파일로 내보냈습니다.')
      }
    },
    onError:report
  })
  const locked=busy||transfer.isPending
  const attachable=active&&!locked&&chat.thread.editable&&!chat.thread.review&&chat.thread.project===project
  function toggle(value:string,on:boolean){
    check(prev=>{
      const next=new Set(prev)
      if(on)next.add(value)
      else next.delete(value)
      return next
    })
  }
  async function attach(paths:Set<string>){
    if(!attachable)return
    const current=new Map(rows.map(n=>[n.path,n]))
    chat.reveal()
    const done=await chat.act(()=>chat.thread.addMany(Array.from(paths,path=>{
      const item=current.get(path)
      if(!item)throw Error('선택한 항목이 변경되었습니다. 목록에서 다시 선택해 주세요.')
      return source(item)
    })))
    if(done)check(prev=>new Set([...prev].filter(path=>!paths.has(path))))
  }
  useEffect(()=>{
    if(active&&!locked&&reveal){
      navigate(reveal.path.slice(0,reveal.path.lastIndexOf('/')))
      select(reveal.path)
      consumed()
    }
  },[active,locked,reveal])
  function exportItem(n:Entry){
    host(n.kind==='folder'?'open_folder':'export_item',itemPayload(n)).catch(report)
  }
  function change(n?:Entry,remove=false){
    ask({title:n?remove?'삭제':'이름 변경':'새 폴더',initial:remove?undefined:n?.name??'새 폴더',detail:remove?'‘'+(n!.display_name?n!.display_name+' · '+n!.name:n!.name)+'’ 및 하위 항목을 삭제할까요?':undefined,apply:async name=>{
      const renamed=await api.write<Entry>(base+(n?'/entry':'/folders'),n?remove?'DELETE':'PATCH':'POST',n?{path:n.path,entry_version:n.entry_version,...(remove?{recursive:true}:{name})}:{parent:path,name})
      if(n)toggle(n.path,false)
      await refresh()
      if(n?.path===selection)select(renamed?.path??'')
    }})
  }
  const parts=path?path.split('/'):[],needle=filter.toLowerCase()
  const run=parts[0]==='output'?output.data?.items.find(n=>n.name===parts[1]):undefined
  return <div data-action-busy={transfer.isPending} style={{display:'flex',flexDirection:'column',height:'100%',outline:over?'2px dashed var(--accent)':'',outlineOffset:-3,background:over?'var(--accent-soft)':''}} data-testid="data-folder"
    onDragOver={e=>{e.preventDefault();if(eligible(e)){highlight(true);e.dataTransfer.dropEffect='copy'}}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))highlight(false)}} onDrop={drop}>
    <header className="folder-bar">
      <div className="crumb flex-1">
        {['Data_Folder',...parts].map((p,i)=><button key={i} className={i===parts.length?'cur':''}
          title={i===2&&run?.display_name?p:undefined} onClick={()=>navigate(parts.slice(0,i).join('/'))}>{i?'› ':''}{i===2?run?.display_name??p:p}</button>)}
        <small className="count">{rows.length}개</small>
      </div>
      <Menu align="end" trigger={<button className="btn btn-primary btn-sm" disabled={locked||!query.data}><Plus/>추가</button>}>
        <Item onClick={()=>begin(['file'])}><FilePlus2/>파일 가져오기</Item>
        <Item onClick={()=>begin(['folder'])}><Folder/>폴더 가져오기</Item>
        <Item onClick={()=>change()}><FolderPlus/>새 폴더</Item>
      </Menu>
      <button className="btn btn-outline btn-sm" disabled={!entry||entry.kind==='folder'||locked} onClick={()=>entry&&exportItem(entry)}><Download/>내보내기</button>
    </header>
    {query.error&&<Retry error={query.error} retry={query.refetch}/>}
    {fallback&&<div className="notice">복사를 시작하지 않았습니다.<button onClick={()=>begin(['folder'])}>폴더 직접 선택</button><button onClick={()=>begin(['file'])}>파일 선택</button></div>}
    {busy&&<div className="notice"><progress value={progress?.done_bytes} max={progress?.total_bytes||1}/><button disabled={!progress} onClick={()=>progress&&api.write('/imports/'+progress.import_id+'/cancel','POST').catch(report)}>취소</button></div>}
    {issues.length>0&&<div className="notice" style={{maxHeight:88,overflow:'auto'}}>{issues.map((text,i)=><span key={i}>{text}</span>)}<button onClick={()=>show([])}>닫기</button></div>}
    <div className="folder-split">
      <div className="folder-list">
        <div className="drop-strip" style={{cursor:'default'}}><Upload/>파일 또는 폴더를 여기에 놓으세요</div>
        <input type="search" aria-label="파일 필터" value={filter} onChange={e=>find(e.target.value)} placeholder="이 폴더에서 찾기" style={{margin:'4px 12px',padding:6}}/>
        <div className="selection-tools">
          <button className="btn btn-soft btn-sm" data-testid="data-attach-selected"
            disabled={!attachable||!checked.size} onClick={()=>void attach(checked)}>
            <Paperclip/>선택 {checked.size}개 AI에 첨부
          </button>
          <button className="btn btn-ghost btn-sm" data-testid="data-clear-selection"
            disabled={!checked.size} onClick={()=>check(new Set())}>선택 해제</button>
        </div>
        <div className="file-rows" ref={list}>
          {rows.filter(n=>n.name.toLowerCase().includes(needle)||n.display_name?.toLowerCase().includes(needle)).map(n=><Context.Root key={n.path}>
            <div className="file-choice">
              <input type="checkbox" checked={checked.has(n.path)} data-testid={'data-check-'+n.path}
                disabled={isOutput(n.path)||!attachable||chat.thread.has(source(n))>=0&&!checked.has(n.path)}
                aria-label={(n.display_name??n.name)+' 첨부 선택'}
                title={isOutput(n.path)?'실행 기록에서 확정된 결과를 첨부하세요.':undefined}
                onChange={e=>toggle(n.path,e.target.checked)}/>
              <Context.Trigger asChild><button data-testid={'entry-'+n.path} title={n.display_name?n.display_name+' · '+n.name:undefined}
              className={'file-row'+(selection===n.path?' active':'')} onContextMenu={()=>select(n.path)} onClick={()=>n.kind==='folder'?navigate(n.path):select(n.path)}>
              {n.kind==='folder'?<Folder/>:<File/>}<span className="truncate">{n.display_name??n.name}</span><span className="file-meta">{n.kind==='file'?bytes(n.size_bytes):'›'}</span>
              </button></Context.Trigger>
            </div>
            <Context.Portal><Context.Content className="af menu">
              <Context.Item className="menu-row" data-testid="data-attach"
                disabled={!attachable||isOutput(n.path)||chat.thread.has(source(n))>=0}
                onSelect={()=>void attach(new Set([n.path]))}>
                {chat.thread.has(source(n))>=0?'AI 대화에 첨부됨':'AI 대화에 첨부'}
              </Context.Item>
              {tabular(n)&&<>
                <Context.Item className="menu-row" data-testid="data-open-csv-sheet" disabled={locked}
                  onSelect={()=>transfer.mutate({entry:n,command:'open_csv_sheet'})}>시트로 열기</Context.Item>
                <Context.Item className="menu-row" data-testid="data-export-csv-xlsx" disabled={locked}
                  onSelect={()=>transfer.mutate({entry:n,command:'export_csv_xlsx'})}>XLSX로 내보내기</Context.Item>
              </>}
              <Context.Item className="menu-row" disabled={locked} onSelect={()=>exportItem(n)}>{n.kind==='folder'?'폴더 열기':'내보내기'}</Context.Item>
              {n.path!=='output'&&<><Context.Item className="menu-row" disabled={locked} onSelect={()=>change(n)}>이름 변경</Context.Item>
              <Context.Item className="menu-row" disabled={locked} onSelect={()=>change(n,true)}>삭제…</Context.Item></>}
            </Context.Content></Context.Portal>
          </Context.Root>)}
        </div>
      </div>
      <div className={'preview-pane'+(entry?.kind==='file'?' chosen':'')}>
        <div className="preview-head"><Icon className="icon-btn back-files" label="목록으로" onClick={()=>select('')}><ArrowLeft/></Icon><strong className="truncate">{entry?.display_name??entry?.name??'미리보기'}</strong></div>
        {entry&&tabular(entry)&&<div className="csv-actions">
          <button className="btn btn-outline btn-sm" data-testid="preview-open-csv-sheet" disabled={locked}
            onClick={()=>transfer.mutate({entry,command:'open_csv_sheet'})}><Table2/>시트로 열기</button>
          <button className="btn btn-outline btn-sm" data-testid="preview-export-csv-xlsx" disabled={locked}
            onClick={()=>transfer.mutate({entry,command:'export_csv_xlsx'})}><Download/>XLSX로 내보내기</button>
          {transfer.isPending&&<small role="status">{transfer.variables.command==='open_csv_sheet'?'시트 준비 중…':'내보내는 중…'}</small>}
        </div>}
        <div className="preview-body">
          {preview.error&&<Retry error={preview.error} retry={preview.refetch}/>}
          {entry?.kind!=='file'?<p className="muted">파일을 선택해 내용을 확인하세요.</p>:doc?.kind==='table'?<table><thead><tr>{doc.columns?.map((c,i)=><th key={i}>{c}</th>)}</tr></thead><tbody>
            {doc.rows?.map((row,i)=><tr key={i}>{row.map((v,j)=><td key={j}>{v}</td>)}</tr>)}
          </tbody></table>:doc?.kind==='binary'?<p>미리보기를 지원하지 않는 파일입니다. · {bytes(entry.size_bytes)}</p>:<pre>{doc?.text}</pre>}
        </div>
        {doc?.truncated&&<div className="hint-foot">일부 내용만 표시됩니다.</div>}
      </div>
    </div>
  </div>
}
