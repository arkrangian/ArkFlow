// T4 · 실제 게시본의 두 변환 명령, 저장 대화상자, 재반입, 다중 첨부를 검증한다.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {base,profile,evidence,report,launch,ready,click,send,evaluate as run,wait,shot,shutdown,
  cleanup,key,text,frames,center,mouse,pid} from './sheet_cdp.mjs'

assert.ok(!report.candidate)
const out=join(base,'publish')
const exportsDir=join(base,'exports')
mkdirSync(exportsDir,{recursive:true})
assert.equal(realpathSync.native(exportsDir).toLowerCase(),exportsDir.toLowerCase())
const python=(input,...args)=>JSON.parse(execFileSync(join(out,'runtime','python.exe'),['-B','-I','-X','utf8','-',profile,...args],
  {input,encoding:'utf8',windowsHide:true,cwd:out,env:{...process.env,LOCALAPPDATA:profile}}))
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex')

// 외부 파일이나 프로젝트를 교체하지 않도록 비어 있는 새 시험 프로필에서만 자료를 구성한다.
const fixture=python(String.raw`
from hashlib import sha256
from pathlib import Path
from uuid import UUID, uuid4
from time import time_ns
import json,sys
from server.storage.database import Database
from server.storage.tree import TreeStore
from server.storage.files import Storage
from server.domain.tabular import TabularDetector

root=Path(sys.argv[1])
assert root.parent.name=='profiles' and root.parent.parent.name=='v122'
assert str(UUID(root.name))==root.name and not any(root.iterdir())
uid=lambda:str(uuid4())
hashof=lambda b:sha256(b).hexdigest()
def put(folder,name,obj):
    folder.mkdir(exist_ok=True,parents=True)
    raw=json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode()
    with (folder/name).open('xb') as file: file.write(raw)
    return hashof(raw)

def source(extension,tag):
    delimiter,encoding=('\t','utf-16') if extension=='.tsv' else (',','cp949')
    path='C:'+chr(92)+'sample'+chr(92)+'a.csv'
    rows=[['구분','측정값','문자열','경로','식별자','표기','지수','접두어','기호'],
          [tag,'-3.14','=1+1',path,'0012','+12','1.5e-3','@sum','-text'],
          ['표본','0','정상','없음','0000','+A','1E2','@A','-A']]
    text='sample=synthetic\r\nowner=test\r\n\r\n'+'\r\n'.join(delimiter.join(row) for row in rows)+'\r\n'
    raw=text.encode(encoding)
    probe=TabularDetector(extension,raw,False,lambda:None)
    assert probe.preamble_lines==3 and probe.header==rows[0] and list(probe.rows())==rows[1:]
    return raw

with Database(root) as db:
    store=TreeStore(db)
    project=store.create_project('Sample')['id']
    store.create_document(project,'memo','single',body=dict(text='name conflict'))
    base=Storage(db).base(project)
    data,records=base/'Data_Folder',base/'.internal'/'executions'
    for n in ['Alpha','Beta']:
        (data/n).mkdir()
        (data/n/'child.csv').write_bytes(b'id,value\n1,42\n')
    (data/'plain.tsv').write_bytes(source('.tsv','일반'))
    paths=dict(plain='plain.tsv')
    for kind,tag in [('single','단건'),('batch','배치')]:
        src=source('.csv',tag)
        for tampered in [False,True]:
            eid,proposal=uid(),uid()
            state=dict(project_id=project,execution_id=eid,proposal_id=proposal,consumed_at=time_ns()//1000000,state='success')
            size=dict(size_bytes=len(src),sha256=hashof(src))
            if kind=='single':
                rel='single.csv'
                state.update(code_sha256='a'*64,outputs_sha256=put(records/eid,'outputs.json',[dict(path=rel,**size)]))
                path=f'output/{eid}/{rel}'
            else:
                bid=uid()
                shared=dict(batch_id=bid,project_id=project,tool_id='tool_example',config_sha256='b'*64,
                            manifest_sha256='c'*64,selection_sha256='d'*64,source_execution_id=uid())
                item=dict(pair_id='sample_01',state='success',proposal_id=proposal,execution_id=eid,
                          child_execution_id=uid(),error_code=None,updated_at=state['consumed_at'],**size)
                put(records/bid,'request.json',dict(first_execution_id=eid,skill_sha256=None,**shared))
                put(records/bid,'batch.json',dict(items=[item],**shared))
                state.update(**shared)
                path=f'output/{bid}/sample_01/result.csv'
            put(records/eid,'state.json',state)
            target=data/path
            target.parent.mkdir(parents=True)
            payload=src.replace(b'-3.14',b'-9.90') if tampered else src
            assert (hashof(payload)!=size['sha256'])==tampered and len(payload)==size['size_bytes']
            target.write_bytes(payload)
            paths[kind+('_changed' if tampered else '')]=path
    print(json.dumps(dict(project=project,paths=paths)))
`)
const tags={single:'단건',batch:'배치',plain:'일반'}
const names={single:'single (2)',batch:'result',plain:'plain'}
const sourceRoot=join(profile,'Workspace','projects',fixture.project,'Data_Folder')
const sourceHashes=Object.fromEntries(Object.entries(fixture.paths).map(([label,path])=>[label,sha(join(sourceRoot,path))]))
const by=id=>'visible('+JSON.stringify(id)+')'
const state='document.querySelector(".view.active")?.dataset.state'
async function press(id,button='left'){
  await ready(id)
  await run(by(id)+'.scrollIntoView({block:"nearest",inline:"nearest"});true')
  await mouse(await center(by(id)),button)
}
async function observe(){
  await wait('visible("project-switch")?.textContent.includes("Sample")')
  await run(`window.scopeWrites=[]
    window.nativeResponses=[]
    chrome.webview.addEventListener('message',({data})=>{
      if(data.request_id&&typeof data.ok==="boolean")
        nativeResponses.push({ok:data.ok,code:data.error?.code,id:data.result?.id,warnings:data.result?.warnings})
    })
    const originalFetch=window.fetch
    window.fetch=async(...args)=>{
      const response=await originalFetch(...args)
      if(args[1]?.method==="PUT"&&String(args[0]).endsWith("/scope")){
        const {generation,attachments}=await response.clone().json()
        const {expected_generation,targets}=JSON.parse(args[1].body)
        scopeWrites.push({ok:response.ok,generation,expected_generation,targets,attachments})
      }
      return response
    };true`)
}
async function home(){
  await click('open-data')
  await wait('!!visible("data-folder")')
  await run('document.querySelector(".folder-bar .crumb button").scrollIntoView({block:"nearest",inline:"nearest"});true')
  await mouse(await center('document.querySelector(".folder-bar .crumb button")'))
  await ready('entry-Alpha')
}
async function multi(){
  await home()
  assert.equal(await run('document.querySelector(".folder-list input").type'),'search')
  assert.equal(await run('document.querySelectorAll("button.file-row input").length'),0)
  assert.equal(await run('visible("data-check-output").disabled'),true)
  const paths=['Alpha','Beta','plain.tsv']
  for(const path of paths)await press('data-check-'+path)
  await wait('visible("data-attach-selected").innerText.includes("3개")')
  await shot('csv-selected')
  await click('data-attach-selected')
  await wait('visible("ai-feed")?.dataset.attachments==="3"&&scopeWrites.length===1')
  const [scope]=await run('scopeWrites')
  assert.equal(scope.ok,true)
  assert.equal(scope.generation,scope.expected_generation+1)
  assert.deepEqual(scope.targets.map(item=>item.path),paths)
  assert.ok(scope.targets.every(item=>item.entry_version))
  assert.equal(scope.attachments.length,3)
  assert.equal(await run('document.querySelectorAll(".file-choice input:checked").length'),0)
  await press('entry-Alpha')
  await press('data-check-Alpha/child.csv')
  await click('data-attach-selected')
  await wait('document.body.innerText.includes("범위가 겹칩니다")')
  await frames(3)
  assert.equal(await run('scopeWrites.length'),1)
  assert.equal(await run('visible("ai-feed").dataset.attachments'),'3')
  await shot('csv-overlap')
  await home()
  assert.equal(await run('document.querySelectorAll(".file-choice input:checked").length'),0)
  report.multi={count:3,previous:scope.expected_generation,generation:scope.generation,scope_puts:1,overlap_blocked:true}
}
async function navigate(path){
  await home()
  const parts=path.split('/')
  for(let i=0;i<parts.length;i++){
    const current=parts.slice(0,i+1).join('/')
    await ready('entry-'+current)
    if(parts[0]==='output')assert.equal(await run(by('data-check-'+current)+'.disabled'),true)
    if(i<parts.length-1)await press('entry-'+current)
  }
}
async function action(path,name,preview=false){
  const before=await run('nativeResponses.length')
  if(preview){
    await press('entry-'+path)
    await press('preview-'+name)
  }else{
    await press('entry-'+path,'right')
    await press('data-'+name)
  }
  return async()=>{
    await wait('nativeResponses.length>'+before,60000)
    return run('nativeResponses['+before+']')
  }
}
async function cell(address,value){
  await text('sheet-address',address)
  await key('Enter')
  await wait('visible("sheet-address")?.value==='+JSON.stringify(address)+'&&visible("sheet-value")?.value==='+JSON.stringify(value))
}
async function grid(label){
  await wait(state+'==="ready"&&visible("sheet-value")?.value==="구분"',45000)
  await ready('sheet-address')
  await wait('[...document.querySelectorAll(".view.active .univer-host canvas")].some(c=>c.clientWidth>300&&c.clientHeight>300)')
  await frames(5)
  await cell('A2',tags[label])
  await cell('B2','-3.14')
  await cell('C2','=1+1')
  await cell('D2',['C:','sample','a.csv'].join('\\'))
  await cell('E2','0012')
  await cell('F2','+12')
  await cell('G2','0.0015')
  await cell('H2','@sum')
  await cell('I2','-text')
  assert.equal(await run(state),'ready')
}

// 변환기를 거치지 않은 독립 기대값이다. XML과 저장된 두 본문 모두 셀별 값과 타입을 대조한다.
const expected=String.raw`
from pathlib import Path
import json,sys
def expected(tag):
    return [['구분','측정값','문자열','경로','식별자','표기','지수','접두어','기호'],
            [tag,-3.14,'=1+1','C:'+chr(92)+'sample'+chr(92)+'a.csv','0012','+12',0.0015,'@sum','-text'],
            ['표본',0,'정상','없음','0000','+A',100,'@A','-A']]
`
function inspect(file,label){
  return python(expected+String.raw`
from xml.etree import ElementTree as ET
from zipfile import ZipFile
sheet='xl/worksheets/sheet1.xml'
with ZipFile(sys.argv[2]) as package:
    assert package.testzip() is None
    assert sorted(package.namelist())==sorted(['[Content_Types].xml','_rels/.rels','xl/workbook.xml','xl/_rels/workbook.xml.rels',sheet])
    xml={}
    for path in package.namelist():
        raw=package.read(path)
        assert b'arkflow' not in raw.lower() and b'<!DOCTYPE' not in raw and b'<!ENTITY' not in raw
        xml[path]=ET.fromstring(raw)
        for element in xml[path].iter():
            assert element.get('TargetMode')!='External'
            assert element.tag.rsplit('}',1)[-1] not in ['f','externalReference','definedName','hyperlink']
    page,=xml['xl/workbook.xml'].findall('.//{*}sheet')
    assert page.get('state','visible')=='visible' and 1<=len(page.get('name'))<=31
    cells=xml[sheet].findall('.//{*}c')
    values=expected(sys.argv[3])
    assert len(cells)==sum(map(len,values))
    numbers=0
    for r,row in enumerate(values,1):
        for c,want in enumerate(row):
            cell=cells[(r-1)*len(row)+c]
            assert cell.attrib['r']==chr(65+c)+str(r)
            if isinstance(want,str):
                assert cell.get('t')=='inlineStr' and cell.findtext('{*}is/{*}t')==want
            else:
                assert cell.get('t','n')=='n' and float(cell.findtext('{*}v'))==want
                numbers+=1
    print(json.dumps(dict(entries=len(xml),cells=len(cells),numbers=numbers,formulas=0,external=0,hidden=0)))
`,file,tags[label])
}
async function exportFile(label,path){
  const receipt=await action(path,'export-csv-xlsx',label==='plain')
  const file=execFileSync('powershell.exe',['-NoProfile','-File',join(import.meta.dirname,'../m2/export.ps1'),
    String(pid()),'v122','-Csv'],{encoding:'utf8',windowsHide:true,timeout:105000}).trim()
  assert.match(file,/^export-[0-9a-f]{32}\.xlsx$/)
  const response=await receipt()
  assert.ok(response.ok,JSON.stringify(response))
  const target=join(exportsDir,file)
  const xml=inspect(target,label)
  report.conversions[label]={file,sha256:sha(target),xml}
  return target
}
async function openFile(label,path){
  const receipt=await action(path,'open-csv-sheet',true)
  const response=await receipt()
  assert.ok(response.ok,JSON.stringify(response))
  assert.match(response.id,/^[0-9a-f-]{36}$/)
  assert.ok(response.warnings.some(message=>message.includes('3')))
  await wait('visible("tab-'+response.id+'")?.getAttribute("aria-pressed")==="true"',30000)
  assert.equal(await run('visible("tab-'+response.id+'").textContent.trim()'),names[label])
  await grid(label)
  await click('save')
  await wait(state+'==="ready"')
  report.conversions[label].name=names[label]
  report.conversions[label].preamble=3
  if(label==='single')await shot('csv-open')
}
async function reimport(label,file){
  const {root}=await send('DOM.getDocument')
  const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector:'[data-testid=import-xlsx]'})
  assert.ok(nodeId)
  await send('DOM.setFileInputFiles',{nodeId,files:[file]})
  await text('name-input','Imported '+label)
  await click('name-confirm')
  await wait('!visible("name-input")&&document.querySelector(".tab.active")?.textContent.includes("Imported '+label+'")',30000)
  await grid(label)
  if(label==='batch')await shot('csv-reimport')
}
async function tamper(label){
  const path=fixture.paths[label+'_changed']
  await navigate(path)
  const receipt=await action(path,'open-csv-sheet')
  const response=await receipt()
  assert.equal(response.ok,false)
  assert.equal(response.code,'INVALID_OUTPUT')
  assert.ok(await run('!!visible("data-folder")'))
  report.tamper[label]=response.code
}
function database(){
  return python(expected+String.raw`
from sqlite3 import connect
from contextlib import closing
db=Path(sys.argv[1])/'Workspace/arkflow.sqlite3'
with closing(connect(db.as_uri()+'?mode=ro',uri=True)) as conn:
    assert conn.execute('pragma integrity_check').fetchone()==('ok',)
    assert not conn.execute('pragma foreign_key_check').fetchall()
    rows=conn.execute("select id,name,body_json from documents where kind='sheet' and deleted_at is null").fetchall()
    assert len(rows)==6
    groups=json.loads(sys.argv[2])
    result={}
    for id,name,raw in rows:
        book=json.loads(raw)['workbook']
        key,=book['sheetOrder']
        cells=book['sheets'][key]['cellData']
        assert len(cells)==3
        for r,row in enumerate(expected(groups[name])):
            actual=cells[str(r)]
            assert len(actual)==len(row)
            for c,value in enumerate(row):
                cell=actual[str(c)]
                assert not cell.get('f') and not cell.get('si')
                assert cell['t']==(1 if isinstance(value,str) else 2)
                assert cell['v']==value
        result[name]=id
    print(json.dumps(result))
`,JSON.stringify(Object.fromEntries(Object.keys(tags).flatMap(k=>[[names[k],tags[k]],['Imported '+k,tags[k]]]))))
}
async function reopen(){
  const rows=database()
  await launch()
  await wait('visible("project-switch")?.textContent.includes("Sample")')
  for(const label of Object.keys(tags)){
    for(const name of [names[label],'Imported '+label]){
      await press('tree-'+rows[name])
      await wait('visible("tab-'+rows[name]+'")?.getAttribute("aria-pressed")==="true"',30000)
      await grid(label)
    }
    report.conversions[label].reopened=2
  }
  await shot('csv-reopened')
  await shutdown()
  assert.deepEqual(database(),rows)
  report.documents=Object.keys(rows).length
}
try{
  await launch()
  await observe()
  await multi()
  report.conversions={}
  report.tamper={}
  for(const label of Object.keys(tags)){
    const path=fixture.paths[label]
    console.log('T4 · 시트 열기 및 XLSX 내보내기 / 재반입',label)
    await navigate(path)
    const file=await exportFile(label,path)
    await openFile(label,path)
    await reimport(label,file)
  }
  await tamper('single')
  await tamper('batch')
  assert.equal(await run('scopeWrites.length'),1)
  await shutdown()
  console.log('T4 · 시트 6개 재시작 확인')
  await reopen()
  for(const [label,path] of Object.entries(fixture.paths))assert.equal(sha(join(sourceRoot,path)),sourceHashes[label])
  report.source_hashes_preserved=true
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  writeFileSync(join(evidence,'csv-sheet.json'),JSON.stringify(report,null,2)+'\n')
  console.log(report)
}catch(error){
  await shot('csv-diagnosis').catch(()=>{})
  console.error('검증 중단 위치',await run('[document.querySelector(".view.active")?.dataset.state,visible("sheet-address")?.value,document.body.innerText.slice(-250)]').catch(()=>null))
  throw error
}finally{await cleanup()}
