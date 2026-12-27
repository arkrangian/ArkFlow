// T4 · 실제 게시본에 v1 문서를 열고, 합성 자료만 사용해 저장·첨부·격리 실행·출처를 대조한다.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join,basename} from 'node:path'
import {base,profile,evidence,report,launch,ready,click,send,evaluate as run,wait,shot,shutdown,
  cleanup,key,text,frames,center,mouse,pid} from './sheet_cdp.mjs'
import {copyPrompt,resultReady} from './relay-check.mjs'

assert.ok(!report.candidate)
const out=join(base,'publish')
const sha=data=>createHash('sha256').update(data).digest('hex')
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const python=input=>JSON.parse(execFileSync(join(out,'runtime','python.exe'),['-B','-I','-X','utf8','-',profile],
  {input,encoding:'utf8',windowsHide:true,cwd:out,env:{...process.env,LOCALAPPDATA:profile}}))
const fixture=python(String.raw`
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID
import sys,json
from server.storage import database as sql
from server.storage.tree import TreeStore
from server.storage.files import Storage

root=Path(sys.argv[1])
assert root.parent.name=='profiles' and root.parent.parent.name=='v122'
assert str(UUID(root.name))==root.name and not any(root.iterdir())
db_path=root/'Workspace'/sql.DATABASE_NAME
db_path.parent.mkdir()
def sheet(name,rows,merges=()):
    cells={str(i):{str(j):dict(v=value,t=1 if isinstance(value,str) else 2)
                   for j,value in enumerate(row) if value is not None} for i,row in enumerate(rows)}
    spans=[dict(startRow=a,endRow=b,startColumn=c,endColumn=d) for a,b,c,d in merges]
    page=dict(id='s1',name=name,rowCount=1000,columnCount=100,defaultRowHeight=30,
              defaultColumnWidth=80,cellData=cells,mergeData=spans)
    return dict(workbook=dict(name=name,sheetOrder=['s1'],sheets=dict(s1=page),images=[]),attachment_ids=[])

ddl,_=sql._schema_v1()
assert sha256(ddl.encode()).hexdigest()=='b0acdec902180966c502dcc8dc2b2e1c32e2cd51e92909bfd0edbd0761237bfd'
with closing(sql._connect(db_path,mode='rwc')) as conn:
    conn.execute("PRAGMA journal_mode=WAL")
    sql._install(conn,ddl)
    conn.execute("PRAGMA user_version=1")
    def write(op):
        with sql._transaction(conn,write=True):
            return op(conn)
    db=SimpleNamespace(path=db_path,read=lambda op:op(conn),write=write)
    tree=TreeStore(db)
    tree.storage=Storage(db)
    project=tree.create_project('Sample')['id']
    old=tree.create_document(project,'sheet','Legacy')['id']
    body=sheet('Before',[['Height',None,'Length',19,None,'Width',23],[17]])
    defs=[dict(name=name,client_key=name,sheet_id='s1',range_a1=r,layout_type=layout,spec=spec)
          for name,r,layout,spec in [('Column','A1:A2','column_header',{}),('Row','C1:D1','row_header',{}),
            ('Pair','F1:G1','key_value',dict(pairs=[dict(key_col=0,value_col=1)]))]]
    saved=tree.save_document(old,1,body,defs,[])
    assert len(saved['tables'])==3 and all(t['good_version']==2 for t in saved['tables'])
    other=tree.create_document(project,'sheet','Companion',body=sheet('Data Sheet',[
        ['Key','Value'],['test',41]]))['id']
    rows=[['Stage','Series'],['Sample','A',None,None,'B'],[None,'One',None,'Two','Three','Four'],
          [None,1,2,3,30,5]]
    # 12개 셀을 모두 직렬화하면 UTF-16 예산을 넘지만 각 행은 개별 전달할 수 있다.
    for i in range(6):
        rows.append(['S'+str(i),i,'🌱<'*3000,'🌱<'*3000,i+5,i+6])
    rows.extend([['소계',15,None,None,45,51],['합계',16,2,3,75,56],['WorkbookOnly']])
    raw=tree.create_document(project,'sheet','Grid',body=sheet('Sheet1',rows,
        [(0,0,1,5),(1,3,0,0),(1,1,1,3),(1,1,4,5),(2,2,1,2)]))['id']
    assert sql._identify(conn)==1
    print(json.dumps(dict(project=project,old=old,other=other,raw=raw)))
`)
const root=join(profile,'Workspace','projects',fixture.project)
const records=join(root,'.internal','executions')
const note='네 단계 헤더 · 소계 포함'
const merges=['A2:A4','B1:F1','B2:D2','B3:C3','E2:F2']
const names=['Cross','Quote','Column','Row','Pair']
const ids=names.map((_,i)=>'tbl_0'+(i+1))
const script=`import arkflow, hashlib, json
items = []
for path, meta in zip(arkflow.inputs(), arkflow.input_meta(), strict=True):
    assert meta['kind'] == 'table' and path.name == meta['id'] + '.json'
    data = path.read_bytes()
    assert hashlib.sha256(data).hexdigest() == meta['sha256']
    item = json.loads(data)
    assert item['input_id'] == meta['id'] and 'workbook' not in item
    items.append(item)
assert [i['schema'] for i in items] == [2,2,1,1,1]
grid, quote, *legacy = items
assert grid['input_id'] == 'tbl_01' and grid['range_a1'] == 'A1:F12'
assert grid['name'] == 'Cross' and grid['note'] == '`+note+`'
assert grid['merges'] == `+JSON.stringify(merges)+` and grid['cols'] == list('ABCDEF')
assert all(len(row['v']) == 6 for row in grid['rows'])
rows = {row['r']:row['v'] for row in grid['rows']}
assert list(rows) == list(range(1,13)) and rows[4][4] == 31.5
assert rows[1] == ['Stage','Series',None,None,None,None]
assert rows[11][0] == '소계' and rows[12][0] == '합계'
assert all(rows[r][c] == '🌱<'*3000 for r in range(5,11) for c in (2,3))
assert quote['sheet_name'] == 'Data Sheet' and quote['rows'][1]['v'][1] == 41
assert [i['layout_type'] for i in legacy] == ['column_header','row_header','key_value']
cells = [i['records'][0]['cells'][0] for i in legacy]
assert [c['value'] for c in cells] == [17,19,23]
arkflow.save_output('verified.json', dict(names=[i['name'] for i in items], raw_sha256=arkflow.input_meta()[0]['sha256'],
    rows=len(rows), value=rows[4][4], legacy=[c['source_cell'] for c in cells]))
print('Verified 5 table snapshots')
`

const area='A1:F12'
const query=id=>'visible('+JSON.stringify(id)+')'
const waitCell=(addr,value)=>wait('visible("sheet-address")?.value==='+JSON.stringify(addr)+
  '&&visible("sheet-value")?.value==='+JSON.stringify(String(value)),30000)
const active='.view.active'
const state=status=>wait('document.querySelector("'+active+'")?.dataset.state==="'+status+'"')
const count=n=>wait('visible("ai-feed")?.dataset.attachments==="'+n+'"')
async function point(x,y){
  const target=await run(`(()=>{
    const host=document.querySelector('.view.active .univer-host')
    const {left,top}=host.getBoundingClientRect()
    const x=left+`+x+`,y=top+`+y+`
    if(!host.contains(document.elementFromPoint(x,y)))return null
    return {x,y}
  })()`)
  assert.ok(target,'셀의 실제 위치 확인')
  return target
}
async function drag(cols,rows){
  const start=await point(83,39),end=await point(83+(cols-1)*80,39+(rows-1)*30)
  const move=params=>send('Input.dispatchMouseEvent',params)
  await move({type:'mouseMoved',...start})
  await move({type:'mousePressed',...start,button:'left',buttons:1,clickCount:1})
  for(let i=1;i<=12;i++)await move({type:'mouseMoved',button:'left',buttons:1,
    x:start.x+(end.x-start.x)*i/12,y:start.y+(end.y-start.y)*i/12})
  await frames()
  await move({type:'mouseReleased',...end,button:'left',buttons:0,clickCount:1})
  await frames()
}
async function hit(expr){
  await wait('!!('+expr+')')
  await run('('+expr+').scrollIntoView({block:"nearest",inline:"nearest"});true')
  await mouse(await center('('+expr+')'))
}
async function press(id){
  await ready(id)
  await hit(query(id))
}
async function openSheet(id){
  await click('tree-'+id)
  await wait('visible("tab-'+id+'")?.getAttribute("aria-pressed")==="true"')
  await wait('[...document.querySelectorAll(".view.active .univer-host canvas")].some(c=>c.clientWidth>300&&c.clientHeight>300)')
  await ready('sheet-address')
  await state('ready')
  await frames(5)
}
async function saveAttach(expected,version){
  await state('dirty')
  assert.equal(await run('visible("sheet-attach").getAttribute("aria-label")'),'저장 & AI에 첨부')
  const before=await run('({saves:saves.length,scopes:scopes.length})')
  await click('sheet-attach')
  await wait('saves.length>'+before.saves+'&&scopes.length>'+before.scopes)
  await state('ready')
  await count(expected)
  await wait('visible("sheet-attach")?.disabled && visible("sheet-attach").getAttribute("aria-label")==="첨부됨"')
  const after=await run('({saves:saves.length,scopes:scopes.length,doc:saves.at(-1),scope:scopes.at(-1)})')
  assert.equal(after.saves,before.saves+1)
  assert.equal(after.scopes,before.scopes+1)
  assert.equal(after.doc.version,version)
  const [table]=after.doc.tables
  assert.equal(table.layout_type,'raw_grid')
  assert.equal(table.name,names[expected-1])
  assert.equal(table.good_version,version)
  assert.equal(table.error_code,null)
  assert.equal(after.scope.attachments.length,expected)
  report.save_and_attach.push({name:table.name,range:table.range_a1,version,count:expected})
  return after
}
async function register(first){
  await openSheet(first?fixture.raw:fixture.other)
  await drag(first?6:2,first?12:2)
  await click('sheet-table-add')
  await ready('table-note')
  assert.equal(await run('visible("table-name").value'),'표 1')
  assert.equal(await run('visible("table-range").value'),first?area:'A1:B2')
  assert.equal(await run('document.querySelectorAll(".sh-dialog select").length'),0)
  await text('table-name',first?names[0]:names[1])
  if(first){
    await text('table-note',note)
    await shot('raw-register')
  }
  await click('table-apply')
  await ready('sheet-tables')
  return saveAttach(first?1:2,2)
}
async function attach(){
  const first=await register(true)
  assert.equal(first.doc.tables[0].spec.note,note)
  await click('sheet-tables')
  await hit('[...document.querySelectorAll(".sh-tables button")].find(x=>x.innerText.trim()==="출처")')
  await ready('table-source-E4')
  assert.equal(await run('visible("table-source-E4").title'),'Sheet1!E4')
  await press('table-source-E4')
  await waitCell('E4',30)
  await text('sheet-value','31.5')
  await key('Enter')
  await waitCell('E4',31.5)
  const second=await saveAttach(1,3)
  assert.equal(second.doc.tables[0].id,first.doc.tables[0].id)
  assert.notEqual(first.scope.conversation_id,second.scope.conversation_id)
  report.checks.revoked_and_reattached=true
  await register(false)
  for(const [index,label] of names.slice(2).entries()){
    await click('ai-attach')
    await ready('ai-attach-search')
    await press('ai-pick-table-'+label)
    await count(3+index)
  }
  await shot('raw-attached')
}
const enter=async value=>{
  await text('ai-input',value)
  await click('ai-send')
}
function sections(text,tag){
  return [...text.matchAll(new RegExp('<'+tag+'>(.*?)</'+tag+'>','gs'))].map(m=>JSON.parse(m[1]))
}
async function prompt(mode){
  const value=await copyPrompt({ready,click:press,run,wait,send,report},mode)
  assert.ok(value.length<=240000&&!value.includes('WorkbookOnly'))
  assert.ok(value.split('\n').at(-1).startsWith('[출력 형식 필수]'))
  return value
}
async function inspect(){
  await enter('소계 및 다섯 표의 위치를 확인해 주세요.')
  const first=await prompt('full')
  const tables=sections(first,'table')
  assert.deepEqual(tables.map(t=>t.name),names)
  assert.deepEqual(tables.map(t=>t.input_id),ids)
  assert.deepEqual(tables.map(t=>t.schema),[2,2,1,1,1])
  const [raw]=tables
  assert.equal(raw.note,note)
  assert.equal(raw.version,3)
  assert.equal(raw.total,12)
  assert.deepEqual(raw.cols,[...'ABCDEF'])
  assert.deepEqual(raw.merges,merges)
  assert.equal(raw.merges_truncated,false)
  const samples=sections(first,'row').filter(x=>x.input_id==='tbl_01')
  assert.equal(samples.find(x=>x.row.r===4).row.v[4],31.5)
  assert.ok(samples.length<12&&sections(first,'omissions')[0].some(x=>x.section==='row'))
  report.first_prompt={units:first.length,raw_rows:samples.length,cols:raw.cols,merges,note}
  report.pages=[]
  const collected=[]
  do{
    const offset=collected.length
    await enter('<arkflow_tool name="read_table">\n<meta>{"input_id":"tbl_01","offset":'+offset+',"limit":100}</meta>\n</arkflow_tool>')
    const full=await prompt('delta')
    const [page]=sections(full,'read_result')
    assert.equal(page.offset,offset)
    assert.equal(page.input_id,'tbl_01')
    assert.equal(page.schema,2)
    assert.ok(page.rows.length>0)
    collected.push(...page.rows)
    report.pages.push({offset,utf16:full.length,next:page.next_offset,reason:page.truncated_reason})
    if(!page.has_more){
      assert.equal(page.next_offset,null)
      break
    }
    assert.equal(page.next_offset,collected.length)
    assert.equal(page.truncated_reason,'budget')
    assert.ok(collected.length<raw.total)
  }while(true)
  assert.ok(report.pages.length>1)
  assert.deepEqual(collected.map(row=>row.r),Array.from({length:12},(_,i)=>i+1))
  for(const row of collected.slice(4,10)){
    assert.equal(row.v[2],'🌱<'.repeat(3000))
    assert.equal(row.v[3],row.v[2])
  }
  assert.equal(collected[10].v[0],'소계')
  assert.equal(collected[11].v[0],'합계')
}

async function approved(){
  const codeHash=sha(script)
  const meta=JSON.stringify({inputs:ids,explanation:'승인한 표의 버전, 좌표, 병합, 메모, 값을 대조합니다.'})
  await enter('<arkflow_tool name="run_python">\n<meta>'+meta+'</meta>\n<code>\n'+script+'</code>\n</arkflow_tool>')
  await ready('ai-approve')
  assert.equal(await run('visible("ai-proposal").dataset.state'),'pending_approval')
  assert.equal(await run('visible("ai-proposal").querySelector("pre").textContent'),script)
  assert.deepEqual(readdirSync(records),[])
  await press('ai-approve')
  const result=execFileSync('powershell.exe',['-NoProfile','-File',join(import.meta.dirname,'../m3/approve.ps1'),
    '-OwnerId',String(pid()),'-ProfileId',basename(profile),'-CodeHash',codeHash,'-RawGrid'],
    {windowsHide:true,encoding:'utf8',timeout:185000})
  report.approval=JSON.parse(result)
  assert.equal(report.approval.before_state,'prepared')
  assert.equal(report.approval.before_runs,0)
  assert.equal(report.approval.script_sha256,codeHash)
  assert.equal(report.approval.input_count,5)
  await wait('visible("ai-execution")?.dataset.state==="success"',90000)
  const runs=readdirSync(records)
  assert.equal(runs.length,1)
  const [id]=runs,record=join(records,id)
  const state=read(join(record,'state.json'))
  assert.equal(state.state,'success')
  assert.equal(state.exit_code,0)
  assert.equal(state.code_sha256,codeHash)
  const inputs=read(join(record,'inputs.json'))
  assert.deepEqual(inputs.map(x=>x.id),ids)
  assert.equal(state.manifest_sha256,sha(readFileSync(join(record,'inputs.json'))))
  const proofFile=join(root,'Data_Folder','output',id,'verified.json')
  const proof=read(proofFile)
  const outputs=read(join(record,'outputs.json'))
  assert.equal(outputs.length,1)
  assert.equal(outputs[0].sha256,sha(readFileSync(proofFile)))
  assert.deepEqual(proof,{names,rows:12,value:31.5,legacy:['Before!A2','Before!D1','Before!G1'],raw_sha256:inputs[0].sha256})
  assert.equal(proof.raw_sha256,report.approval.table_sha256)
  for(const key of ids)assert.equal(existsSync(join(record,key+'.json')),false)
  assert.equal(existsSync(join(root,'.internal','staging',id)),false)
  report.python={...proof,schema:[2,2,1,1,1],manifest:state.manifest_sha256,result:outputs[0].sha256}
  await resultReady({ready,run,click:press})
  assert.ok((await prompt('delta')).includes('Verified 5 table snapshots'))
  await enter("결과를 확인했습니다. Before!A2, Before!D1, Before!G1, 'Data Sheet'!B2, Sheet1!E4")
  report.jumps={}
  for(const [source,value] of Object.entries({'Before!A2':17,'Before!D1':19,'Before!G1':23,"'Data Sheet'!B2":41,'Sheet1!E4':31.5})){
    await press('ai-source-'+source)
    await waitCell(source.split('!')[1],value)
    report.jumps[source]=value
    if(value===41)await shot('raw-quoted-cell')
  }
  await shot('raw-citation')
}
async function insertion(x,y,label,expected){
  await mouse(await point(x,y),'right')
  const command='[...document.querySelectorAll("body *")].reverse().find(el=>el.innerText?.trim().startsWith('+
    JSON.stringify(label)+') && el.getBoundingClientRect().height>0)'
  await wait('!!'+command)
  // 메뉴 가운데는 개수 스피너다. 항목의 왼쪽 명령 이름을 누른다.
  const pos=await center(command)
  const box=await run('('+command+').getBoundingClientRect().toJSON()')
  pos.x=box.left+Math.min(35,box.width/2)
  assert.ok(await run('('+command+').contains(document.elementFromPoint('+pos.x+','+pos.y+'))'))
  await mouse(pos)
  const save=async range=>{
    await state('dirty')
    const before=await run('saves.length')
    await click('save')
    await wait('saves.length>'+before)
    await state('ready')
    const [row]=await run('saves.at(-1).tables')
    assert.equal(row.layout_type,'raw_grid')
    assert.equal(row.range_a1,range)
    assert.equal(row.spec.note,note)
    assert.equal(!!row.spec.needs_review,false)
    assert.equal(row.error_code,null)
    report.range_history.push(range)
  }
  await save(expected)
  // 저장 도구 모음에 남은 초점을 실제 셀로 돌려 보낸 뒤 실행 취소한다.
  await mouse(await point(83,39))
  await waitCell('A1','Stage')
  await frames()
  await key('z','KeyZ',90,'',2)
  await save(area)
}
try{
  await launch()
  await wait('visible("project-switch")?.textContent.includes("Sample")')
  await ready('ai-attach')
  // 실제 PUT 응답에서 검사할 필드만 관찰한다. 요청과 응답은 교체하지 않는다.
  await run(`window.saves=[];window.scopes=[]
    const originalFetch=window.fetch
    window.fetch=async(...args)=>{
      const response=await originalFetch(...args)
      if(response.ok&&args[1]?.method==="PUT"){
        if(String(args[0]).endsWith("/content")){
          const {version,tables}=await response.clone().json()
          saves.push({version,tables})
        }else if(String(args[0]).endsWith("/scope")){
          const {conversation_id,attachments}=await response.clone().json()
          scopes.push({conversation_id,attachments})
        }
      }
      return response
    };true`)
  report.save_and_attach=[]
  console.log('T4 · 두 범위 지정과 저장 후 재첨부')
  await attach()
  console.log('T4 · 첫 프롬프트와 UTF-16 예산 분할')
  await inspect()
  console.log('T4 · 네이티브 승인과 출처 이동')
  await approved()
  console.log('T4 · 행·열 삽입과 실행 취소')
  report.range_history=[]
  await insertion(23,191,'위에 행 삽입','A1:F13')
  await insertion(329,10,'왼쪽에 열 삽입','A1:G12')
  await shutdown()
  report.database=python(String.raw`
from pathlib import Path
from contextlib import closing
from server.storage import database as sql
import json,sys
workspace=Path(sys.argv[1])/'Workspace'
with closing(sql._connect(workspace/sql.DATABASE_NAME,mode='ro')) as conn:
    assert sql._catalog(conn)==sql._schema()[1] and sql._identify(conn)==2
    assert conn.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
    assert not conn.execute('PRAGMA foreign_key_check').fetchall()
    assert conn.execute('SELECT count(*) FROM ai_tables WHERE error_code IS NULL').fetchone()[0]==5
    grid=json.loads(conn.execute("SELECT result_json FROM ai_tables WHERE name='Cross'").fetchone()[0])
    assert grid['range_a1']=='A1:F12' and grid['rows'][3]['v'][4]==31.5
backup,=(workspace/'backups').glob('*.sqlite3')
with closing(sql._connect(backup,mode='ro')) as conn:
    assert sql._identify(conn)==1
    assert conn.execute('SELECT count(*) FROM ai_tables').fetchone()[0]==3
print(json.dumps(dict(before=1,after=2,legacy=3,raw=2,backup=True)))
`)
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  writeFileSync(join(evidence,'raw-grid.json'),JSON.stringify(report,null,2)+'\n')
  console.log(report)
}catch(error){
  await shot('raw-diagnosis').catch(()=>{})
  console.error('검증 중단 위치',await run('[visible("sheet-address")?.value,visible("sheet-attach")?.title,document.body.innerText.slice(-280)]').catch(()=>null))
  throw error
}finally{await cleanup()}
