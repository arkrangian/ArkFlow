import {useLayoutEffect,useRef,useState} from 'react'
import * as Popover from '@radix-ui/react-popover'
import {
  AlignLeft,AlignCenter,AlignRight,AlignVerticalJustifyStart,AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,Bold,Italic,Baseline,PaintBucket,Grid2X2,TableCellsMerge,TableCellsSplit,
  Undo2,Redo2,Ellipsis,DecimalsArrowLeft,DecimalsArrowRight,Check,type LucideIcon,
} from 'lucide-react'
import {Icon,report} from '../ui'
import type {Engine} from './engine'
import './format.css'

const sizes=[8,9,10,11,12,14,16,18,20,24,28,36,48,72]
const patterns=new Map([
  ['General','일반'],['@','텍스트'],['#,##0.00','숫자'],['yyyy-mm-dd','날짜'],
  ['yyyy-mm-dd hh:mm:ss','날짜·시간'],['0.0%','백분율']
])
const palette=[
  '#0f172a','#475569','#94a3b8','#cbd5e1','#e2e8f0','#f1f5f9','#ffffff',
  '#b91c1c','#c2410c','#ca8a04','#047857','#0369a1','#4338ca','#7e22ce',
  '#ef4444','#fb923c','#facc15','#34d399','#38bdf8','#6366f1','#a855f7',
  '#fecaca','#fed7aa','#fef08a','#a7f3d0','#bae6fd','#c7d2fe','#e9d5ff',
  '#fff1f2','#fff7ed','#fefce8','#ecfdf5','#f0f9ff','#eef2ff','#faf5ff'
]
type Apply=(name:string,value?:string)=>void
function Color({fill=false,apply}:{fill?:boolean,apply:Apply}){
  const [last,remember]=useState(fill?'#fef08a':'#0f172a')
  const glyph=fill?<PaintBucket/>:<Baseline/>
  const label=fill?'채우기':'글자색',action=fill?'fill':'fontColor'
  const [open,toggle]=useState(false)
  function choose(color:string){
    toggle(false)
    if(color)remember(color)
    apply(action,color)
  }
  return <Popover.Root open={open} onOpenChange={toggle}>
    <Popover.Trigger asChild><Icon label={label} className="icon-btn format-color" data-testid={'format-'+action}>
      {glyph}<i style={{backgroundColor:last}}/>
    </Icon></Popover.Trigger>
    <Popover.Portal><Popover.Content className="af color-menu" sideOffset={5} aria-label={label} collisionPadding={6}>
      <button className="menu-row" onClick={()=>choose('')}>{label} 초기화</button>
      <div className="palette">{palette.map(c=><button key={c} aria-label={c} style={{background:c}} onClick={()=>choose(c)}>{last===c&&<Check size={13}/>}</button>)}</div>
      <label className="menu-row">다른 색<input type="color" aria-label={label+' 선택'} value={last} onChange={e=>remember(e.target.value)}/>
        <button className="btn btn-soft btn-sm" onClick={()=>choose(last)}>적용</button>
      </label>
    </Popover.Content></Popover.Portal>
  </Popover.Root>
}

export default function FormatBar({engine,finish}:{engine:Engine|null,finish:()=>void}){
  const bar=useRef<HTMLDivElement>(null)
  const [width,size]=useState(0),[open,toggle]=useState(false)
  const pending=useRef(false)
  useLayoutEffect(()=>{
    const watch=new ResizeObserver(([entry])=>size(entry.contentRect.width))
    watch.observe(bar.current!)
    return ()=>watch.disconnect()
  },[])
  const style=engine?.formatState()
  const pattern=style?.pattern||'General'
  const apply:Apply=async(action,value)=>{
    if(!engine||pending.current)return
    pending.current=true
    try{
      finish()
      await engine.format(action,value)
      toggle(false)
    }catch(e){report(e)}
    finally{pending.current=false}
  }
  function button(action:string,label:string,Symbol:LucideIcon,value?:string,pressed?:boolean){
    return <Icon label={label} data-testid={'format-'+action+(value?'-'+value:'')}
      disabled={!engine} aria-pressed={pressed} onMouseDown={e=>e.preventDefault()} onClick={()=>apply(action,value)}>
      <Symbol/>{(action==='merge'||action==='unmerge')&&width>=775&&<span>{action==='merge'?'병합':'해제'}</span>}
    </Icon>
  }
  const groups=[
    [0,<>{button('undo','실행 취소',Undo2)}{button('redo','다시 실행',Redo2)}</>],
    [406,<select value={style?.size??''} aria-label="글자 크기" data-testid="format-size" onChange={e=>apply('size',e.target.value)}>
      <option value="" disabled>—</option>
      {[...new Set([...sizes,...(style?.size?[style.size]:[])])].sort((a,b)=>a-b).map(n=><option key={n}>{n}</option>)}
    </select>],
    [335,<>{button('bold','굵게',Bold,undefined,style?.bold)}{button('italic','기울임',Italic,undefined,style?.italic)}</>],
    [510,<><Color apply={apply}/><Color fill apply={apply}/>{button('borders','전체 테두리',Grid2X2)}</>],
    [0,<>{button('horizontal','왼쪽 정렬',AlignLeft,'left',style?.align==='left')}{button('horizontal','가운데 정렬',AlignCenter,'center',style?.align==='center')}{button('horizontal','오른쪽 정렬',AlignRight,'right',style?.align==='right')}</>],
    [610,<>{button('vertical','세로 위쪽 정렬',AlignVerticalJustifyStart,'top',style?.vertical==='top')}{button('vertical','세로 가운데 정렬',AlignVerticalJustifyCenter,'middle',style?.vertical==='middle')}{button('vertical','세로 아래쪽 정렬',AlignVerticalJustifyEnd,'bottom',style?.vertical==='bottom')}</>],
    [0,<>{button('merge','셀 병합',TableCellsMerge,undefined,style?.merged)}{button('unmerge','병합 해제',TableCellsSplit)}</>],
    [685,<select className="number-pattern" aria-label="표시 형식" data-testid="format-number" value={pattern} onChange={e=>apply('number',e.target.value)}>
      {!patterns.has(pattern)&&<option value={pattern}>{pattern}</option>}
      {Array.from(patterns,([p,label])=><option key={p} value={p}>{label}</option>)}
    </select>],
    [720,<>{button('moreDecimals','소수 자릿수 늘리기',DecimalsArrowRight)}{button('lessDecimals','소수 자릿수 줄이기',DecimalsArrowLeft)}</>]
  ] as const
  const visible=(more:boolean)=>groups.map(([min,controls],i)=>(width<min)===more&&<div className="format-group" key={i}>{controls}</div>)
  return <div className="format-bar" data-roomy={width>=880} role="toolbar" aria-label="시트 서식" ref={bar}>
    {visible(false)}
    {width<groups[groups.length-1][0]&&<Popover.Root open={open} onOpenChange={toggle}>
      <Popover.Trigger asChild><Icon label="서식 더보기" data-testid="format-more"><Ellipsis/></Icon></Popover.Trigger>
      <Popover.Portal><Popover.Content className="af format-more" sideOffset={5} collisionPadding={6} align="end">{visible(true)}</Popover.Content></Popover.Portal>
    </Popover.Root>}
  </div>
}
