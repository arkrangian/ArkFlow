import Assistant,{NewChat} from './Assistant'
import {useLayoutEffect,useState,useRef,useEffect,type ReactNode} from 'react'
import {flushSync} from 'react-dom'
import {PanelGroup,Panel,PanelResizeHandle,type ImperativePanelGroupHandle} from 'react-resizable-panels'
import {PanelLeft,Minus,Square,Copy,X,ChevronDown,Search,Plus,Sparkles,Maximize2,Minimize2} from 'lucide-react'
import {host,listen} from './bridge'
import {Icon,Menu,Item,report} from './ui'
import type {Project} from './schema'
import {layout} from './layoutMath.ts'

type Props={left:ReactNode,children:ReactNode,projects:Project[],project?:Project,create:()=>void,switchProject:(id:string)=>void,search:()=>void,showAI:boolean,setAI:(v:boolean)=>void}
export default function Layout({left,children,projects,project,create,switchProject,search,showAI,setAI}:Props){
  const [width,resize]=useState(innerWidth),[wideMode,expand]=useState(false),[sidebar,toggle]=useState(true)
  const [max,setMax]=useState(false)
  const wide=showAI&&wideMode
  const bench=useRef<HTMLDivElement>(null)
  const [precise,setPrecise]=useState<number[]|null>(null)
  const [manual,setManual]=useState<boolean|null>(null),sizes=useRef({left:238,right:440}),group=useRef<ImperativePanelGroupHandle>(null)
  const dragging=useRef(false)
  const {showLeft,showRight,overlay,available,panes,leftPx,rightPx}=layout(width,showAI,wide,sidebar,manual,sizes.current)
  // 패널이 제거되는 렌더에서 이전 인덱스에 새 제약을 동시에 적용하지 않는다.
  const [bounds,setBounds]=useState({available,width})
  useLayoutEffect(()=>setBounds({available,width}),[available,width])
  const pct=(px:number)=>100*px/bounds.available
  useLayoutEffect(()=>{
    const element=bench.current!
    let measured=element.clientWidth
    if(measured>0)resize(measured)
    const observer=new ResizeObserver(([entry])=>{
      const next=entry.contentRect.width
      if(next<=0||next===measured)return
      measured=next
      // 첫 페인트 전에 컨테이너 기준으로 제약과 넓게 보기의 경계를 일치시킨다.
      flushSync(()=>resize(next))
    })
    observer.observe(element)
    return ()=>observer.disconnect()
  },[])
  useEffect(()=>{
    const off=listen<{state:string}>('window_state_changed',e=>setMax(e.state==='maximized'))
    return off
  },[])
  useLayoutEffect(()=>{
    if(!dragging.current&&group.current?.getLayout().length===panes.length)group.current.setLayout(panes)
  },[bounds,width,showLeft,showRight,wide])
  // 일반 배치에서 분할 비율을 재사용하면 뷰포트 전환 시 한 프레임 동안 폭이 튄다.
  function pane(index:number,pixels?:number){
    if(precise?.length===panes.length)return {flexGrow:precise[index]}
    return pixels===undefined?{flexGrow:1}:{flexBasis:pixels,flexGrow:0,flexShrink:0}
  }
  function drag(on:boolean){
    if(dragging.current===on)return
    dragging.current=on
    if(on){
      setPrecise(group.current?.getLayout()??panes)
    }else{
      const values=group.current?.getLayout()
      if(values?.length===panes.length){
        if(showLeft)sizes.current.left=values[0]*available/100
        if(showRight)sizes.current.right=values.at(-1)!*available/100
      }
      if(wide&&!showLeft)toggle(false)
      expand(false);setManual(null);setPrecise(null)
    }
  }
  const ai=<aside className="ai-pane" data-testid="ai-panel">
    <header className="ai-head"><span className="ai-title"><Sparkles color="var(--accent)"/>AI 어시스턴트</span>
      <div className="flex items-center gap-1">
        <button className="btn btn-ghost btn-sm" data-testid="ai-wide" aria-pressed={wide} onClick={()=>{setManual(null);expand(!wide)}}>{wide?<Minimize2/>:<Maximize2/>}{wide?'기본 폭':'넓게'}</button>
        <NewChat key={project?.id??""}/>
        <Icon label="AI 닫기" data-testid="ai-close" onClick={()=>{setManual(null);expand(false);setAI(false)}}><X/></Icon>
      </div>
    </header>
    <Assistant key={project?.id??""}/>
  </aside>
  return <>
    <header className="titlebar">
      <div className="tb-left">
        <Icon label="탐색기 접기/펼치기" data-testid="sidebar-toggle" aria-expanded={showLeft} onClick={()=>{if(wide)setManual(!showLeft);toggle(!showLeft)}}><PanelLeft/></Icon>
        <div className="brand"><span className="brand-mark">A</span>ArkFlow</div>
        <Menu trigger={<button className="project-btn" data-testid="project-switch"><span className="truncate">{project?.name??'프로젝트 선택'}</span><ChevronDown/></button>}>
          {projects.map(p=><Item key={p.id} onClick={()=>switchProject(p.id)}><span className="truncate">{p.name}</span></Item>)}
          <Item onClick={create}><Plus/>새 프로젝트</Item>
        </Menu>
      </div>
      <div className="tb-center"><button className="cmd-pill" aria-label="빠르게 열기" onClick={search}><Search/><span>파일·폴더·설정 빠르게 열기…</span><span className="kbd">Ctrl K</span></button></div>
      <div className="win-ctrls">
        <Icon label="최소화" className="win-btn" data-testid="win-minimize" onClick={()=>host('window_minimize').catch(report)}><Minus/></Icon>
        <Icon label={max?'복원':'최대화'} className="win-btn" data-testid="win-maximize" onClick={()=>host('window_toggle_maximize').catch(report)}>{max?<Copy/>:<Square/>}</Icon>
        <Icon label="닫기" className="win-btn close" data-testid="win-close" onClick={()=>host('window_close').catch(report)}><X/></Icon>
      </div>
    </header>
    <div ref={bench} className="workbench" onKeyDownCapture={e=>{if((e.target as HTMLElement).matches('[role=separator]')&&e.key.startsWith('Arrow'))drag(true)}} onKeyUpCapture={()=>drag(false)}>
      <PanelGroup ref={group} direction="horizontal" onLayout={values=>{if(dragging.current)setPrecise(values)}}>
        {showLeft&&<Panel key="tree" id="tree" style={pane(0,leftPx)} order={1} defaultSize={panes[0]} minSize={pct(185)} maxSize={pct(340)}>{left}</Panel>}
        {showLeft&&<PanelResizeHandle id="split-left" className="splitter" onDragging={drag}/>}
        <Panel key="center" id="center" style={pane(+showLeft)} order={2} defaultSize={panes[+showLeft]} minSize={Math.min(100,pct(280))}><main className="stage">{children}</main></Panel>
        {showRight&&<PanelResizeHandle id="split-right" className="splitter" onDragging={drag}/>}
        {showRight&&<Panel key="assistant" id="assistant" style={pane(panes.length-1,rightPx)} order={3} defaultSize={panes.at(-1)} minSize={pct(340)} maxSize={pct(.72*bounds.width)}>{ai}</Panel>}
      </PanelGroup>
      {overlay&&<div className="ai-floating">{ai}</div>}
    </div>
  </>
}
