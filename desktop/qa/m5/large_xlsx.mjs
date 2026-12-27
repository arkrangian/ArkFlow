// S2·S3. 실제 게시본이 읽고 내보낸 통합 문서와 재기동 전후의 저장 자료를 독립 검산한다.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,statSync} from 'node:fs'
import {createRequire} from 'node:module'
import {basename,join} from 'node:path'
import {createInterface} from 'node:readline'
import {base,profile,report,evidence,launch,ready,click,name,send,evaluate,wait,shot,shutdown,cleanup,
  key,text,limit,frames,mouse,pid,selectionPoint} from './sheet_cdp.mjs'

const ExcelJS=createRequire(new URL('../../../client/package.json',import.meta.url))('exceljs')
const input=join(evidence,'large-sample.xlsx')
const checks=report.checks
const python=join(base,report.candidate?'candidate':'publish','runtime','python.exe')
const describe=file=>({file:basename(file),bytes:statSync(file).size,sha256:createHash('sha256').update(readFileSync(file)).digest('hex')})
const intervals={}
function bounded(fn,stage,ms){
  let watchdog
  const limit=new Promise((_,reject)=>{
    watchdog=setTimeout(()=>reject(Error('대용량 시험 시간 초과 '+stage)),ms)
  })
  return Promise.race([fn(),limit]).finally(()=>clearTimeout(watchdog))
}
async function open(){
  await launch()
  // 전송 대상·오류 기록은 유지하되, 대용량 저장 본문을 CDP 이벤트로 복제하지 않는다.
  await send('Network.enable',{maxPostDataSize:1024})
}
async function time(stage,fn){
  const start=Date.now()
  const value=await bounded(fn,stage,130000)
  const end=Date.now()
  intervals[stage]={start,end}
  checks.ms[stage]=end-start
  console.log(stage,checks.ms[stage],'ms')
  return value
}

async function sample(){
  const excel=new ExcelJS.Workbook()
  excel.creator=excel.lastModifiedBy=''
  const sheet=excel.addWorksheet('Sheet1')
  const header=sheet.addRow(['Source Data',null,...Array.from({length:118},(_,i)=>'Value '+(i+3))])
  sheet.mergeCells('A1:B1')
  header.eachCell(cell=>{
    cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF234567'}}
    cell.font={bold:true,color:{argb:'FFFFFFFF'}}
    cell.alignment={horizontal:'center'}
  })
  for(let i=2;i<=2000;i++){
    const values=Array.from({length:119},(_,j)=>1000*i+j+1)
    const row=sheet.addRow([...values,{formula:'SUM(DK'+i+':DO'+i+')',result:values.slice(-5).reduce((a,b)=>a+b,0)}])
    row.getCell(120).numFmt='0.00'
  }
  await excel.xlsx.writeFile(input)
  checks.input=describe(input)
}

// 별도 표본 수집기가 이 시험의 호스트와 자식 프로세스만 집계한다.
// 전용 커밋 합계와 공유 페이지가 중복될 수 있는 작업 집합 합계를 구분한다.
const readings=[]
let monitor,ended
async function measure(){
  const owner=pid()
  assert.ok(owner>0)
  const script=`
$ErrorActionPreference='Stop'
$hostId=${owner}
$known=@($hostId)
$next=[DateTime]::MinValue
while((Get-Process -Id $hostId -ErrorAction SilentlyContinue).ProcessName -eq 'ArkFlow'){
  if ([DateTime]::UtcNow -ge $next){
    $tree=Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' OR Name='python.exe'"
    $known=@($hostId)
    do {
      $total=$known.Count
      foreach($p in $tree){
        if ($p.ParentProcessId -in $known -and $p.ProcessId -notin $known){$known+=$p.ProcessId}
      }
    } while($known.Count -gt $total)
    $next=[DateTime]::UtcNow.AddSeconds(1)
  }
  $procs=@(Get-Process -Id $known -ErrorAction SilentlyContinue)
  if($procs.Count -gt 1){
    $privateBytes=($procs | Measure-Object -Property PrivateMemorySize64 -Sum).Sum
    $working=($procs | Measure-Object -Property WorkingSet64 -Sum).Sum
    Write-Output ("{0},{1},{2},{3}" -f [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(),$procs.Count,$privateBytes,$working)
  }
  Start-Sleep -Milliseconds 100
}`
  const start=readings.length
  monitor=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['ignore','pipe','inherit']})
  ended=once(monitor,'exit')
  createInterface({input:monitor.stdout}).on('line',row=>{
    const [at,count,privateBytes,working]=row.split(',').map(Number)
    readings.push({at,count,privateBytes,working})
  })
  await limit(()=>readings.length>start,'메모리 계측 시작')
}
async function close(){
  await shutdown()
  await limit(()=>monitor.exitCode!==null,'메모리 계측 종료')
  assert.equal((await ended)[0],0)
  monitor=null
}
function peaks(points){
  assert.ok(points.length>0&&points.every(p=>p.privateBytes>0&&p.working>0))
  return {samples:points.length,processes:Math.max(...points.map(p=>p.count)),
    peak_private_bytes:Math.max(...points.map(p=>p.privateBytes)),
    peak_working_set_sum_bytes:Math.max(...points.map(p=>p.working))}
}

const state='document.querySelector(".view.active")?.dataset.state'
const at=addr=>'visible("sheet-address")?.value==='+JSON.stringify(addr)
async function select(addr,value){
  await text('sheet-address',addr)
  await key('Enter')
  await wait(at(addr)+'&&visible("sheet-value")?.value==='+JSON.stringify(value))
  await frames(4)
}
async function loaded(){
  await wait(state+'==="save_error"||('+state+'==="ready"&&visible("sheet-value")?.value==="Source Data"&&!document.querySelector(".view.active .notice"))',120000)
  assert.equal(await evaluate(state),'ready')
  await frames(3)
}
async function loadSample(){
  const {root}=await send('DOM.getDocument')
  const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector:'[data-testid=import-xlsx]'})
  assert.ok(nodeId)
  await send('DOM.setFileInputFiles',{nodeId,files:[input]})
  await ready('name-confirm')
  await click('name-confirm')
  await loaded()
  console.log('가져오기 저장 확인')
}
async function edit(){
  await select('DP2000','=SUM(DK2000:DO2000)')
  await select('DK1200','1200115')
  const {x,y}=await selectionPoint()
  const {left,top}=await evaluate('document.querySelector(".view.active .univer-host").getBoundingClientRect().toJSON()')
  await mouse({x:left+x,y:top+y})
  await frames(3)
  assert.equal(await evaluate(at('DK1200')),true)
  await key('7','Digit7',55,'7')
  await frames(2)
  await key('Enter')
  await wait(state+'==="dirty"')
  await select('DK1200','7')
  await shot('large-edited')
}
async function save(){
  await click('save')
  await wait(state+'==="ready"||'+state+'==="save_error"',120000)
  assert.equal(await evaluate(state),'ready')
}
async function download(){
  await click('more')
  await click('export-xlsx')
  const file=execFileSync('powershell.exe',['-NoProfile','-File',join(import.meta.dirname,'..','m2','export.ps1'),String(pid()),
    report.candidate?'candidate':'v122'],{encoding:'utf8',windowsHide:true,timeout:105000}).trim()
  assert.match(file,/^export-[0-9a-f]{32}\.xlsx$/)
  return join(evidence,file)
}

// 내보내기는 생성기에 의존하지 않고 압축 내부 XML·수식 캐시 및 SQLite 본문을 직접 비교한다.
function inspect(output){
  return JSON.parse(execFileSync(python,['-I','-B','-X','utf8','-c',CHECK,input,output,join(profile,'Workspace','arkflow.sqlite3')],{encoding:'utf8',windowsHide:true,timeout:90000}))
}
const CHECK=String.raw`
import json, sqlite3, sys
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

cols = ['', *[chr(65+i) for i in range(26)]]
names = [cols[(c-1)//26]+cols[(c-1)%26+1] for c in range(1,121)]
def expected(r,c,edited):
    if r == 1:
        return 'Source Data' if c == 1 else 'Value '+str(c)
    if c == 120:
        return sum(expected(r,n,edited) for n in range(115,120))
    return 7 if edited and (r,c)==(1200,115) else r*1000+c

def formula(r):
    return f'SUM(DK{r}:DO{r})'

def check_zip(path,edited):
    count=0
    header_styles=set()
    formula_styles=set()
    with ZipFile(path) as z:
        assert z.testzip() is None
        xml=lambda n: ET.fromstring(z.read('xl/'+n+'.xml'))
        sheets=xml('workbook').find('{*}sheets')
        assert len(sheets)==1 and sheets[0].get('name')=='Sheet1'
        strings=[''.join(el.itertext()) for el in xml('sharedStrings')]
        styles=xml('styles')
        merges=[]
        last=0
        with z.open('xl/worksheets/sheet1.xml') as f:
            for _,row in ET.iterparse(f):
                if row.tag.endswith('}mergeCell'):
                    merges.append(row.get('ref'))
                if not row.tag.endswith('}row'): continue
                r=int(row.get('r'))
                assert r==last+1
                last=r
                cells={cell.get('r'):cell for cell in row}
                assert len(cells)==len(row)
                for c,col in enumerate(names,1):
                    coord=col+str(r)
                    cell=cells.pop(coord,None)
                    if coord=='B1':
                        assert cell is None or (cell.find('{*}v') is None and cell.find('{*}f') is None)
                        continue
                    assert cell is not None, coord
                    v=cell.findtext('{*}v')
                    value=strings[int(v)] if cell.get('t')=='s' else float(v)
                    assert value==expected(r,c,edited), (coord,value,expected(r,c,edited))
                    assert cell.findtext('{*}f')==(formula(r) if r>1 and c==120 else None),coord
                    if r==1: header_styles.add(int(cell.attrib['s']))
                    elif c==120: formula_styles.add(int(cell.attrib['s']))
                    count+=1
                assert not cells
                row.clear()
        assert last==2000 and count==239999 and merges==['A1:B1']
        xfs=styles.find('{*}cellXfs')
        for idx in header_styles:
            xf=xfs[idx]
            font=styles.find('{*}fonts')[int(xf.get('fontId','0'))]
            fill=styles.find('{*}fills')[int(xf.get('fillId','0'))]
            assert xf.find('{*}alignment').get('horizontal')=='center'
            assert font.find('{*}b') is not None and font.find('{*}color').get('rgb')=='FFFFFFFF'
            assert fill.find('{*}patternFill/{*}fgColor').get('rgb')=='FF234567'
        for idx in formula_styles:
            assert xfs[idx].get('numFmtId')=='2'
    return count

before=check_zip(sys.argv[1],False)
after=check_zip(sys.argv[2],True)
db=Path(sys.argv[3])
assert not db.with_name(db.name+'-wal').exists() or db.with_name(db.name+'-wal').stat().st_size==0
conn=sqlite3.connect(db.as_uri()+'?immutable=1&mode=ro',uri=True)
assert conn.execute('PRAGMA integrity_check').fetchone()==('ok',)
(ver,raw),=conn.execute("SELECT version,body_json FROM documents WHERE kind='sheet' AND deleted_at IS NULL")
conn.close()
book=json.loads(raw)['workbook']
assert ver==3 and not book.get('calc_pending')
sheet=book['sheets'][book['sheetOrder'][0]]
assert sheet['rowCount']==2000 and sheet['columnCount']==120
assert len(sheet['mergeData'])==1
merge=sheet['mergeData'][0]
assert [merge[n] for n in ('startRow','startColumn','endRow','endColumn')]==[0,0,0,1]
count=0
for r in range(1,2001):
    row=sheet['cellData'][str(r-1)]
    for c in range(1,121):
        if r==1 and c==2: continue
        cell=row[str(c-1)]
        assert cell.get('v')==expected(r,c,True),(r,c,cell)
        assert cell.get('f')==('='+formula(r) if c==120 and r>1 else None),(r,c)
        count+=1
assert count==before==after
print(json.dumps(dict(rows=2000,columns=120,positions=2000*120,merged='A1:B1',formula_cells=1999,
                      styled_headers=119,style='0.00',source_values=before,saved_values=count,
                      exported_values=after,version=ver,json_bytes=len(raw.encode()),changed_cell='DK1200',
                      before=expected(1200,115,False),edited=expected(1200,115,True),
                      dependent='DP1200',cached=expected(1200,120,True))))
`

try{
  checks.ms={}
  await sample()
  await open()
  await click('new-project')
  await name('Sample')
  await ready('new-document')
  await measure()
  await time('import_and_save',loadSample)
  await shot('large-opened')
  const doc=await evaluate('document.querySelector(".tab.active [data-testid^=tab-]").dataset.testid.slice(4)')
  assert.match(doc,/^[a-f0-9-]{36}$/)
  await bounded(edit,'edit',45000)
  await time('save',save)
  await close()
  await open()
  await ready('tree-'+doc)
  await measure()
  await time('reopen',async()=>{
    await click('tree-'+doc)
    await loaded()
  })
  await select('DK1200','7')
  await select('DP1200','=SUM(DK1200:DO1200)')
  await shot('large-reopened')
  const output=await time('export_dialog_and_save',download)
  await close()
  checks.output=describe(output)
  checks.integrity=inspect(output)
  checks.memory=peaks(readings)
  checks.memory.stages={}
  for(const [stage,{start,end}] of Object.entries(intervals)){
    const points=readings.filter(r=>r.at>=start&&r.at<=end)
    if(points.length)checks.memory.stages[stage]=peaks(points)
  }
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  assert.equal(report.launches,2)
  writeFileSync(join(evidence,'large-xlsx.json'),JSON.stringify(report,null,2)+'\n')
  console.log(report)
}catch(error){
  if(pid()){
    console.error(error)
    await bounded(()=>shot('large-diagnosis'),'diagnose',3500).catch(()=>{})
    console.error(await bounded(()=>evaluate('[visible("sheet-address")?.value,visible("sheet-value")?.value,document.querySelector(".view.active")?.dataset.state,document.body.innerText.slice(-225)]'),'state',3500).catch(()=>null))
  }
  throw error
}finally{
  if(monitor&&monitor.exitCode===null)monitor.kill()
  await cleanup()
}
