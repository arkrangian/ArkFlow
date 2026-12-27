import {productVersion} from './version'
import {repository,copyRepository,readNotice,type NoticeId} from './about'
import './about.css'
import Tools from './Tools'
import AnalysisSettings,{environmentKey} from './AnalysisSettings'
import Skills,{type SkillHandle} from './Skills'
import {useState,useEffect,useRef} from 'react'
import {useQuery,useQueryClient,useMutation,useIsMutating} from '@tanstack/react-query'
import * as Tabs from '@radix-ui/react-tabs'
import {BookOpen,Wrench,Cpu,HardDrive,Info,X,RefreshCw,ChevronDown,Copy,Monitor,PanelsTopLeft,Server} from 'lucide-react'
import {toast} from 'sonner'
import {api} from './api'
import {host} from './bridge'
import {Modal,Icon,Retry,report,explain} from './ui'
import type {Project,Usage,Cleaned} from './schema'
const gb=1e9
const format=(n:number)=> n>0&&n<1000000?'< 0.001 GB':(n/gb).toLocaleString('ko',{maximumFractionDigits:3})+' GB'
const pages=[['skills','스킬',BookOpen],['tools','로컬 도구',Wrench],['analysis','분석 환경',Cpu],['storage','저장소',HardDrive],['about','정보',Info]] as const
const components=[
  ['web',PanelsTopLeft,'웹 UI'],
  ['server',Server,'로컬 서버'],
  ['analysis',Cpu,'분석 환경'],
  ['desktop',Monitor,'데스크톱 호스트 및 런타임'],
] as const

function NoticeRow({id,title,icon:Symbol,action}:{id:NoticeId,title:string,icon?:typeof Cpu,action?:string}){
  const [open,setOpen]=useState(false)
  const toggle='about-'+id
  const query=useQuery({queryKey:['notice',productVersion,id],enabled:open,retry:false,staleTime:Infinity,
    networkMode:'always',queryFn:({signal})=>readNotice(id,signal)})
  return <div className="about-row">
    <button type="button" className="about-toggle" aria-expanded={open} aria-controls={toggle+'-body'}
      data-testid={toggle} onClick={()=>setOpen(!open)}>
      {Symbol&&<Symbol aria-hidden="true"/>}
      <span className="about-label">{title}</span>
      {action&&<span className="about-action">{action} {open?'닫기':'보기'}</span>}
      <ChevronDown className="about-arrow" aria-hidden="true"/>
    </button>
    <div id={toggle+'-body'} hidden={!open}>
      {open&&(query.isError?<Retry error={query.error} retry={query.refetch}/>:query.isPending?
        <span role="status" className="muted">원문을 불러오는 중…</span>:
        <pre tabIndex={0} aria-label={title+' 원문'} data-testid={toggle+'-text'}>{query.data}</pre>)}
    </div>
  </div>
}

function About(){
  const [manual,setManual]=useState(false)
  const input=useRef<HTMLInputElement>(null)
  async function copy(){
    if(await copyRepository()){
      setManual(false)
      toast.success('저장소 주소를 복사했습니다.')
    }else{
      setManual(true)
      input.current?.select()
    }
  }
  return <section className="about-pane" aria-labelledby="about-title">
    <header>
      <span className="brand-mark" aria-hidden="true">A</span>
      <div>
        <div className="flex items-center gap-2">
          <h2 id="about-title">ArkFlow</h2>
          <span className="about-version" data-testid="about-version">v{productVersion}</span>
        </div>
        <p className="muted">Personal AI Data Workspace</p>
      </div>
    </header>
    <div className="about-source">
      <span className="about-label">GitHub</span>
      <span className="about-url" data-testid="about-repository">{repository}</span>
      <button type="button" className="btn btn-outline btn-sm" data-testid="about-copy" onClick={copy}>
        <Copy aria-hidden="true"/>주소 복사
      </button>
    </div>
    {manual&&<label className="about-manual">선택한 주소를 Ctrl+C로 복사하세요.
      <input ref={input} className="input" data-testid="about-manual" readOnly value={repository}
        autoFocus onFocus={e=>e.currentTarget.select()}/>
    </label>}
    <NoticeRow id="license" title="Apache License 2.0" action="라이선스 전문"/>
    <NoticeRow id="notice" title="Copyright 2026 arkrangian" action="NOTICE"/>
    <h3>오픈소스 소프트웨어 고지</h3>
    {components.map(([id,icon,title])=>
      <NoticeRow key={id} id={id} icon={icon} title={title}/>)}
    <footer className="about-terms muted">
      <p>본 소프트웨어는 Apache License 2.0에 따라 보증 없이 "있는 그대로(AS IS)" 제공됩니다.</p>
      <p>외부 AI로 전달하는 자료의 기밀성 검토, AI가 생성한 답변·코드 및 실행 결과의 검증과 승인, 사용자의 부주의 또는 외부 AI 오류로 인한 손해에 대한 책임은 사용자에게 있습니다.</p>
      <p>Microsoft Visual C++ Runtime에는 별도의 재배포 약관이 적용됩니다.</p>
    </footer>
  </section>
}
export default function Settings({project,projects,close,skillChanged}:{project:string,projects:Project[],close:()=>void,skillChanged:(id:string)=>void}){
  const skill=useRef<SkillHandle>(null)
  const [skillDirty,setDirty]=useState(false),[skillBusy,writing]=useState(false)
  const [tab,set]=useState('storage'),[input,edit]=useState<string>(),[confirm,prompt]=useState<string>(),[clean,plan]=useState<string>()
  const client=useQueryClient()
  const maintaining=useIsMutating({mutationKey:environmentKey})>0
  const key=['storage']
  const query=useQuery({queryKey:key,queryFn:({signal})=>api.get<Usage>('/storage',signal)})
  const location=useQuery({queryKey:['location'],queryFn:()=>host<{data_root:string}>('storage_location')})
  const u=query.data
  const dirty=skillDirty||input!==undefined&&Number(input)*gb!==u?.limit_bytes
  const write=useMutation({retry:false,mutationFn:async(id?:string)=>{
    await client.cancelQueries({queryKey:key})
    if(id)return (await api.write<Cleaned>('/storage/cleanup','POST',{project_id:id,kind:'staging'})).usage
    return api.write<Usage>('/storage','PUT',{limit_bytes:Math.round(Number(input??u!.limit_bytes/gb)*gb),expected_version:u!.version})
  },onSuccess:(next,id)=>{
    client.setQueryData(key,next)
    if(!id)edit(undefined)
    plan(undefined)
    toast.success(id?'임시 파일을 정리했습니다.':'저장 공간 한도를 적용했습니다.')
  }})
  const commit=()=>{if(!write.isPending&&!clean)write.mutate(undefined)}
  const state=useRef(commit);state.current=commit
  useEffect(()=>{
    function save(e:KeyboardEvent){
      if(e.ctrlKey&&!e.isComposing&&e.key.toLowerCase()==='s'){
        e.preventDefault()
        e.stopImmediatePropagation()
        if(tab==='storage'&&dirty)state.current()
        if(tab==='skills'&&skillDirty)void skill.current?.save()
      }
    }
    window.addEventListener('keydown',save,true)
    return ()=>window.removeEventListener('keydown',save,true)
  },[dirty,tab])
  function go(dest:string){
    prompt(undefined);plan(undefined)
    if(dest==='close')close()
    else if(dest==='location')host('change_location').catch(report)
    else set(dest)
  }
  function navigate(dest:string){
    if(write.isPending||skillBusy||maintaining)return
    if(confirm||clean){prompt(undefined);plan(undefined);return}
    if(dirty)prompt(dest)
    else go(dest)
  }
  const label=(id:string)=>projects.find(p=>p.id===id)?.name??'보관된 프로젝트'
  return <Modal title="Settings" custom settings close={()=>navigate('close')}>
    <Tabs.Root className="settings-layout" orientation="vertical" value={tab} onValueChange={navigate} activationMode="manual" data-settings-dirty={dirty} data-action-busy={write.isPending||skillBusy||maintaining}>
      <Tabs.List className="settings-nav" aria-label="설정 분류">
        <div className="settings-nav-head">Settings</div>
        {pages.map(([id,name,Symbol])=><Tabs.Trigger key={id} value={id} data-testid={'settings-'+id} className="tree-item"><Symbol/>{name}</Tabs.Trigger>)}
      </Tabs.List>
      <Tabs.Content value="storage" className="settings-body">
        <div className="flex items-center gap-2"><h2>저장소</h2><Icon style={{marginBottom:16}} label="새로고침" data-testid="storage-refresh" disabled={query.isFetching||write.isPending} onClick={()=>query.refetch()}><RefreshCw/></Icon></div>
        {query.error&&<Retry error={query.error} retry={query.refetch}/>}
        {u&&<div data-testid="usage">
          <div className="storage-card">
            <div className="flex justify-between"><strong>전체 사용량</strong><span className="mono">{format(u.used_bytes)} / {format(u.limit_bytes)}</span></div>
            <div className="bar-track"><div className="bar-fill" style={{width:Math.min(100,100*(u.used_bytes+u.reserved_bytes)/u.limit_bytes)+'%',background:u.warning?'var(--amber)':'var(--accent)'}}/></div>
            <div className="muted">예약 {format(u.reserved_bytes)} · 디스크 여유 {format(u.free_bytes)}</div>
            {!!u.warning&&<div className="notice">저장소 사용량이 한도의 {u.warning}% 이상입니다.</div>}
          </div>
          <div className="field"><label htmlFor="limit">사용 한도 (GB)</label>
            <div className="flex items-center gap-2"><input id="limit" className="input" type="number" min="0.001" step="any" value={input??u.limit_bytes/gb} onChange={e=>edit(e.target.value)}/>
              <button className="btn btn-primary" data-testid="storage-apply" disabled={write.isPending} onClick={commit}>적용</button></div>
          </div>
          {write.error&&<div className="notice">{explain(write.error)}</div>}
          <h3>프로젝트별 사용량</h3>
          {u.projects.map(row=><div key={row.id} className="flex items-center gap-2" style={{minHeight:32}}>
            <span className="flex-1 truncate">{label(row.id)}</span><span className="mono">{format(row.bytes)}</span>
            <button className="btn btn-outline btn-sm" disabled={write.isPending} data-testid={row.id===project?'storage-clean':undefined} onClick={()=>plan(row.id)}>정리</button>
          </div>)}
          <div className="muted">공유 공간 {format(u.shared_bytes)}</div>
          <h3>데이터 저장 위치</h3>
          <div className="flex items-center gap-2"><span className="muted flex-1">{location.data?.data_root??'위치 확인 중…'}</span><button className="btn btn-outline" onClick={()=>navigate('location')}>위치 변경…</button></div>
        </div>}
      </Tabs.Content>
      <Tabs.Content className="settings-body" value="about"><About/></Tabs.Content>
      <Tabs.Content value="skills" className="settings-body">
        <Skills ref={skill} changed={skillChanged} status={(dirty,busy)=>{setDirty(dirty);writing(busy)}}/>
      </Tabs.Content>
      <Tabs.Content className="settings-body" value="analysis"><AnalysisSettings/></Tabs.Content>
      <Tabs.Content className="settings-body" value="tools"><Tools project={project}/></Tabs.Content>
    </Tabs.Root>
    <Icon className="icon-btn settings-close" label="설정 닫기" onClick={()=>navigate('close')}><X/></Icon>
    {(confirm||clean)&&<div className="dialog-foot" role="alert" style={{alignItems:'center',flexWrap:'wrap'}}>
      <span className="flex-1">{confirm?skillDirty?'변경한 스킬을 저장할까요?':'변경한 한도를 저장할까요?':label(clean!)+'의 미사용 임시 파일만 정리할까요?'}</span>
      <button className="btn btn-outline" onClick={()=>{prompt(undefined);plan(undefined)}}>취소</button>
      {confirm&&<button className="btn btn-outline" onClick={()=>{edit(undefined);setDirty(false);go(confirm)}}>버리기</button>}
      <button className="btn btn-primary" data-testid="storage-confirm" disabled={write.isPending||skillBusy} onClick={()=>{
        if(confirm&&skillDirty)void skill.current?.save().then(ok=>{if(ok)go(confirm);else prompt(undefined)})
        else write.mutate(clean,{onSuccess:()=>{if(confirm)go(confirm)}})
      }}>{confirm?'저장':'정리'}</button>
    </div>}
  </Modal>
}
