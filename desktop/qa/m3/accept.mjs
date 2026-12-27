// M3 · 승인된 세 입력을 보는 격리 Python과 네이티브 승인 창을 같은 합성 프로필로 검증한다.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

import {qa as base,installed,trial,current,legacy} from '../m5/location.mjs'
import {copyPrompt,nativeClipboard,resultReady} from '../m5/relay-check.mjs'
const timeline=process.argv.includes('--v122')
const previous=process.env.ARKFLOW_LEGACY==='v120'
assert.equal(previous,process.argv.includes('--upgrade-fixture'))
const sdkMode=process.argv[2]==='--v111'
const phase=sdkMode?process.argv[5]:null
const lifecycle=process.argv[2]==='--lifecycle'||(sdkMode&&phase!=='probe')
if(sdkMode)assert.ok(!legacy&&['fail','first','cleanup','repair','repeat','probe'].includes(phase))
const scenario=lifecycle?process.argv[4]:'none'
if(lifecycle)assert.ok(['default','custom'].includes(scenario))
const folder=lifecycle?current(process.argv[3]):process.argv[2]==='--installed'?process.argv[3]:null
if(timeline)assert.ok(!sdkMode&&!lifecycle&&!previous)
const stage=folder?'m5':process.argv.includes('--into-m4')?'m4':'m3'
const out=folder?installed(folder):join(base,'publish'), evidence=join(base,'evidence',timeline?(folder?'timeline-installed':'timeline'):sdkMode?'life-v111-'+scenario+'-'+phase:lifecycle?'life-'+(process.argv.includes('--upgrade-fixture')?'previous-':'')+scenario:'.'), profiles=join(base,'profiles')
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
const fixture=sdkMode&&lifecycle?prior():JSON.parse(execFileSync(join(out,'runtime','python.exe'),['-I','-B','-X','utf8','-',dataPath,'v122',scenario,id],
  {cwd:out,windowsHide:true,env,encoding:'utf8',input:String.raw`
from pathlib import Path
import json, sys
from uuid import UUID
from server.storage.database import Database
from server.storage.tree import TreeStore
from server.storage.files import Storage

root = Path(sys.argv[1])
if sys.argv[3] == "none":
    assert root.parent.name == "profiles" and root.parent.parent.name == sys.argv[2] and sys.argv[2] == "v122"
    assert str(UUID(root.name)) == root.name and not (root / "Workspace").exists()
else:
    assert sys.argv[2] == "v122" and UUID(sys.argv[4]).hex == sys.argv[4]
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
    print(json.dumps(dict(project=pid,document=doc,visible=tables["표 1"],other=tables["표 2"])))
`}))
const root=join(dataPath,'Workspace','projects',fixture.project)
const records=join(root,'.internal','executions')
// 표본 반복의 실제 처리 구간을 확보하고 성공한 반복 횟수도 결과와 대조한다.
const trackLoop=`block = bytes(16 * 1024 * 1024)
n = 0
for i in arkflow.track(range(200), desc="표본 검사"):
    assert hashlib.sha256(block).digest()
    n += 1
assert n == 200`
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
assert files == ["src_01/sample.csv", "src_02/sample.csv", "tbl_01/tbl_01.json"]
${timeline?trackLoop:'arkflow.progress(1, 2)\ntime.sleep(0.6)'}
proof = dict(values=values, cell=cell, table_id=table["table_id"], files=files,
             table_sha256=meta[2]["sha256"], code_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
(arkflow.output_dir() / "verified.json").write_text(json.dumps(proof), encoding="utf8")
${timeline?'':'arkflow.progress(2, 2)\n'}print("Verified",cell["source_cell"],cell["value"],cell["unit"],cell["scale"])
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
  await run(`window.visible=id=>id==='qa-new-project'?[...document.querySelectorAll('.menu button.menu-row')].find(e=>e.textContent.trim()==='새 프로젝트'):id==='qa-dialog-close'?document.querySelector('.modal .dialog-head button[aria-label="닫기"]'):[...document.querySelectorAll('[data-testid="'+id+'"]')].find(e=>e.getClientRects().length)
    window.nativeEvents=[]
    chrome.webview.addEventListener('message',({data})=>{
      if(data.event==='execution_progress')nativeEvents.push({name:data.event,id:data.payload.execution_id,phase:data.payload.phase,stage:data.payload.stage,current:data.payload.current,total:data.payload.total,peak:data.payload.peak_memory_bytes})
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
  if((stage==='m5'||timeline)&&!lifecycle&&!report.execution){
    if(timeline)report.timeline.first_digest=sha(prompt)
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
const extra=timeline?await import('../m5/v120.mjs'):null
function approvePython(hash,prior=''){
  const args=['-NoProfile','-File',join(import.meta.dirname,'approve.ps1'),
    '-OwnerId',String(app.pid),'-ProfileId',id,'-CodeHash',hash,'-Stage',stage,'-Scenario',scenario]
  if(previous)args.push('-Previous')
  if(timeline)args.push('-Timeline')
  if(prior)args.push('-PriorExecution',prior)
  const receipt=JSON.parse(execFileSync('powershell.exe',args,{windowsHide:true,encoding:'utf8',timeout:185000}))
  assert.equal(receipt.script_sha256,hash)
  assert.equal(receipt.before_state,'prepared')
  assert.equal(receipt.before_runs,0)
  return receipt
}
async function approved(){
  const ctx={report,ready,click,run,wait,screen,sha}
  if(timeline)report.timeline={}
  report.prompt_units=await propose()
  assert.deepEqual(readdirSync(records),[])
  await screen('exe-pending')
  if(timeline)await extra.observe(ctx)
  await click('ai-approve')
  report.approval=approvePython(codeHash)
  if(timeline)await extra.track(ctx)
  await wait('visible("ai-execution")?.dataset.state==="success"',90000)
  await ready('ai-copy-now')
  await screen('result')
  const runs=readdirSync(records)
  assert.equal(runs.length,1)
  const [eid]=runs
  const record=join(records,eid)
  const state=read(join(record,'state.json'))
  assert.equal(state.state,'success')
  assert.equal(state.exit_code,0)
  assert.equal(state.code_sha256,codeHash)
  assert.equal(state.execution_id,eid)
  const manifest=readFileSync(join(record,'inputs.json'))
  assert.equal(state.manifest_sha256,sha(manifest))
  const inputs=JSON.parse(manifest.toString('utf8'))
  assert.deepEqual(inputs.map(i=>i.id),['src_01','src_02','tbl_01'])
  assert.deepEqual(inputs.map(i=>i.kind),['folder','folder','table'])
  assert.equal(existsSync(join(record,'tbl_01.json')),false)
  assert.equal(existsSync(join(root,'.internal','staging',eid)),false)
  const proofFile=join(root,'Data_Folder','output',eid,'verified.json')
  const proof=read(proofFile),outputs=read(join(record,'outputs.json'))
  assert.equal(outputs.length,1)
  assert.equal(outputs[0].sha256,sha(readFileSync(proofFile)))
  assert.equal(proof.code_sha256,codeHash)
  assert.equal(proof.table_sha256,inputs[2].sha256)
  assert.equal(report.approval.table_sha256,proof.table_sha256)
  assert.equal(proof.table_id,fixture.visible)
  assert.deepEqual(proof.values,[17,29])
  assert.equal(proof.cell.source_cell,'Sheet1!E4')
  assert.equal(proof.cell.value,31.5)
  assert.equal(proof.cell.unit,'mm')
  assert.equal(proof.cell.scale,10)
  const log=readFileSync(join(record,'stdout.log'),'utf8')
  assert.ok(log.includes('Verified Sheet1!E4 31.5 mm 10'))
  const progress=await run('nativeEvents.filter(e=>e.name==="execution_progress")')
  assert.ok(progress.some(e=>e.id===eid))
  report.execution={state:state.state,progress_events:progress.length,inputs:proof.files,values:proof.values,
    cell:proof.cell,table_sha256:proof.table_sha256,code_sha256:proof.code_sha256,
    manifest_sha256:sha(manifest),output_sha256:outputs[0].sha256,staging_removed:true}
  if(timeline)await extra.success(ctx,eid,readFileSync(proofFile,'utf8'))
  await resultReady({ready,run,click})
  const result=await preview('delta')
  assert.ok(result.includes('Verified Sheet1!E4 31.5 mm 10'))
  report.relay_result_units=result.length
  if(timeline)await extra.oneClick(ctx)
  await enter('두 표본의 값은 17과 29입니다. Sheet1!E4 원시값은 31.5 mm이고 배율은 10입니다.')
  await run(`window.jumpErrors=[]
    window.jumpWatch=new MutationObserver(()=>{
      const error=document.querySelector('[data-sonner-toast][data-type="error"]')
      if(error)jumpErrors.push(error.textContent)
    })
    jumpWatch.observe(document.body,{childList:true,subtree:true,attributes:true})
    true`)
  await click('ai-source-Sheet1!E4')
  await wait('visible("sheet-address")?.value==="E4" && visible("sheet-value")?.value==="31.5"',30000)
  await wait('[...document.querySelectorAll(".view.active .univer-host canvas")].some(c=>c.clientWidth>0&&c.clientHeight>0)')
  await run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
  await screen('citation')
  const errors=await run('jumpWatch.disconnect();jumpErrors')
  assert.deepEqual(errors,[],'출처 이동 중 오류 '+errors[0])
  report.jump_errors=errors.length
  report.jump=await run('({address:visible("sheet-address").value,value:visible("sheet-value").value})')
  assert.deepEqual(report.jump,{address:'E4',value:'31.5'})
  if(timeline)await extra.finalAnswer(ctx,eid,readFileSync(proofFile,'utf8'),fixture.document)
}
async function changedTable(){
  // 다음 제안 이후 같은 셀을 바꾸고 저장한다. 이전 제안은 승인 화면에 도달해서는 안 된다.
  await propose()
  await type('sheet-value','40')
  await run('visible("sheet-value").blur();true')
  await wait('document.querySelector(".view.active")?.dataset.state==="dirty"')
  await click('save')
  await wait('document.querySelector(".view.active")?.dataset.state==="ready"')
  const before=await run('nativeEvents.length')
  if(await run('!!visible("ai-approve")')){
    await click('ai-approve')
    await wait('nativeEvents.slice('+before+').some(e=>e.code==="STALE_SCOPE")')
    await wait('visible("ai-feed").dataset.attachments==="0"&&!visible("ai-approve")')
    await wait('visible("ai-proposal")?.dataset.state==="invalidated"')
    report.stale='STALE_SCOPE'
  }else{
    await wait('visible("ai-feed").dataset.attachments==="0"')
    report.stale='revoked'
  }
  // 준비 단계 알림이 와도 승인창이나 실제 실행 단계에는 진입할 수 없다.
  const after=await run('nativeEvents.slice('+before+').filter(e=>e.name==="execution_progress")')
  assert.ok(after.every(e=>!e.id&&['env_check','env_install','staging'].includes(e.phase)))
  assert.equal(readdirSync(records).length,1)
  await screen('stale')
  if(!legacy){
    await ready('ai-recheck')
    assert.equal(await run('visible("ai-stale").querySelectorAll("li").length'),4)
    await click('ai-recheck')
    await wait('visible("ai-feed").dataset.attachments==="4"&&!visible("ai-stale")')
    assert.equal(await run('!!visible("ai-approve")'),false)
    assert.equal(readdirSync(records).length,1)
    report.rechecked=4
  }
}
// 게시본과 설치본은 별도 이름으로 캡처한다. 이전 버전, 수명주기, 타임라인은 기존 시나리오를 유지한다.
async function verifyAbout(){
  const kind=folder?'installed':'published',shot='about-'+kind
  const sources=resolve(import.meta.dirname,'../../../client/public')
  const version=read(resolve(import.meta.dirname,'../../../version.json')).version
  const url='https://github.com/arkrangian/ArkFlow'
  const assets={license:'LICENSE.txt',notice:'NOTICE.txt',web:'THIRD-PARTY-NOTICES.txt',
    server:'SERVER-NOTICES.txt',analysis:'ANALYSIS-NOTICES.txt',desktop:'DESKTOP-NOTICES.txt'}
  const files={}
  let external_navigations=0
  const observe=({data})=>{
    const {method,params}=JSON.parse(data)
    if(method==='Page.windowOpen'||method==='Page.frameRequestedNavigation'||method==='Page.frameNavigated'){
      const target=params.url??params.frame?.url
      if(!target||new URL(target,'https://arkflow.example').origin!=='https://arkflow.example')external_navigations++
    }
  }
  ws.addEventListener('message',observe)
  try{
    await click('settings')
    await click('settings-about')
    await ready('about-copy')
    assert.equal(await run('visible("about-version").textContent.trim()'),'v'+version)
    assert.equal(await run('visible("about-repository").textContent.trim()'),url)
    assert.equal(await run('!!document.querySelector(".settings-dialog a[href]")'),false)
    const page=await run('document.querySelector(".settings-dialog").textContent')
    assert.ok(page.includes('Apache License 2.0')&&page.includes('Copyright 2026 arkrangian'))
    await screen(shot)
    for(const [key,file] of Object.entries(assets)){
      const toggle='about-'+key,text=el(toggle+'-text')
      const expanded=el(toggle)+'.getAttribute("aria-expanded")'
      assert.equal(await run(expanded),'false')
      await click(toggle)
      await wait(expanded+'==="true"&&'+text+'?.textContent.length>0')
      const expected=sha(readFileSync(join(sources,file)))
      assert.equal(sha(readFileSync(join(out,'wwwroot',file))),expected,file)
      files[file]=sha(await run(text+'.textContent'))
      assert.equal(files[file],expected,file)
      if(key==='license')await screen(shot+'-license')
      await click(toggle)
      await wait(expanded+'==="false"&&!'+text)
    }
    // 네이티브 복사 영수증은 운영체제 클립보드의 일치와 원상 복구를 함께 증명한다.
    const copy=await nativeClipboard({click,run,send},'about-copy',url)
    await wait('[...document.querySelectorAll("[data-sonner-toast]")].some(t=>t.textContent.includes("저장소 주소를 복사했습니다."))')
    assert.equal(await run('!!visible("about-manual")'),false)
    // 복원 도우미가 다시 비활성화한 클립보드로 수동 복사의 읽기 전용 값도 확인한다.
    await click('about-copy')
    await wait('visible("about-manual")?.readOnly===true')
    assert.equal(await run('visible("about-manual").value'),url)
    await screen(shot+'-manual')
    for(const type of ['rawKeyDown','keyUp']){
      await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    }
    await wait('!document.querySelector(".settings-dialog")')
    assert.equal(await run('location.href'),'https://arkflow.example/index.html')
    assert.equal(external_navigations,0)
    report.about={kind,version,url,copy,toast:true,manual:true,external_navigations,files}
  }finally{ws.removeEventListener('message',observe)}
}
// WebView 렌더링 보조 시험. Windows 창의 실측 DPI는 네이티브 승인 영수증에 별도 기록한다.
async function verifySplitters(){
  const frames=()=>run('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))')
  const layout=()=>run(`(()=>{
    const el=document.querySelector('#split-right'), r=el.getBoundingClientRect()
    return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,hit:el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
            dpr:devicePixelRatio, viewport:innerWidth,pane:document.querySelector('.ai-pane').getBoundingClientRect().width}
  })()`)
  const measure=async scale=>{
    await frames()
    const p=await layout()
    assert.ok(p.width>0&&p.hit)
    if(scale)assert.equal(p.dpr,scale)
    const mouse=(type,x,buttons)=>send('Input.dispatchMouseEvent',{type,x,y:p.y,button:'left',buttons,clickCount:1})
    await mouse('mouseMoved',p.x,0)
    await mouse('mousePressed',p.x,1)
    await mouse('mouseMoved',p.x-24,1)
    await frames()
    await mouse('mouseReleased',p.x-24,0)
    await frames()
    const q=await layout()
    assert.ok(q.hit&&Math.abs((q.pane-p.pane)-24)<2,JSON.stringify({p,q}))
    await screen(scale?'web-scale-'+scale*100:'native-layout')
    return {before:p,after:q}
  }
  report.native_split=await measure()
  report.emulated_web_only=[]
  try{
    for(const deviceScaleFactor of [1.25,1.5]){
      await send('Emulation.setDeviceMetricsOverride',{mobile:false,width:1440,height:900,deviceScaleFactor})
      report.emulated_web_only.push(await measure(deviceScaleFactor))
    }
  }finally{ await send('Emulation.clearDeviceMetricsOverride');await frames() }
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

try{
  if(sdkMode){
    const manifest=sha(readFileSync(join(out,'analysis-pack','manifest.json')))
    const home=join(dataPath,'Analysis','environments',manifest)
    if(phase==='probe'){
      assert.ok(!existsSync(home))
      report.pre_launch_absent=true
    }else{
      const marker=join(home,'.complete')
      assert.ok(existsSync(marker)&&readFileSync(marker,'ascii').endsWith(':'+manifest))
      report.pre_launch_present=true
    }
  }
  await launch()
  if(sdkMode){
    const {verifyUpgrade}=await import('../m5/v111.mjs')
    await verifyUpgrade({stage,id,scenario,phase,root,records,dataPath,profile,report,click,run,wait,ready,send,screen,enter,out,app})
  }else{
    await attach()
    await approved()
    await changedTable()
    if(timeline)await extra.failureAndPicker({report,ready,click,run,wait,screen,sha,records,root,read,send,
      type,enter,attach,approvePython,preview})
    if(!timeline&&!lifecycle&&!previous&&(stage==='m3'||process.argv[2]==='--installed'))await verifyAbout()
    if(folder&&!lifecycle)await verifySplitters()
  }
  await close()
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  writeFileSync(join(evidence,'assistant-accept.json'),JSON.stringify(report,null,2)+'\n')
  if(sdkMode)writeFileSync(evidence+'.json',JSON.stringify(report,null,2)+'\n')
  console.log(report)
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
