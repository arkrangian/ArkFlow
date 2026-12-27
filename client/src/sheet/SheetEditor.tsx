import {savedSelection} from '../assistantLogic'
import {useAssistant} from '../relay'
import {forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import * as Popover from '@radix-ui/react-popover'
import {ArrowRight, ChevronDown, ImagePlus, Table2, Grid2X2, X} from 'lucide-react'
import {toast} from 'sonner'
import {api, type Definition, type Table} from '../api'
import type {EditorProps, EditorHandle} from '../editor'
import {createSheet, type Book, type Engine, type Pointer, type SheetMeta} from './engine'
import {contains, parseRange, tableKey, validateRange, type Picture} from './tables.ts'
import {Modal} from '../ui'
import {TableDialog, Sources} from './TableDialog'
import './sheet.css'
import FormatBar from './FormatBar'
import {sheetLimits} from './bounds.ts'

function definitions(tables: Table[]): Definition[] {
  return tables.map(({id,sheet_id,name,range_a1,layout_type,spec})=>({id,sheet_id,name,range_a1,layout_type,spec}))
}

function ImageAnchor({p,doc,engine,remove}:{p:Picture;doc:string;engine:Engine;remove:()=>void}) {
  const node = useRef<HTMLDivElement>(null)
  const {data} = useQuery({queryKey:['image',doc,p.attachment_id], queryFn:({signal})=>api.image(p.attachment_id,signal), retry:false})
  const [url,setUrl] = useState('')
  useEffect(()=>{
    if (!data) return
    const src = URL.createObjectURL(data)
    setUrl(src)
    return ()=>URL.revokeObjectURL(src)
  },[data])
  useLayoutEffect(()=>{
    let request = 0
    const tick = ()=>{
      const box = engine.picturePosition(p)
      if (node.current) {
        node.current.hidden = !box
        if (box) for (const k of ['left','top','width','height'] as const) {
          const value = box[k]+'px'
          if (node.current.style[k]!==value) node.current.style[k] = value
        }
      }
      request = requestAnimationFrame(tick)
    }
    request = requestAnimationFrame(tick)
    return ()=>cancelAnimationFrame(request)
  },[engine,p])
  return <div ref={node} className="sh-picture">
    {url && <img data-testid="sheet-image" draggable={false} alt="시트 이미지" src={url}/>}
    <button type="button" aria-label="이미지 제거" onClick={remove}><X size={16}/></button>
  </div>
}

function SheetSize({engine,finish}:{engine:Engine;finish:()=>void}) {
  const {rows,columns}=engine.dimensions()
  const [open,toggle]=useState(false)
  const [busy,setBusy]=useState(false)
  async function extend(axis:'row'|'col'){
    if (busy) return
    setBusy(true)
    try {
      finish()
      await engine.extend(axis)
      toggle(false)
    } catch(error) { toast.error(error instanceof Error?error.message:'시트를 확장하지 못했습니다.') }
    finally { setBusy(false) }
  }
  const actions=<>
    <button type="button" data-testid="sheet-add-rows" disabled={busy} onClick={()=>void extend('row')}>+ 500행</button>
    <button type="button" data-testid="sheet-add-columns" disabled={busy} onClick={()=>void extend('col')}>+ 26열</button>
  </>
  const label=rows.toLocaleString('ko-KR')+'행 × '+columns.toLocaleString('ko-KR')+'열'
  return <div className="sh-size">
    <Popover.Root open={open} onOpenChange={toggle}>
      <Popover.Trigger data-testid="sheet-size" title={sheetLimits} aria-label={label+' · 크기와 한도'}>
        <Grid2X2 size={15}/><span>{label}</span><ChevronDown size={13}/>
      </Popover.Trigger>
      <Popover.Portal><Popover.Content className="sh-tables sh-size-menu" sideOffset={6} collisionPadding={8}>
        <b>{label}</b><p>{sheetLimits}</p>
        <div>{actions}</div>
      </Popover.Content></Popover.Portal>
    </Popover.Root>
    {!open && <div className="sh-expand">{actions}</div>}
  </div>
}

const initial:Pointer = {address:'A1',range:'A1:A1',sheet:'',value:'',multiple:false}
type Incoming = {file:File;sheet:string;row:number;col:number}

export default forwardRef<EditorHandle,EditorProps>(function SheetEditor(props,ref) {
  const {doc,active,dirty} = props
  const chat=useAssistant(true)
  const handlers = useRef(props)
  handlers.current = props
  const base = useRef(doc)
  const shell = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const formula = useRef<{p:Pointer;text:string}|null>(null)
  const engine = useRef<Engine|null>(null)
  const imported = useRef((doc.body.workbook ?? {}) as Book)
  const ids = useRef(new Map<string,string>())
  const inFlight = useRef(new Set<Promise<void>>())
  const issues = useRef<Incoming[]>([])
  const [failure,setFailure] = useState(false)
  const [meta,setMeta] = useState<SheetMeta>(()=>({tables:definitions(doc.tables),images:imported.current.images ?? []}))
  const model = useRef(meta)
  const [p,setPoint] = useState(initial)
  const [value,setValue] = useState(initial.value)
  const [addr,setAddr] = useState(initial.address)
  const [draft,setDraft] = useState<Definition>()
  const [resize,setResize] = useState<Definition>()
  const [loss,setLoss] = useState<{list:string[]; resolve:(yes:boolean)=>void}>()
  const [result,setResult] = useState<Table>()
  const [menu,setMenu] = useState(false)
  const [round,setRound] = useState(0)
  const [rendered,setRendered] = useState<Engine>()
  const here = parseRange(p.address)
  const selected = meta.tables.find(t=>t.sheet_id===p.sheet && !t.spec.needs_review && contains(parseRange(t.range_a1),here.startRow,here.startColumn))
  const report = (e:unknown) => handlers.current.onError(e instanceof Error?e.message:'편집한 내용을 확인하세요.')
  function replace(next: SheetMeta) {
    model.current = next
    setMeta(next)
    handlers.current.onChange()
  }
  function launch(book:Book) {
    engine.current?.dispose()
    const e = createSheet(host.current!,book,{
      warn:message=>toast.error(message),
      read:()=>model.current,
      replace:next=>replace({...next,tables:next.tables.map(t=>{
        const id = t.client_key && ids.current.get(t.client_key)
        return id ? {...t,client_key:undefined,id} : t
      })}),
      changed:()=>handlers.current.onChange(),
      point:next=>{
        setPoint(next)
        if (!formula.current) setValue(next.value)
        setAddr(next.address)
      },
    })
    engine.current=e
    setRound(v=>v+1)
  }
  useLayoutEffect(()=>{
    launch(imported.current)
    return ()=>{
      const old = engine.current
      engine.current=null
      // 라이브러리의 내부 React 루트는 외부 렌더가 끝난 뒤 정리한다.
      queueMicrotask(()=>old?.dispose())
    }
  },[])
  useLayoutEffect(()=>{
    const e = engine.current!
    let destination: Element | null = null
    const update=(event?:Event)=>{
      if (engine.current!==e) return
      if (event?.type==='pointerdown' && event.target instanceof Element) destination = event.target
      if (event?.type==='focusin' || event?.type==='pointerup' || event?.type==='pointercancel') destination = null
      const element = destination ?? document.activeElement
      const external = element?.closest('input,textarea,select,[contenteditable]:not([contenteditable=false])')
      const nativeInput = !!external && !host.current?.contains(external)
      const overlay = document.querySelector('[role=dialog],[role=alertdialog],[role=menu],[role=listbox]')
      e.block(!active || !!shell.current?.inert || nativeInput || !!overlay || !!draft || !!result || menu)
    }
    const deferred=()=>queueMicrotask(update)
    const observer = new MutationObserver(()=>update())
    observer.observe(document.body,{childList:true,subtree:true})
    document.addEventListener('focusin',update,true)
    document.addEventListener('focusout',deferred,true)
    document.addEventListener('pointerdown',update,true)
    document.addEventListener('pointerup',update,true)
    document.addEventListener('pointercancel',update,true)
    update()
    if (active) { e.sync(); e.refresh() }
    return ()=>{
      observer.disconnect()
      document.removeEventListener('focusin',update,true)
      document.removeEventListener('focusout',deferred,true)
      document.removeEventListener('pointerdown',update,true)
      document.removeEventListener('pointerup',update,true)
      document.removeEventListener('pointercancel',update,true)
    }
  },[round,active,menu,draft,result])
  useEffect(()=>{
    if (!active || !p.sheet) return
    const e = engine.current!
    let cancelled = false
    const highlights: {dispose():void}[] = []
    e.rendered().then(()=>{
      if (cancelled || engine.current!==e) return
      // 출처에서 처음 연 시트는 화면 좌표 서비스가 준비된 뒤에만 이동을 허용한다.
      setRendered(e)
      for (const t of meta.tables) {
        const h = e.highlight(t)
        if (h) highlights.push(h)
      }
    }).catch(()=>{if (!cancelled) handlers.current.onError('표 위치를 다시 확인하세요.')})
    return ()=>{cancelled=true; highlights.forEach(h=>h.dispose())}
  },[round,meta.tables,p.sheet,active])

  function submitValue() {
    const f = formula.current
    if (!f) return
    engine.current!.write(f.p,f.text)
    formula.current=null
  }
  async function commit() {
    submitValue()
    const e = engine.current!
    await e.commit()
    while (inFlight.current.size) await Promise.all(inFlight.current)
    if (issues.current.length) throw new Error('이미지를 다시 올리거나 삽입을 취소하세요.')
  }

  function upload(item:Incoming) {
    handlers.current.onChange()
    const task = (async()=>{
      const {file,sheet,row,col} = item
      if (file.size > 16*1024*1024) throw new Error('이미지는 16 MiB 이하로 선택하세요.')
      const image = await api.upload(doc.id,file)
      const bitmap = await createImageBitmap(file)
      const ratio = Math.min(1,320/bitmap.width,240/bitmap.height)
      const anchor = {row,col,width:bitmap.width*ratio,height:bitmap.height*ratio}
      bitmap.close()
      if (!engine.current?.sheet(sheet)) throw new Error('이미지를 삽입할 시트를 확인하세요.')
      replace({...model.current,images:[...model.current.images,{attachment_id:image.id,sheet_id:sheet,anchor}]})
    })().catch(e=>{
      issues.current.push(item)
      setFailure(true)
      report(e)
    }).finally(()=>inFlight.current.delete(task))
    inFlight.current.add(task)
  }
  function insert(file:File) {
    const point = engine.current!.pointer()
    const {startRow:row,startColumn:col} = parseRange(point.address)
    upload({file,sheet:point.sheet,row,col})
  }
  useEffect(()=>{
    if (!active) return
    const paste = (event:ClipboardEvent)=>{
      if (document.querySelector('[role=dialog],[role=alertdialog],[role=menu]')) return
      const data = event.clipboardData
      if (!data || data.types.includes('text/html') || data.types.includes('text/plain')) return
      const file = Array.from(data.files).find(f=>['image/jpeg','image/png'].includes(f.type))
      if (!file || !host.current?.contains(event.target as Node)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      insert(file)
    }
    window.addEventListener('paste',paste,true)
    return ()=>window.removeEventListener('paste',paste,true)
  },[active])

  useImperativeHandle(ref,()=>({
    commit,
    jump:active && rendered && rendered===engine.current ? (t,cell)=>jump(t,cell) : undefined,
    async snapshot() {
      const workbook = engine.current!.snapshot()
      const tables = model.current.tables
      const removed_table_ids = base.current.tables.map(t=>t.id).filter(id=>!tables.some(t=>t.id===id))
      return {body:{workbook,attachment_ids:[...new Set(model.current.images.map(p=>p.attachment_id))]},tables,removed_table_ids}
    },
    saved(next) {
      base.current=next
      for (const t of next.tables) if (t.client_key) ids.current.set(t.client_key,t.id)
      const tables = model.current.tables.map(t=>{
        const id = t.client_key && ids.current.get(t.client_key)
        if (!id) return t
        return {...t,id,client_key:undefined}
      })
      setMeta(model.current={...model.current,tables})
    },
    async importXlsx(file) {
      if (base.current.tables.length || dirty) throw new Error('새 시트 문서에서 가져오세요.')
      const container = shell.current!
      if (container.inert) throw new Error('통합 문서를 가져오는 중입니다.')
      container.inert=true
      engine.current?.block(true)
      try {
        const {readXlsx} = await import('./xlsx')
        const book = await readXlsx(file,async image=>(await api.upload(doc.id,image)).id,
          list=>new Promise<boolean>(resolve=>setLoss({list,resolve:yes=>{setLoss(undefined);resolve(yes)}})))
        if (!container.isConnected) throw new Error('문서를 다시 여세요.')
        imported.current=book
        setMeta(model.current={tables:[],images:book.images ?? []})
        launch(book)
        handlers.current.onChange()
      } finally {
        container.inert=false
        engine.current?.block(!handlers.current.active)
      }
    },
    async exportXlsx() {
      await commit()
      const {writeXlsx} = await import('./xlsx')
      return writeXlsx(engine.current!.snapshot(),api.image)
    },
  }))

  function apply(t:Definition) {
    const saved = model.current.tables
    const exists = saved.some(other=>tableKey(other)===tableKey(t))
    replace({...model.current,tables:exists?saved.map(other=>tableKey(other)===tableKey(t)?t:other):[...saved,t]})
    setDraft(undefined)
    setResize(undefined)
    toast.success(exists?'AI 표를 수정했습니다.':'AI 표로 지정했습니다.')
  }
  async function register() {
    try {
      await commit()
      const e=engine.current!, point=e.pointer()
      if (point.multiple) throw new Error('연속된 범위 하나를 선택하세요.')
      const grid=e.sheet(point.sheet)!
      const names=new Set(model.current.tables.map(t=>t.name.normalize('NFC').trim()))
      let n=1
      while(names.has('표 '+n))n++
      const t:Definition = {...resize ?? {client_key:crypto.randomUUID(),name:'표 '+n,layout_type:'raw_grid',spec:{}},
        sheet_id:point.sheet,range_a1:point.range}
      validateRange(grid,t,model.current.tables)
      const {needs_review,...spec} = t.spec
      setDraft({...t,spec})
    } catch (e) {report(e)}
  }
  const grid=draft && engine.current?.sheet(draft.sheet_id)
  const current = engine.current
  function jump(result:Table,source:string) {
      if (!current || !result || dirty || result.good_version!==doc.version ||
        result.document_id!==doc.id || result.attempted_version!==doc.version) throw new Error('저장 후 출처를 다시 확인하세요.')
      const name=current.title(result.sheet_id)
      const split=source.lastIndexOf('!')
      const prefix=source.slice(0,split)
      const cell=source.slice(split+1)
      const r=parseRange(cell)
      if (!name || ![name,"'"+name.replaceAll("'","''")+"'"].includes(prefix) || cell.includes(':') ||
        !contains(parseRange(result.range_a1),r.startRow,r.startColumn)) throw new Error('현재 셀 위치를 다시 확인하세요.')
      current.select(result.sheet_id,cell)
      setResult(undefined)
  }
  const summary = (t:Definition) => base.current.tables.find(origin=>origin.id===t.id)
  // 셀 값은 화면 좌표 서비스보다 먼저 읽힐 수 있다. 새 엔진이 준비될 때까지 주소 이동과 입력을 막는다.
  const sheetReady=active&&!!current&&current===rendered
  const activeError=selected && summary(selected)?.error_code
  const savedTable=selected&&summary(selected)
  const attaching=useRef(false)
  const needsSave=!!selected&&(dirty||!savedTable)
  const added=!needsSave&&!!savedTable&&chat.thread.targets.some(t=>
    t.kind==='table'&&t.table_id===savedTable.id&&t.version===doc.version)
  const attachLabel=added?'첨부됨':needsSave?'저장 & AI에 첨부':'AI에 첨부'
  async function attachTable(){
    if(!selected||attaching.current||!active)return
    const key=tableKey(selected),prevVersion=doc.version,thread=chat.thread,scope=thread.scope
    const live=()=>shell.current?.isConnected&&handlers.current.active
    attaching.current=true
    try{
      const done=await chat.act(async()=>{
        if(!live()||thread.scope!==scope)throw Error('현재 대화와 시트를 확인해 주세요.')
        if(thread.review)throw Error('이전 첨부 목록을 먼저 확인해 주세요.')
        const saved=await handlers.current.onSave()
        if(!live()||thread.scope!==scope||!saved||saved.id!==doc.id||saved.version<prevVersion||
          chat.dirty(doc.id))throw Error('변경 사항을 저장한 후 다시 첨부해 주세요.')
        const {table,revoked}=savedSelection(doc,saved,ids.current.get(key)??key,thread.targets)
        if(!table){
          const message='AI 표를 추출하지 못했습니다. 범위와 셀 값을 확인해 주세요.'
          if(revoked)thread.invalidate(message)
          throw Error(message)
        }
        await thread.attachSavedTable({kind:'table',table_id:table.id,version:saved.version},revoked)
      })
      if(live()){
        if(done)chat.reveal()
        else if(thread.error)toast.error(thread.error)
      }
    }finally{attaching.current=false}
  }
  const list = selected ? [selected,...meta.tables.filter(t=>t!==selected)] : meta.tables
  return <div className="sh-shell" ref={shell}>
    <FormatBar engine={current} finish={submitValue}/>
    <div className="sh-bar">
      <div className="sh-pill">
        <input aria-label="셀 주소" data-testid="sheet-address" disabled={!sheetReady} value={addr} onChange={ev=>setAddr(ev.target.value)} onBlur={()=>setAddr(p.address)}
          onKeyDown={ev=>{
            if (ev.nativeEvent.isComposing) return
            if (ev.key==='Enter'&&sheetReady) {
              try {current!.select(p.sheet,addr);ev.currentTarget.blur()} catch(e){report(e)}
            } else if (ev.key==='Escape') ev.currentTarget.blur()
          }}/>
        <input aria-label="셀 값 또는 수식" data-testid="sheet-value" disabled={!sheetReady} value={value}
          onChange={ev=>{
            setValue(ev.target.value)
            formula.current={p:formula.current?.p ?? p,text:ev.target.value}
          }} onBlur={()=>{try{submitValue()}catch(e){report(e)}}} onKeyDown={ev=>{
            if (ev.nativeEvent.isComposing) return
            if (ev.key==='Enter') ev.currentTarget.blur()
            if (ev.key==='Escape') {formula.current=null;setValue(p.value);ev.currentTarget.blur()}
          }}/>
      </div>
      {failure ? <>
        <button onClick={()=>{setFailure(false);issues.current.splice(0).forEach(upload)}}>이미지 다시 올리기</button>
        <button onClick={()=>{setFailure(false);issues.current=[]}}>삽입 취소</button>
      </> : resize ? <>
        <button className="sh-pill-ai" onClick={()=>void register()}>선택 범위 적용</button>
        <button onClick={()=>setResize(undefined)}>취소</button>
      </> : <>
        {!selected && <button className="sh-pill-ai" onClick={()=>void register()} data-testid="sheet-table-add">✦ AI 표로 지정</button>}
        {!!list.length && <Popover.Root open={menu} onOpenChange={setMenu} modal>
          <Popover.Trigger className={selected?'sh-pill-ai':''} aria-label="AI 표 목록" data-testid="sheet-tables">
            {selected?<span>✦ AI 표 · {selected.name} ({selected.range_a1}){activeError?' · 재검토':''}</span>:<Table2 size={16}/>}<ChevronDown size={16}/>
          </Popover.Trigger>
          <Popover.Portal><Popover.Content className="sh-tables" align="start" sideOffset={5}>
            {list.map(t=>{
              const saved=summary(t)
              return <section key={tableKey(t)}>
                <b>{t.name} · {current?.title(t.sheet_id)} {t.range_a1}</b>
                {(t.spec.needs_review || saved?.error_code) ? <p>재검토 필요 · {saved?.good_version?'마지막 정상 버전 '+saved.good_version:'정상 결과 없음'}</p>:null}
                <div>
                  <button disabled={!current?.title(t.sheet_id)} onClick={()=>{setMenu(false);setDraft(t)}}>구조 수정</button>
                  <button onClick={()=>{setMenu(false);setResize(t)}}>범위 다시 지정</button>
                  {saved?.good_version && <button onClick={()=>{setMenu(false);setResult(saved)}}>출처</button>}
                  <button onClick={()=>{setMenu(false);replace({...model.current,tables:model.current.tables.filter(other=>other!==t)})}}>제거</button>
                </div>
              </section>
            })}
          </Popover.Content></Popover.Portal>
        </Popover.Root>}
        {current && <SheetSize engine={current} finish={submitValue}/>}
        <button className="sh-image-button" aria-label="이미지 삽입" title="이미지 삽입" onClick={()=>input.current?.click()}><ImagePlus size={16}/></button>
        <input type="file" ref={input} hidden accept="image/png,image/jpeg" data-testid="sheet-image-input"
          onChange={ev=>{const file=ev.target.files?.[0];ev.target.value='';if(file)insert(file)}}/>
        <button className="sh-future" data-testid="sheet-attach"
          title={attachLabel} aria-label={attachLabel}
          disabled={!active||!chat.thread.editable||!selected||added}
          onClick={()=>void attachTable()}>
          {needsSave&&<span className="sh-save-prefix">저장 &amp;</span>}{added?'첨부됨':'AI에 첨부'} <ArrowRight size={16}/></button>
      </>}
    </div>
    <div className="sh-stage">
      <div className="univer-host" ref={host}/>
      {active && current && meta.images.map((pic,i)=>pic.sheet_id===p.sheet &&
        <ImageAnchor p={pic} key={pic.attachment_id+i} doc={doc.id} engine={current}
          remove={()=>replace({...model.current,images:model.current.images.filter(image=>image!==pic)})}/>)}
    </div>
    {loss && <Modal title="워크북 가져오기" close={()=>loss.resolve(false)}>
      <div className="dialog-body">다음 장식은 유지되지 않습니다. 계속하시겠습니까?<p>{loss.list.join(', ')}</p></div>
      <footer className="dialog-foot"><button className="btn btn-outline" onClick={()=>loss.resolve(false)}>취소</button>
        <button className="btn btn-primary" onClick={()=>loss.resolve(true)}>가져오기</button></footer>
    </Modal>}
    {draft && grid && <TableDialog draft={draft} grid={grid} tables={meta.tables} apply={apply} close={()=>setDraft(undefined)}/>}
    {result && <Sources table={result} doc={doc} dirty={dirty} close={()=>setResult(undefined)} jump={source=>{try{jump(result,source)}catch(e){report(e)}}}/>}
  </div>
})
