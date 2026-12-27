// M3 · 승인된 세 입력을 보는 격리 Python과 네이티브 승인 창을 같은 합성 프로필로 검증한다.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {copyFileSync,existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

import {qa as base,installed,trial,current,legacy} from '../location.mjs'
import {copyPrompt} from '../relay-check.mjs'
const v=process.argv[2]
assert.ok(['v120','v122'].includes(v))
let clicked=0
const sdkMode=process.argv[2]==='--v111'
const phase=sdkMode?process.argv[5]:null
const lifecycle=process.argv[2]==='--lifecycle'||(sdkMode&&phase!=='probe')
if(sdkMode)assert.ok(!legacy&&['fail','first','cleanup','repair','repeat','probe'].includes(phase))
const scenario=lifecycle?process.argv[4]:'none'
if(lifecycle)assert.ok(['default','custom'].includes(scenario))
const folder=lifecycle?current(process.argv[3]):process.argv[2]==='--installed'?process.argv[3]:null
const stage=folder?'m5':process.argv.includes('--into-m4')?'m4':'m3'
const out=resolve(base,v==='v120'?'bench/baseline':'publish'),evidence=join(base,'bench'),profiles=join(evidence,'sandbox','m1c','profiles')
// 기준판도 원본에서 직접 기동하지 않는다. 원장에 등록된 파일만 별도 경로에 복제한다.
const hashFile=path=>createHash('sha256').update(readFileSync(path)).digest('hex')
const sourceRoot=resolve(base,'../..')
function copyVerified(original,copy,expected){
  assert.equal(realpathSync.native(original).toLowerCase(),original.toLowerCase())
  assert.equal(hashFile(original),expected)
  mkdirSync(dirname(copy),{recursive:true})
  assert.equal(realpathSync.native(dirname(copy)).toLowerCase(),dirname(copy).toLowerCase())
  if(!existsSync(copy))copyFileSync(original,copy,1)
  assert.equal(realpathSync.native(copy).toLowerCase(),copy.toLowerCase())
  assert.equal(hashFile(copy),expected)
}
for(const name of ['AGENTS.md','sandbox/m1c/Try-DropInstall.cmd']){
  const original=join(sourceRoot,name)
  copyVerified(original,join(evidence,name),hashFile(original))
}
if(v==='v120'){
  const old=resolve(base,'../v120')
  const list=join(old,'evidence/SHA256SUMS.txt')
  assert.equal(hashFile(list),'f28b5cf4eade4cada0a94a3d623768339a780f7a733513b3149dac9492a503e8')
  for(const row of readFileSync(list,'utf8').trim().split(/\r?\n/)){
    const [,expected,name]=row.match(/^([a-f0-9]{64})  (.+)$/)
    assert.ok(resolve(out,name).startsWith(out+'\\'))
    copyVerified(join(old,'publish',name),join(out,name),expected)
  }
}
const executable=join(out,'ArkFlow.exe')
for(const folder of [out,profiles,evidence]){
  if(folder!==out)mkdirSync(folder,{recursive:true})
  assert.equal(realpathSync.native(folder).toLowerCase(),folder.toLowerCase())
}
const id=lifecycle?process.argv[3]:randomUUID(),profile=lifecycle?trial(id):join(profiles,id),user=join(profile,'WebView2')
const dataPath=scenario==='custom'?(process.argv.includes('--upgrade-fixture')||sdkMode?join(base,'legacy','sandbox','m1c','profiles',id):join(profiles,id)):profile
if(!lifecycle)mkdirSync(profile)
else{
  for(const dir of [profile,dataPath])assert.equal(realpathSync.native(dir).toLowerCase(),dir.toLowerCase())
  assert.ok(existsSync(join(dataPath,'Workspace','arkflow.sqlite3')))
  const bootstrap=join(profile,'bootstrap.json')
  if(existsSync(bootstrap))assert.equal(resolve(JSON.parse(readFileSync(bootstrap,'utf8')).data_root).toLowerCase(),dataPath.toLowerCase())
}
const env={...process.env,LOCALAPPDATA:profile,WEBVIEW2_USER_DATA_FOLDER:user,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port=0 --disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=path=>JSON.parse(readFileSync(path,'utf8'))
const report={
  exe_sha256:sha(readFileSync(executable)),host_sha256:sha(readFileSync(join(out,'ArkFlow.dll'))),
  network:{external:0,ws:0,errors:0,exceptions:0},manual_copy:true,
}
function prior(){
  const parent=join(dataPath,'Workspace','projects')
  const ids=readdirSync(parent).filter(n=>/^[a-f0-9-]{36}$/.test(n)&&existsSync(join(parent,n,'Data_Folder','Group_A','sample.csv')))
  assert.equal(ids.length,1)
  return {project:ids[0]}
}
const fixture=sdkMode&&lifecycle?prior():JSON.parse(execFileSync(join(out,'runtime','python.exe'),['-I','-B','-X','utf8','-',dataPath,'m1c',scenario,id],
  {cwd:out,windowsHide:true,env,encoding:'utf8',input:String.raw`
from pathlib import Path
import json, sys
from uuid import UUID
from server.storage.database import Database
from server.storage.tree import TreeStore
from server.storage.files import Storage

root = Path(sys.argv[1])
if sys.argv[3] == "none":
    assert root.parent.name == "profiles" and root.parent.parent.name == sys.argv[2] and sys.argv[2] == "m1c"
    assert str(UUID(root.name)) == root.name and not (root / "Workspace").exists()
else:
    assert sys.argv[2] == "m1c" and UUID(sys.argv[4]).hex == sys.argv[4]
    assert root.name == ("ArkFlow-M1C-" if sys.argv[3] == "default" else "") + sys.argv[4]
    assert (root / "Workspace" / "arkflow.sqlite3").is_file()
with Database(root) as db:
    store = TreeStore(db)
    pid = store.create_project("Sample")["id"]
    doc = store.create_document(pid, "sheet", "Grid")["id"]
    store.create_document(pid, "memo", "Note", body={"text":"MemoOnly17"})
    sheet = dict(id="s1", name="Sheet1", rowCount=1000, columnCount=100,
                 defaultRowHeight=30, defaultColumnWidth=112, mergeData=[], cellData={
                     "2":{"4":{"v":"Sample (mm x10)","t":1}, "6":{"v":"NotShared","t":1}},
                     "3":{"4":{"v":31.5,"t":2}, "6":{"v":17385,"t":2}},
                     "7":{"0":{"v":"WorkbookOnly","t":1}}})
    book = dict(name="Grid", sheetOrder=["s1"], sheets={"s1":sheet}, images=[])
    defs = [dict(client_key=key, sheet_id="s1", name=name, range_a1=area, layout_type="column_header", spec={})
            for key,name,area in [("first","표 1","E3:E4"),("second","표 2","G3:G4")]]
    saved = store.save_document(doc, 1, dict(workbook=book,attachment_ids=[]), defs, [])
    assert all(t["good_version"] == 2 for t in saved["tables"])
    tables = {table["name"]:table["id"] for table in saved["tables"]}
    data = Storage(db).base(pid) / "Data_Folder"
    for folder, number in [("Group_A",17), ("Group_B",29)]:
        path = data / folder
        path.mkdir()
        (path / "sample.csv").write_bytes(f"sample\n{number}\n".encode())
    payload = b"1,2,3,4\n" * 131072
    for n in range(120):
        (data / "Group_A" / f"sample_{n:03}.csv").write_bytes(payload)
    print(json.dumps(dict(project=pid,document=doc,visible=tables["표 1"],other=tables["표 2"])))
`}))
const root=join(dataPath,'Workspace','projects',fixture.project)
const records=join(root,'.internal','executions')
const code=`import arkflow, hashlib, json, time
from pathlib import Path

arkflow.stage("sample")
paths = arkflow.inputs()
meta = arkflow.input_meta()
assert len(paths) == 3 and [m["id"] for m in meta] == ["src_01", "src_02", "tbl_01"]
assert [m["kind"] for m in meta] == ["folder", "folder", "table"]
assert [m["label"] for m in meta[:2]] == ["Group_A", "Group_B"]
values = [int((folder / "sample.csv").read_text().splitlines()[1]) for folder in paths[:2]]
assert values == [17, 29]
raw = paths[2].read_bytes()
assert hashlib.sha256(raw).hexdigest() == meta[2]["sha256"]
table = json.loads(raw)
assert "workbook" not in table and table["input_id"] == "tbl_01" and table["version"] == 2
assert len(table["records"]) == 1 and len(table["records"][0]["cells"]) == 1
cell = table["records"][0]["cells"][0]
assert (cell["value"],cell["unit"],cell["scale"],cell["source_cell"]) == (31.5,"mm",10,"Sheet1!E4")
base = paths[0].parent
assert sorted(x.name for x in base.iterdir()) == ["src_01","src_02","tbl_01"]
files = sorted(file.relative_to(base).as_posix() for file in base.rglob("*") if file.is_file())
assert len(files)==123 and sum(f.stat().st_size for f in paths[0].glob("sample_*.csv"))==125829120
arkflow.progress(1, 2)
proof = dict(values=values, cell=cell, table_id=table["table_id"], files=files,
             table_sha256=meta[2]["sha256"], code_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
(arkflow.output_dir() / "verified.json").write_text(json.dumps(proof), encoding="utf8")
arkflow.progress(2, 2)
print("Verified",cell["source_cell"],cell["value"],cell["unit"],cell["scale"])
`
const frame='<arkflow_tool name="run_python">\n<meta>{"inputs":["src_01","src_02","tbl_01"],"explanation":"두 폴더와 표의 승인 범위를 검사합니다."}</meta>\n<code>\n'+code+'</code>\n</arkflow_tool>'
const codeHash=sha(code)
let app,exited,ws,send
async function until(fn,label,ms=20000){
  const deadline=Date.now()+ms
  while(Date.now()<deadline){
    if(app.exitCode!==null)throw Error('호스트가 종료되었습니다.')
    const result=await fn()
    if(result)return result
    await sleep(55)
  }
  throw Error(label+' 시간 초과')
}
async function run(expression){
  const result=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true})
  if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description??result.exceptionDetails.text)
  return result.result.value
}
const wait=(expression,ms)=>until(()=>run(expression),expression,ms)
const el=id=>'visible('+JSON.stringify(id)+')'
const ready=id=>wait('!!'+el(id)+'&&!'+el(id)+'.disabled')
async function screen(name){
  const {data}=await send('Page.captureScreenshot',{format:'png'})
  writeFileSync(join(evidence,'assistant-'+name+'.png'),Buffer.from(data,'base64'))
}

async function launch(){
  app=spawn(executable,['--sandbox',profile],{cwd:out,stdio:'ignore',env})
  exited=once(app,'exit')
  const endpoint=await until(async()=>{
    try {
      const port=Number(readFileSync(join(user,'EBWebView','DevToolsActivePort'),'utf8').split('\n')[0])
      if(!(port>0&&port<65536))return
      const list=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(800)})).json()
      const tab=list.find(x=>x.type==='page'&&x.url==='https://arkflow.example/index.html')
      if(tab?.webSocketDebuggerUrl?.startsWith('ws://127.0.0.1:'+port+'/'))return tab.webSocketDebuggerUrl
    }catch{}
  },'WebView2 시작',30000)
  ws=new WebSocket(endpoint)
  await once(ws,'open')
  let serial=0
  const pending=new Map()
  send=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++serial
    pending.set(id,{resolve,reject})
    ws.send(JSON.stringify({id,method,params}))
  })
  ws.addEventListener('message',({data})=>{
    const {method,params,id,result,error}=JSON.parse(data)
    const task=pending.get(id)
    if(task){
      pending.delete(id)
      if(error)task.reject(Error(error.message))
      else task.resolve(result)
    }
    const n=report.network
    if(method==='Network.requestWillBeSent'){
      const url=new URL(params.request.url)
      if(['https:','http:'].includes(url.protocol)&&url.origin!=='https://arkflow.example'&&url.hostname!=='127.0.0.1')n.external++
    }
    if(method==='Network.webSocketCreated')n.ws++
    if(method==='Runtime.consoleAPICalled'&&params.type==='error')n.errors++
    if(method==='Runtime.exceptionThrown')n.exceptions++
  })
  ws.addEventListener('close',()=>{pending.forEach(item=>item.reject(Error('웹 화면 종료')));pending.clear()})
  // 레이아웃 안정 대기 전에 매 프레임의 실측 폭을 기록한다.
  await Promise.all(['Network','Page','Runtime'].map(name=>send(name+'.enable')))
  // CDP가 최초 문서 교체 도중에 붙어도 현재 문서와 다음 문서에 각각 한 번만 설치한다.
  await send('Page.addScriptToEvaluateOnNewDocument',{runImmediately:true,source:`(()=>{
    if(window.initialPanes||location.href!=='https://arkflow.example/index.html')return
    const info=window.initialPanes={frames:0,changes:[],start:performance.now()}
    function sample(t){
      const bench=document.querySelector('.workbench'),panel=document.querySelector('.ai-pane')
      if(bench&&panel&&bench.clientWidth&&panel.getClientRects().length){
        const width=bench.getBoundingClientRect().width, ai=panel.getBoundingClientRect().width
        const last=info.changes.at(-1)
        if(!last||width!==last.width||ai!==last.ai)
          info.changes.push({frame:info.frames,at:Math.round(t),width,ai})
        info.frames++
      }
      if(!info.done)requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    return true
  })()`})
  await wait('document.body?.dataset.state==="ready"')
  // 사용자 클립보드를 변경하지 않고 접근 권한이 없는 환경의 수동 복사 경로를 사용한다.
  await run(`window.visible=id=>id==='qa-dialog-close'?document.querySelector('.modal .dialog-head button[aria-label="닫기"]'):[...document.querySelectorAll('[data-testid="'+id+'"]')].find(e=>e.getClientRects().length)
    window.nativeEvents=[]
    chrome.webview.addEventListener('message',({data})=>{
      if(data.event==='execution_progress')nativeEvents.push({name:data.event,id:data.payload.execution_id,stage:data.payload.stage,current:data.payload.current,total:data.payload.total,peak:data.payload.peak_memory_bytes})
      if(data.error)nativeEvents.push({name:'rejection',code:data.error.code,diagnostic:data.error.diagnostic})
    })
    Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true})
    true`)
  report.browser=await run('navigator.userAgent.match(/(?:Edg|Chrome)[/][0-9.]+/g)?.at(-1)')
  await wait('visible("project-switch")?.textContent.includes("Sample")')
  await ready('ai-attach')
  report.first_frame_observed=await run('initialPanes.frames')
}

async function click(id){
  await ready(id)
  const get=el(id)
  await run(get+'.scrollIntoView({block:"nearest",inline:"nearest"});true')
  // 동일한 DOM 노드의 경계와 중앙 히트 대상을 연속 두 프레임에서 확인한다.
  const stable=()=>run(`new Promise((resolve,reject)=>{
    const end=performance.now()+8000
    let previous,previousButton
    function measure(){
      if(performance.now()>end){reject(Error("불안정한 클릭 대상"));return}
      const button=`+get+`
      const r=button?.getBoundingClientRect()
      if(r&&r.width>0&&r.height>0&&!button.disabled){
        const x=r.x+r.width/2,y=r.y+r.height/2
        const rect=[r.x,r.y,r.width,r.height]
        if(button.contains(document.elementFromPoint(x,y))){
          if(previousButton===button&&rect.every((v,i)=>v===previous[i])){
            resolve({x,y,rect});return
          }
          previousButton=button;previous=rect
        }else previousButton=null
      }else previousButton=null
      requestAnimationFrame(measure)
    }
    requestAnimationFrame(measure)
  })`)
  const point=await stable()
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y})
  const {x,y,rect}=await stable()
  if(!report.first_click){
    assert.equal(id,sdkMode?'settings':'ai-attach')
    report.first_click={id,x,y,rect}
  }
  for(const type of ['mousePressed','mouseReleased']){
    if(id==='ai-approve'&&type==='mouseReleased')clicked=Date.now()
    await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1})
  }
}
async function checkFirstLayout(){
  await wait('initialPanes.frames>=12')
  const layout=await run('initialPanes.done=true;initialPanes')
  report.startup=layout
  assert.ok(layout.changes.length>0)
  for(const sample of layout.changes){
    assert.ok(Math.abs(sample.ai-440)<1,'기동 시 AI 패널 폭 변화 '+JSON.stringify(layout))
  }
}
async function type(id,value){
  await ready(id)
  await run(el(id)+'.focus();'+el(id)+'.select();true')
  await send('Input.insertText',{text:value})
  await wait(el(id)+'?.value==='+JSON.stringify(value))
}
async function enter(text){
  await type('ai-input',text)
  await click('ai-send')
}
async function attach(){
  const items=['folder-Group_A','folder-Group_B','table-표 1','memo-Note']
  for(const [i,key] of items.entries()){
    await click('ai-attach')
    await ready('ai-attach-search')
    if(i===0)await checkFirstLayout()
    await click('ai-pick-'+key)
    await wait('!visible("ai-attach-search") && visible("ai-feed")?.dataset.attachments==="'+(i+1)+'"')
  }
  report.attachment_count=Number(await run('visible("ai-feed").dataset.attachments'))
  assert.equal(report.attachment_count,4)
}
async function preview(mode,options={}){
  const value=await copyPrompt({ready,click,run,wait,send,report},mode,options)
  assert.ok(value.length>0&&value.length<=240000)
  if(stage==='m5'&&legacy!=='2'){
    const last=value.split('\n').at(-1)
    assert.ok(last.startsWith('[출력 형식 필수]')&&last.includes('```text')&&last.includes('최종 답변'))
  }
  for(const name of ['Group_A','Group_B','src_01','src_02','tbl_01','memo_01'])assert.ok(value.includes(name),name)
  if(legacy||mode==='full'||options.restore){
    for(const name of ['Sheet1!E4','MemoOnly17'])assert.ok(value.includes(name),name)
  }else assert.ok(!value.includes('MemoOnly17'))
  for(const forbidden of ['NotShared','WorkbookOnly',fixture.other])assert.ok(!value.includes(forbidden))
  return value
}
async function propose(){
  await enter('두 폴더의 표본과 표 1의 값, 단위, 배율을 확인하고 출처를 알려 주세요.')
  const prompt=report.execution?await preview('delta',{restore:true}):await preview('full',{manual:true})
  // 설치본에서는 안내 문구가 붙은 조회와 실행을 연속으로 붙여넣는다.
  // 이력 검증과 표 변경 후 재요청에는 펜스를 생략한 기존 형식도 그대로 시험한다.
  if(stage==='m5'&&!lifecycle&&!report.execution){
    await enter('먼저 표를 조회합니다.\n~~~~arkflow\n<arkflow_tool name="read_table">\n'+
      '<meta>{"input_id":"tbl_01","offset":0,"limit":1}</meta>\n</arkflow_tool>\n~~~~\n확인해 주세요.')
    const read=await preview('delta')
    assert.ok(read.includes('<read_result>')&&read.includes('Sheet1!E4'))
    report.read_result_units=read.length
    await enter('다음 코드를 제안합니다.\n```text\n'+frame+'\n```\n실행 결과를 알려 주세요.')
  }else{
    await enter(frame)
  }
  await ready('ai-approve')
  assert.equal(await run('visible("ai-proposal").dataset.state'),'pending_approval')
  assert.equal(await run('visible("ai-proposal").querySelector("pre").textContent'),code)
  assert.ok(await run('visible("ai-proposal").textContent.includes('+JSON.stringify(codeHash)+')'))
  return prompt.length
}
async function close(){
  execFileSync('powershell.exe',['-NoProfile','-Command',
    '$app=Get-Process -Id '+app.pid+'; if ($app.ProcessName -ne "ArkFlow" -or !$app.CloseMainWindow()) {exit 2}'],
    {windowsHide:true})
  const [status]=await Promise.race([exited,sleep(23000,[-1],{ref:false})])
  assert.equal(status,0)
  ws.close()
  // 합성 프로필 또는 이 호스트의 자식으로 확인된 프로세스만 조회한다.
  const probe=execFileSync('powershell.exe',['-NoProfile','-Command',`
    $ErrorActionPreference='Stop'
    $watch=[Diagnostics.Stopwatch]::StartNew()
    do {
      $owned=@(Get-CimInstance Win32_Process -Filter "Name='ArkFlow.exe' OR Name='python.exe' OR Name='pythonw.exe' OR Name='msedgewebview2.exe'" |
        Where-Object { $_.ProcessId -eq ${app.pid} -or $_.ParentProcessId -eq ${app.pid} -or
          $_.CommandLine -like '*${id}*' -or $_.ExecutablePath -like '*${id}*' })
      if(!$owned.Count){break}
      Start-Sleep -Milliseconds 120
    }while($watch.Elapsed.TotalSeconds -lt 10)
    Write-Output $owned.Count`],{windowsHide:true,encoding:'utf8',timeout:16000})
  report.remaining_processes=Number(probe.trim())
  assert.match(probe.trim(),/^0$/)
  app=null
}


const samples=[]
try{
  await launch()
  for(let n=0;n<4;n++){
    if(n){
      await click('ai-new')
      await click('ai-new-confirm')
      await wait('visible("ai-feed").dataset.attachments==="0"&&!visible("ai-new-confirm")')
    }
    await attach()
    await enter('두 폴더와 표의 값을 확인해 주세요.')
    await copyPrompt({ready,click,run,wait,send,report},'full',{manual:true})
    await enter(frame)
    await ready('ai-approve')
    const guard=spawn('powershell.exe',['-NoProfile','-File',join(import.meta.dirname,'approve.ps1'),'-OwnerId',String(app.pid),'-ProfileId',id,'-CodeHash',codeHash,'-Stage',stage],{windowsHide:true,stdio:['ignore','pipe','inherit'],env:{...env,AFBENCH:v}})
    const finished=once(guard,'exit')
    let receipt=''
    guard.stdout.on('data',chunk=>{receipt+=chunk})
    await until(()=>receipt.includes('READY')||guard.exitCode!==null,'네이티브 측정 준비')
    assert.ok(receipt.includes('READY'))
    await run(`window.benchObserver?.disconnect();window.benchDone=0
      window.benchObserver=new MutationObserver(()=>{if(!window.benchDone&&visible("ai-execution")?.dataset.state==="success")window.benchDone=Date.now()})
      window.benchObserver.observe(document.body,{subtree:true,childList:true,attributes:true});true`)
    await click('ai-approve')
    const [status]=await finished
    assert.equal(status,0,receipt)
    const a=JSON.parse(receipt.slice(receipt.indexOf('{')))
    assert.equal(a.script_sha256,codeHash)
    assert.equal(a.before_runs,0)
    await wait('window.benchDone>0||visible("ai-execution")?.dataset.state==="failed"',120000)
    const done=await run('window.benchDone')
    assert.ok(done>0&&a.found>=clicked&&done>=a.approvedAt)
    const current={approval_wait_ms:a.found-clicked,after_approve_ms:done-a.approvedAt,review_ms:a.approvedAt-a.found,total_ms:done-clicked,net_ms:done-clicked-(a.approvedAt-a.found)}
    samples.push(current);console.log(v,n,current)
    await ready('ai-copy-now')
  }
  await close()
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  const median=Object.fromEntries(Object.keys(samples[0]).map(key=>[key,samples.slice(1).map(t=>t[key]).sort((a,b)=>a-b)[1]]))
  writeFileSync(join(base,'evidence','perf-'+v+'.json'),JSON.stringify({version:v,exe:report.exe_sha256,host:report.host_sha256,codeHash,csv:122,bytes:125829140,warmup:samples[0],samples:samples.slice(1),median,remaining:report.remaining_processes,network:report.network},null,2)+'\n')
  console.log(median)
}catch(error){
  if(ws?.readyState===WebSocket.OPEN){
    await screen('exe-diagnosis').catch(()=>{})
    console.log(report.startup,await run('document.body.innerText.slice(-500)').catch(()=>null))
  }
  throw error
}finally{
  ws?.close()
  if(app&&app.exitCode===null){
    execFileSync('powershell.exe',['-NoProfile','-Command',
      '$app=Get-Process -Id '+app.pid+' -ErrorAction SilentlyContinue; if ($app.ProcessName -eq "ArkFlow") { [void]$app.CloseMainWindow() }'],
      {windowsHide:true})
    await Promise.race([exited,sleep(3600)])
    if(app.exitCode===null)app.kill()
  }
}
