import {useMemo, useState, type ReactNode} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {useQuery} from '@tanstack/react-query'
import {X, Plus, Trash2, ArrowUpRight} from 'lucide-react'
import {api, type Definition, type DocumentDto, type Table} from '../api'
import {column, defaultPairs, parseRange, preview, rawSpec, reference, sourceAddress, tableKey, validateRange} from './tables.ts'
import type {Field, Grid, Layout, Pair, Preview, Rect, Spec, StructuredLayout} from './tables.ts'
import './table-dialog.css'

function Window({title, subtitle, children, close}: {title:string; subtitle:string; children:ReactNode; close:()=>void}) {
  return <Dialog.Root open onOpenChange={open => {if (!open) close()}}>
    <Dialog.Portal>
      <Dialog.Overlay className="sh-shade"/>
      <Dialog.Content className="sh-dialog" onPointerDownOutside={e=>e.preventDefault()}>
        <header><Dialog.Title>{title}</Dialog.Title><Dialog.Close aria-label="닫기"><X size={16}/></Dialog.Close></header>
        <Dialog.Description>{subtitle}</Dialog.Description>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

function PairSelector({columns, offset, spec, set}: {columns:number; offset:number; spec:Spec; set:(s:Spec)=>void}) {
  const pairs = spec.pairs ?? []
  const options = Array.from({length: columns}, (_, j) => <option key={j} value={j}>{column(j+offset)}</option>)
  const setPairs = (pairs:Pair[]) => set({...spec,pairs})
  return <>
    <div className="sh-line">
      <label>그룹 열<select aria-label="그룹 열" value={spec.group_col ?? ''} onChange={e=>{
        const group_col = e.target.value === '' ? null : +e.target.value
        set({...spec,group_col,pairs:defaultPairs(columns,group_col)})
      }}><option value="">없음</option>{options}</select></label>
      {spec.group_col != null && <label><input type="checkbox" checked={!!spec.fill_down} onChange={e=>set({...spec,fill_down:e.target.checked})}/>빈 그룹에 위 값 채우기</label>}
      {pairs.length * 2 + (spec.group_col != null ? 1 : 0) + 2 <= columns && <button type="button" onClick={()=>{
        const used = new Set([...pairs.flatMap(p=>[p.key_col,p.value_col]),spec.group_col])
        const [key_col,value_col] = Array.from({length:columns},(_,i)=>i).filter(i=>!used.has(i))
        setPairs([...pairs,{key_col,value_col}])
      }}><Plus size={16}/>쌍 추가</button>}
    </div>
    <div className="sh-list">{pairs.map((pair, i)=><div className="sh-line" key={i}>
      {(['key_col','value_col'] as const).map(k=><label key={k}>{k==='key_col'?'항목':'값'}
        <select value={pair[k]} onChange={e=>setPairs(pairs.map((p,j)=>i===j?{...p,[k]:+e.target.value}:p))}>{options}</select>
      </label>)}
      <button type="button" aria-label="쌍 제거" disabled={pairs.length===1} onClick={()=>setPairs(pairs.filter((_,j)=>i!==j))}><Trash2 size={16}/></button>
    </div>)}</div>
  </>
}

const names: Record<StructuredLayout,string> = {column_header:'위쪽 제목',row_header:'왼쪽 제목',key_value:'항목과 값'}
type EditProps = {
  draft:Definition; grid:Grid; tables:Definition[]; close:()=>void
  apply:(t:Definition)=>void
}
export function TableDialog({draft,grid,tables,close,apply}:EditProps) {
  const [name,setName] = useState(draft.name)
  const [range,setRange] = useState(draft.range_a1)
  const [layout,setLayout] = useState<Layout>(draft.layout_type)
  const [spec,setSpec] = useState<Spec>(draft.spec)
  const editing = tables.some(t=>tableKey(t)===tableKey(draft))
  const view = useMemo<Partial<Preview> & {box?:Rect; raw?:Spec; error?:string}>(()=>{
    try {
      const box = validateRange(grid,{...draft,range_a1:range},tables)
      if (layout==='raw_grid') return {box,raw:rawSpec(spec.note)}
      return {...preview(grid,box,layout,spec),box}
    } catch (e) {
      return {error:(e as Error).message}
    }
  },[grid,draft,tables,range,layout,spec])
  const {box,fields,records} = view
  const columns = box ? box.endColumn-box.startColumn+1 : 0
  function editField(index:number, patch:Partial<Field>) {
    setSpec({...spec,fields:fields?.map((f,i)=>i===index?{...f,...patch}:f)})
  }
  return <Window title={editing?'AI 표 수정':'AI 표로 지정'} close={close}
    subtitle={layout==='raw_grid'?'선택한 범위의 셀 값과 병합 위치를 그대로 사용합니다.':'범위와 해석 결과를 확인하세요.'}>
    <form onSubmit={e=>{
      e.preventDefault()
      if (!name.trim() || !box) return
      const {needs_review,...rest} = spec
      apply({...draft,name:name.trim(),range_a1:reference(box),layout_type:layout,spec:view.raw ?? {...rest,fields}})
    }}>
      <div className="sh-scroll">
        <div className="sh-line">
          <label className="sh-name">표 이름<input data-testid="table-name" aria-label="표 이름" maxLength={120} required value={name} onChange={e=>setName(e.target.value)}/></label>
          <label>범위<input data-testid="table-range" aria-label="표 범위" size={13} value={range} onChange={e=>setRange(e.target.value.toUpperCase())}/></label>
        </div>
        {view.error && <p role="alert">{view.error}</p>}
        {layout==='raw_grid' ? <div className="sh-line">
          <label className="sh-name">메모 (선택)<input data-testid="table-note" aria-label="표 메모" maxLength={500}
            placeholder="이 범위를 해석할 때 참고할 내용" value={spec.note ?? ''} onChange={e=>setSpec({note:e.target.value})}/></label>
        </div> : <>
        <div className="sh-line">
          <label>구조<select value={layout} aria-label="표 구조" onChange={e=>{
            const next = e.target.value as StructuredLayout
            const group_col = columns % 2 ? 0 : null
            setLayout(next)
            setSpec(next==='key_value'?{group_col,pairs:defaultPairs(columns,group_col)}:{header_depth:1})
          }}>{Object.entries(names).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
          {layout!=='key_value' && <label>제목 {layout==='column_header'?'행':'열'} 수
            <select value={spec.header_depth ?? 1} onChange={e=>setSpec({...spec,header_depth:+e.target.value})}>{[1,2,3].map(n=><option key={n}>{n}</option>)}</select></label>}
          <button type="button" className="sh-convert-raw" data-testid="table-convert-raw"
            onClick={()=>{setLayout('raw_grid');setSpec({note:spec.note})}}>자유 영역으로 전환</button>
        </div>
        {layout==='key_value' && <PairSelector columns={columns || parseRange(draft.range_a1).endColumn-parseRange(draft.range_a1).startColumn+1}
          offset={box?.startColumn ?? parseRange(draft.range_a1).startColumn} spec={spec} set={setSpec}/>}
        {records && <><h4>미리보기 · 처음 3건</h4>
          <div className="sh-list">{records.map((record,i)=><div className="sh-record" key={i}>
            <strong>{record.group || i+1}</strong>
            {record.values.map((v,j)=><span key={j} title={v.addr}>{v.label} <b>{String(v.raw ?? '—')}</b></span>)}
          </div>)}{!records.length && '비어 있는 표'}</div></>}
        {fields && <details><summary>단위 및 배율</summary>
          <div className="sh-list">{fields.map((f,i)=><div key={i} className="sh-line">
            <span className="sh-name">{f.label}</span>
            <label>단위<input size={9} maxLength={128} placeholder="자동" value={f.unit ?? ''} onChange={e=>editField(i,{unit:e.target.value || undefined})}/></label>
            <label>배율<input type="number" step="any" min={Number.MIN_VALUE} placeholder="자동" value={f.scale ?? ''} onChange={e=>editField(i,{scale:e.target.value ? +e.target.value:undefined})}/></label>
          </div>)}</div>
        </details>}
        </>}
      </div>
      <footer><button type="button" onClick={close}>취소</button><button data-testid="table-apply" className="sh-primary" type="submit" disabled={!box || !name.trim()}>적용</button></footer>
    </form>
  </Window>
}

type StructuredResult = {
  schema:1
  records:{record_index:number; group?:string; cells:{key:string; label:string; value:unknown; unit:string|null; scale:number; source_cell:string}[]}[]
}
type RawResult = {
  schema:2; sheet_name:string; cols:string[]; rows:{r:number; v:(number|boolean|string|null)[]; fmt?:Record<string,string>}[]
}
type Result = {table:Table; stale:boolean; result:null|{
  document_id:string; table_id:string; sheet_id:string; version:number; sheet_name:string
} & (StructuredResult|RawResult)}

const pageSize = 10, columnPageSize = 12
function RawSources({result,page,valid,jump}:{result:RawResult;page:number;valid:boolean;jump:(address:string)=>void}) {
  const [start,setStart] = useState(0)
  const cols = result.cols.slice(start,start+columnPageSize)
  return <>
    {result.cols.length>columnPageSize && <div className="sh-line">
      <button disabled={!start} onClick={()=>setStart(start-columnPageSize)}>이전 열</button>
      <span>{cols[0]} – {cols.at(-1)}</span>
      <button disabled={start+columnPageSize>=result.cols.length} onClick={()=>setStart(start+columnPageSize)}>다음 열</button>
    </div>}
    <div className="sh-raw-scroll">
      <table className="sh-raw-values" aria-label="자유 영역의 셀 값과 출처">
        <thead><tr><th scope="col">행</th>{cols.map(c=><th key={c} scope="col">{c}</th>)}</tr></thead>
        <tbody>{result.rows.slice(page*pageSize,(page+1)*pageSize).map(row=><tr key={row.r}>
          <th scope="row">{row.r}</th>
          {cols.map((col,i)=>{
            const value = row.v[start+i]
            if (value==null) return <td key={col}/>
            const cell = col + row.r, source = sourceAddress(result.sheet_name,cell)
            return <td key={col}>
              <span title={row.fmt?.[start+i]}>{String(value)}</span>
              <button type="button" data-testid={'table-source-'+cell} title={source} disabled={!valid} onClick={()=>jump(source)}>
                {cell}<ArrowUpRight size={14}/>
              </button>
            </td>
          })}
        </tr>)}</tbody>
      </table>
    </div>
  </>
}

export function Sources({doc,table,dirty,jump,close}:{doc:DocumentDto;table:Table;dirty:boolean;jump:(address:string)=>void;close:()=>void}) {
  const {data,error} = useQuery({queryKey:['table',doc.project_id,doc.id,table.id,doc.version],
    queryFn:({signal})=>api.get<Result>('/tables/'+table.id,signal), retry:false, staleTime:0})
  const result = data?.result
  const [page,setPage] = useState(0)
  const valid = !dirty && !data?.stale && result && result.document_id===doc.id && result.table_id===table.id &&
    result.sheet_id===table.sheet_id && result.version===doc.version && data?.table.good_version===doc.version &&
    data.table.attempted_version===doc.version && !data.table.error_code && !data.table.spec.needs_review
  const total = (result?.schema===2 ? result.rows.length : result?.records.length) ?? 0
  return <Window title={table.name} subtitle={result ? (valid?'값의 출처를 누르면 원본 셀로 이동합니다.':'마지막 정상 버전 '+result.version+' · 저장 후 다시 확인하세요.'):'표 추출 결과'} close={close}>
    <div className="sh-scroll">{error ? '결과를 불러오지 못했습니다.' : !data ? '불러오는 중…' : !result || !total ? '표에 표시할 값이 없습니다.' :
      result.schema===2 ? <RawSources result={result} page={page} valid={!!valid} jump={jump}/> :
      result.records.slice(page*pageSize,(page+1)*pageSize).map(r=><article key={r.record_index}>
        <h4>{r.group || r.record_index+1}</h4>
        {r.cells.map(cell=><div className="sh-line" key={cell.key}>
          <span className="sh-name">{cell.label}</span><b>{String(cell.value ?? '—')}</b>
          {cell.scale!==1 && ' × '+cell.scale} {cell.unit}
          <button type="button" disabled={!valid} onClick={()=>jump(cell.source_cell)}>{cell.source_cell}<ArrowUpRight size={16}/></button>
        </div>)}
      </article>)}</div>
    <footer><button disabled={!page} onClick={()=>setPage(page-1)}>이전</button>{total>pageSize && <span>{page+1} / {Math.ceil(total/pageSize)}</span>}<button disabled={(page+1)*pageSize>=total} onClick={()=>setPage(page+1)}>다음</button></footer>
  </Window>
}
