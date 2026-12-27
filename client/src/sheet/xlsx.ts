import {cellLimit, dimensionError, MAX_CELLS} from './bounds.ts'
import ExcelJS from 'exceljs'
import type {ICellData, IStyleData, IWorksheetData} from '@univerjs/presets'
import {parseRange, reference, type Picture} from './tables.ts'
import type {Book} from './engine'
import {inspectPackage} from './zip.ts'

const mime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const borders: (ExcelJS.BorderStyle | undefined)[]=[undefined,'thin','hair','dotted','dashed','dashDot','dashDotDot','double','medium','mediumDashed','mediumDashDot','mediumDashDotDot','slantDashDot','thick']
const sides=[['t','top'],['b','bottom'],['l','left'],['r','right']] as const
const horizontal=[undefined,'left','center','right','justify',undefined,'distributed'] as const
const vertical=[undefined,'top','middle','bottom'] as const
const color=(v?:string)=>v?{rgb:'#'+v.slice(-6)}:undefined
const argb=(v?:string|null|void)=>v&&/^#[0-9a-f]{6}$/i.test(v)?{argb:'FF'+v.slice(1)}:undefined
function styleOf(cell:ExcelJS.Cell) {
  const f=cell.font, style:IStyleData={}
  if (f) {
    if (f.name) style.ff=f.name
    if (f.size) style.fs=f.size
    if (f.bold) style.bl=1
    if (f.italic) style.it=1
    if (f.underline) style.ul={s:1}
    if (f.strike) style.st={s:1}
    if (f.color?.argb) style.cl=color(f.color.argb)
  }
  if (cell.alignment) {
    const h=horizontal.findIndex(v=>v===cell.alignment.horizontal)
    const v=vertical.findIndex(v=>v===cell.alignment.vertical)
    if (h>0) style.ht=h
    if (v>0) style.vt=v
    if(cell.alignment.wrapText) style.tb=3
  }
  if(cell.fill?.type==='pattern' && cell.fill.pattern==='solid' && cell.fill.fgColor?.argb) style.bg=color(cell.fill.fgColor.argb)
  if(cell.numFmt && cell.numFmt!=='General') style.n={pattern:cell.numFmt}
  for(const [key,side] of sides) {
    const b=cell.border?.[side]
    if (b?.style) (style.bd??={})[key]={s:borders.indexOf(b.style),cl:color(b.color?.argb)??{rgb:'#000000'}}
  }
  return style
}
function setStyle(cell:ExcelJS.Cell,style:IStyleData) {
  const f=style
  cell.font={name:f.ff || undefined, size:f.fs || undefined, color:argb(f.cl?.rgb),bold:!!f.bl,italic:!!f.it,underline:!!f.ul?.s,strike:!!f.st?.s}
  cell.alignment={vertical:vertical[f.vt??0],horizontal:horizontal[f.ht??0],wrapText:f.tb===3}
  const bg=argb(f.bg?.rgb)
  if(bg) cell.fill={type:'pattern',pattern:'solid',fgColor:bg}
  if(f.n?.pattern) cell.numFmt=f.n.pattern
  if(f.bd) {
    const border:Partial<ExcelJS.Borders>={}
    for(const [key,side] of sides) {
      const b=f.bd[key]
      if(b?.s) border[side]={style:borders[b.s],color:argb(b.cl?.rgb)}
    }
    cell.border=border
  }
}

const formulas=new Set(('SUM MIN MAX AVERAGE MEDIAN COUNT COUNTA COUNTBLANK SUMIF SUMIFS COUNTIF COUNTIFS AVERAGEIF AVERAGEIFS '+
  'ROUND ROUNDUP ROUNDDOWN INT ABS MOD POWER SQRT EXP LOG LN AND OR NOT TRUE FALSE IF IFS IFERROR IFNA ISNUMBER ISTEXT ISBLANK '+
  'STDEV STDEV.S STDEV.P VAR VAR.S VAR.P RANK SMALL LARGE SUMPRODUCT INDEX MATCH VLOOKUP HLOOKUP CONCATENATE LEFT RIGHT MID LEN TRIM '+
  'UPPER LOWER SUBSTITUTE VALUE TEXT DATE TIME DAY MONTH YEAR HOUR MINUTE SECOND TODAY NOW ROW COLUMN ROWS COLUMNS').split(' '))
function formula(value:string) {
  const text=value.replace(/"(?:[^"]|"")*"/g,'""').replace(/'(?:[^']|'')*'/g,"''")
  if (/[|\[\]\\]/.test(text) || /\[[^\]]+\][^!]*!/.test(value)) throw new Error('외부 문서 참조는 가져올 수 없습니다.')
  for(const m of text.matchAll(/([^\s=+*/^&,():!<>%-]+)\s*\(/g)) if(!formulas.has(m[1].toUpperCase())) throw new Error('지원하지 않는 수식이 있습니다.')
  return value
}

function scalar(value:ExcelJS.CellValue,date1904:boolean) {
  if (value instanceof Date) return value.valueOf()/86400000 + (date1904?24107:25569)
  if (value==null || typeof value!=='object') return value
  if ('richText' in value) return value.richText.map(part=>part.text).join('')
  if ('error' in value) throw new Error('오류가 있는 셀을 확인하세요.')
  throw new Error('지원하지 않는 셀 형식입니다.')
}

type UGrid = NonNullable<Partial<IWorksheetData>['cellData']>
export async function readXlsx(file:File, upload:(file:File)=>Promise<string>, confirm:(losses:string[])=>boolean|Promise<boolean>):Promise<Book> {
  if (!/\.xlsx$/i.test(file.name) || file.size>256*1024*1024) throw new Error('256 MiB 이하의 .xlsx 파일을 선택하세요.')
  const bytes=await file.arrayBuffer()
  const losses=await inspectPackage(bytes)
  if (losses.length && !await confirm(losses)) throw new Error('가져오기를 취소했습니다.')
  const excel=new ExcelJS.Workbook()
  await excel.xlsx.load(bytes)
  if(!excel.worksheets.length || excel.worksheets.some(s=>s.state && s.state!=='visible')) throw new Error('숨김 시트가 있거나 시트가 비어 있습니다.')
  const date1904=!!excel.properties.date1904
  const sheets:Record<string,Partial<IWorksheetData>>={}, sheetOrder:string[]=[], images:Picture[]=[]
  const styles:Record<string,IStyleData>={}, cache=new Map<string,string>()
  const pending:{file:File;sheet_id:string;anchor:Picture['anchor']}[]=[]
  let cells=0
  for(const sheet of excel.worksheets) {
    const error=dimensionError(sheet.rowCount,sheet.columnCount)
    if(error) throw new Error(error)
    const id='s'+(sheetOrder.length+1)
    sheetOrder.push(id)
    const cellData:UGrid={}, rowData:IWorksheetData['rowData']={}, columnData:IWorksheetData['columnData']={}
    const mergeData=(sheet.model.merges ?? []).map(parseRange)
    sheet.eachRow((row,r)=>{
      if (row.height) rowData[r-1]={h:row.height*4/3}
      row.eachCell((cell,c)=>{
        if (cell.type===ExcelJS.ValueType.Merge) return
        if (++cells>MAX_CELLS) throw new Error(cellLimit)
        const item:ICellData={}
        if (cell.formula) item.f='='+formula(cell.formula)
        const v=scalar(item.f?cell.result:cell.value,date1904)
        if (v!=null) {
          item.v=typeof v==='boolean'?Number(v):v
          item.t=typeof v==='boolean'?3:typeof v==='number'?2:1
        }
        const style=styleOf(cell)
        if (Object.keys(style).length) {
          const code=JSON.stringify(style)
          if(!cache.has(code)) {
            const key='style'+cache.size
            cache.set(code,key)
            styles[key]=style
          }
          item.s=cache.get(code)
        }
        ;(cellData[r-1]??={})[c-1]=item
      })
    })
    for(const c of sheet.columns??[]) if (c?.width && c.number) columnData[c.number-1]={w:c.width*7}
    sheets[id]={id,name:sheet.name,cellData,mergeData,columnData,rowData,rowCount:Math.max(1000,sheet.rowCount),columnCount:Math.max(100,sheet.columnCount),defaultColumnWidth:104,defaultRowHeight:30}
    for(const entry of sheet.getImages()) {
      const {extension,buffer}=excel.getImage(+entry.imageId)
      if(!buffer || !['png','jpeg','jpg'].includes(extension)) throw new Error('시트 이미지는 PNG와 JPEG만 가능합니다.')
      const range=entry.range as ExcelJS.ImageRange & Partial<ExcelJS.ImagePosition>
      const {row,col}=range.tl
      const file=new File([new Uint8Array(buffer)],'image.'+extension,{type:extension==='png'?'image/png':'image/jpeg'})
      const size=range.ext ?? {width:(range.br.col-col)*64,height:(range.br.row-row)*20}
      pending.push({file,sheet_id:id,anchor:{row,col,width:size.width,height:size.height}})
    }
  }
  for(const {sheet_id,anchor,file} of pending) images.push({sheet_id,anchor,attachment_id:await upload(file)})
  return {sheetOrder,sheets,styles,images,date1904}
}

function exported(cell:ICellData) {
  if(cell.t===3 && cell.v!=null) return !!cell.v
  return cell.v ?? cell.p?.body?.dataStream?.replace(/\r\n$/,'') ?? undefined
}

// 새 통합 문서에 허용된 항목만 복사한다. 앱 메타데이터나 숨김 시트는 내보내지 않는다.
export async function writeXlsx(source:Book, download:(id:string)=>Promise<Blob>):Promise<Blob> {
  const excel=new ExcelJS.Workbook()
  excel.creator=''
  excel.lastModifiedBy=''
  excel.properties.date1904=!!source.date1904
  if(source.calc_pending) throw new Error('수식 계산이 끝난 후 내보내세요.')
  for(const id of source.sheetOrder??[]) {
    const data=source.sheets?.[id]
    if (!data || data.hidden) throw new Error('가려진 시트를 먼저 표시하세요.')
    const sheet=excel.addWorksheet(data.name)
    for(const [n,c] of Object.entries(data.columnData??{})) if(c?.w) sheet.getColumn(+n+1).width=c.w/7
    for(const [n,r] of Object.entries(data.rowData??{})) if(r?.h) sheet.getRow(+n+1).height=r.h*3/4
    for(const [r,row] of Object.entries(data.cellData??{})) {
      for(const [c,item] of Object.entries(row as UGrid[number])) {
        if(!item) continue
        const cell=sheet.getCell(+r+1,+c+1)
        const v=exported(item)
        if(item.f) {
          if(v==null) throw new Error('수식 계산 결과를 확인하세요.')
          cell.value={formula:formula(item.f.replace(/^=/,'')),result:v}
        } else cell.value=v ?? null
        const style=typeof item.s==='string'?source.styles?.[item.s]:item.s
        if (style) setStyle(cell,style)
      }
    }
    for(const merge of data.mergeData??[]) sheet.mergeCells(reference(merge))
    for(const image of source.images??[]) {
      if (image.sheet_id!==id) continue
      const data=await download(image.attachment_id)
      const number=excel.addImage({extension:data.type==='image/png'?'png':'jpeg',buffer:await data.arrayBuffer()})
      const {row,col,width,height}=image.anchor
      sheet.addImage(number,{tl:{row,col},ext:{width,height}})
    }
  }
  const data=new Uint8Array(await excel.xlsx.writeBuffer()).buffer
  await inspectPackage(data,true)
  return new Blob([data],{type:mime})
}
