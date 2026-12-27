// M4 · 실제 합성 프로젝트와 네이티브 검토 창으로만 실행한다.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {lstatSync,renameSync,existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

import {qa as base,installed} from '../m5/location.mjs'
import {copyPrompt,resultReady} from '../m5/relay-check.mjs'
const stage=process.argv[2]==='--installed'?'m5':'m4'
const out=stage==='m5'?installed(process.argv[3]):join(base,'publish'), evidence=join(base,'evidence'), profiles=join(base,'profiles')
const executable=join(out,'ArkFlow.exe')
for(const folder of [out,profiles,evidence]){
  if(folder!==out)mkdirSync(folder,{recursive:true})
  assert.equal(realpathSync.native(folder).toLowerCase(),folder.toLowerCase())
}
const id=randomUUID(),profile=join(profiles,id),user=join(profile,'WebView2')
mkdirSync(profile)
const env={...process.env,LOCALAPPDATA:profile,WEBVIEW2_USER_DATA_FOLDER:user,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port=0 --disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=path=>JSON.parse(readFileSync(path,'utf8'))
const report={
  exe_sha256:sha(readFileSync(executable)),host_sha256:sha(readFileSync(join(out,'ArkFlow.dll'))),
  network:{external:0,ws:0,errors:0,exceptions:0},manual_copy:true,
}
const fixture=JSON.parse(execFileSync(join(out,'runtime','python.exe'),['-I','-B','-X','utf8','-',profile,'v122'],
  {cwd:out,windowsHide:true,env,encoding:'utf8',input:String.raw`
from pathlib import Path
import json, sys
from uuid import UUID
from server.storage.database import Database
from server.storage.tree import TreeStore
from server.storage.files import Storage

root = Path(sys.argv[1])
assert root.parent.name == "profiles" and root.parent.parent.name == sys.argv[2] and sys.argv[2] == "v122"
assert str(UUID(root.name)) == root.name and not (root / "Workspace").exists()
with Database(root) as db:
    store = TreeStore(db)
    pid = store.create_project("Sample")["id"]
    data = Storage(db).base(pid) / "Data_Folder"
    for name in ("Group_A","Group_B"):
        (data / name).mkdir()
    for n in range(1,61):
        key = f"P{n:03}"
        (data/"Group_A"/(key+".csv")).write_bytes(f"Condition,Base\n{'A' if n<=30 else 'B'},{n}\n".encode())
        (data/"Group_B"/(key+".bin")).write_bytes(b"delay" if n == 15 else str(n).encode())
    print(json.dumps(dict(project=pid)))
`}))
const root=join(profile,'Workspace','projects',fixture.project)
const records=join(root,'.internal','executions')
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
  writeFileSync(join(evidence,'exe-batch-'+name+'.png'),Buffer.from(data,'base64'))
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
  await run(`window.visible=id=>[...document.querySelectorAll('[data-testid="'+id+'"]')].filter(e=>e.getClientRects().length).at(-1)
    window.nativeEvents=[]
    chrome.webview.addEventListener('message',({data})=>{
      if(data.event==='execution_progress')nativeEvents.push({name:data.event,id:data.payload.execution_id,stage:data.payload.stage,current:data.payload.current})
      if(data.error)nativeEvents.push({name:'rejection',code:data.error.code})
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
    assert.equal(id,'settings')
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
  const items=['folder-Group_A','folder-Group_B']
  for(const [i,key] of items.entries()){
    await click('ai-attach')
    await ready('ai-attach-search')
    if(i===0)await checkFirstLayout()
    await click('ai-pick-'+key)
    await wait('!visible("ai-attach-search") && visible("ai-feed")?.dataset.attachments==="'+(i+1)+'"')
  }
  report.attachment_count=Number(await run('visible("ai-feed").dataset.attachments'))
  assert.equal(report.attachment_count,2)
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
      $owned=@(Get-CimInstance Win32_Process -Filter "Name='ConvertSample.exe' OR Name='ConvertWindow.exe' OR Name='ArkFlow.exe' OR Name='python.exe' OR Name='pythonw.exe' OR Name='msedgewebview2.exe'" |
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


const reg=join(profile,'Settings','tools.dat')
const data=join(root,'Data_Folder')
const bytes=path=>readFileSync(path)
const hash=path=>sha(bytes(path))
function native(mode,kind='normal',image='Sample',code=''){
  const args=['-NoProfile','-File',join(import.meta.dirname,'approve.ps1'),'-OwnerId',String(app.pid),
    '-ProfileId',id,'-Stage',stage,'-Mode',mode,'-Case',kind,'-Image',image]
  if(code)args.push('-CodeHash',sha(code))
  const approval=JSON.parse(execFileSync('powershell.exe',args,{windowsHide:true,encoding:'utf8',timeout:200000}))
  assert.equal(approval.before_runs,0)
  assert.equal(approval.before_state,'prepared')
  return approval.execution_id
}
async function register(kind,image,expected){
  console.log('표본 시험',image,kind)
  const old=existsSync(reg)?hash(reg):''
  await ready('tools-manage')
  await click('tools-manage')
  const eid=native('register',kind,image)
  await ready('tools-manage')
  const state=read(join(records,eid,'state.json'))
  assert.equal(state.state,expected?'success':'failed')
  assert.equal(existsSync(join(data,'output',eid)),false)
  assert.equal(existsSync(join(root,'.internal','staging',eid)),false)
  if(expected){
    await wait('!!visible("tool-convert_'+image+'_'+kind+'")')
    assert.notEqual(hash(reg),old)
    for(const value of ['ConvertSample.exe','SampleMath.dll','two words'])assert.ok(!bytes(reg).includes(value))
  }else{
    assert.equal(hash(reg),old)
    assert.equal(state.error_code,(kind==='wait'||kind==='two')?'LIMIT':'INVALID_OUTPUT')
  }
  assert.ok(lstatSync(marker).isFile())
  assert.equal(readFileSync(marker,'utf8'),id)
  report.registrations.push({kind,image,state:state.state,error:state.error_code})
}
async function settings(){
  report.registrations=[]
  await click('settings')
  await click('settings-tools')
  await wait('document.body.innerText.includes("검증한 도구")')
  await register('normal','Sample',true)
  await register('normal','Window',true)
  for(const bad of ['zero','two','invalid','ragged','wait'])await register(bad,'Sample',false)
  for(const good of ['cap','wall'])await register(good,'Sample',true)
  await screen('settings')
  for(const type of ['rawKeyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
  await wait('!document.querySelector(".modal")')
}
const selectCode=`import arkflow, csv, json
a,b = arkflow.inputs()
pairs = []
assert len(list(a.glob('*.csv'))) == len(list(b.glob('*.bin'))) == 60
for f in sorted(a.glob("*.csv")):
    with f.open() as stream:
        if next(csv.DictReader(stream))["Condition"] != "A":
            continue
    key = f.stem
    other = b / (key + ".bin")
    assert other.is_file()
    pairs.append(dict(pair_id=key, source=dict(input_id="src_01", path=f.name),
                      tool_input=dict(input_id="src_02", path=other.name)))
assert len(pairs) == 30
(arkflow.output_dir()/"selection.json").write_text(json.dumps(dict(schema=2,pairs=pairs)))
print("Selection",len(pairs))
`
const sumCode=`import arkflow, csv, json, hashlib
a,b = arkflow.inputs()
def values(path,column):
    m = json.loads((path/"manifest.json").read_text())
    assert m["schema"] == 2 and len(m["files"]) == 30
    result = {}
    for item in m["files"]:
        f = path / item["staged_name"]
        assert hashlib.sha256(f.read_bytes()).hexdigest() == item["source_sha256"]
        with f.open() as stream:
            result[item["pair_id"]] = int(next(csv.DictReader(stream))[column])
    return result
base = values(a,"Base")
derived = values(b,"sample")
assert sorted(base) == sorted(derived) and len(derived) == 30
total = sum(base[k]+derived[k] for k in base)
(arkflow.output_dir()/"summary.csv").write_bytes(("Total\\n%d\\n" % total).encode())
print(total)
`

const frame=(meta,code)=>'<arkflow_tool name="'+(code?'run_python':'run_local_tool')+'">\n<meta>'+
  JSON.stringify({...meta,explanation:'선택한 자료를 확인합니다.'})+'</meta>\n'+
  (code?'<code>\n'+code+'</code>\n':'')+'</arkflow_tool>'
async function preview(mode){
  const value=await copyPrompt({ready,click,run,wait,send,report},mode)
  assert.ok(value.length>0&&value.length<=240000)
  for(const needle of ['two words','SampleMath.dll','ConvertSample.exe','ConvertWindow.exe',profile])assert.ok(!value.includes(needle))
  return value
}
async function approve(code,kind='normal',expected='success'){
  await ready('ai-approve')
  const steps=await run('document.querySelectorAll("[data-testid=ai-execution]").length')
  assert.equal(await run('visible("ai-proposal").dataset.state'),'pending_approval')
  await click('ai-approve')
  const eid=native(code?'python':'batch',kind,'Sample',code)
  if(expected==='stopped'){
    await wait('nativeEvents.some(e=>e.id==='+JSON.stringify(eid)+'&&e.stage?.startsWith("15/30"))',60000)
    await click('ai-stop')
  }
  await wait('document.querySelectorAll("[data-testid=ai-execution]").length>'+steps+
    '&&["success","failed","stopped"].includes(visible("ai-execution")?.dataset.state)',105000)
  assert.equal(await run('visible("ai-execution").dataset.state'),expected)
  const state=read(join(records,eid,'state.json'))
  assert.equal(state.state,expected)
  assert.equal(existsSync(join(root,'.internal','staging',eid)),false)
  assert.ok(await run('nativeEvents.some(e=>e.id==='+JSON.stringify(eid)+')'))
  return state
}
async function flow(kind){
  console.log('선별 및 배치',kind)
  const resume=kind==='resume',normal=kind==='normal'||resume,tool=resume?'normal':kind
  if(report.flows.length){
    await click('ai-new')
    await click('ai-new-confirm')
    await wait('visible("ai-feed").dataset.attachments==="0"')
  }
  await attach()
  await enter('두 폴더에서 Condition A인 짝을 찾아 변환하고 합산해 주세요.')
  const prompt=await preview('full')
  assert.ok(prompt.includes('convert_Sample_'+tool)&&prompt.includes('Group_A')&&prompt.includes('Group_B'))
  await enter(frame({inputs:['src_01','src_02']},selectCode))
  const selection=await approve(selectCode)
  const file=join(data,'output',selection.execution_id,'selection.json')
  const pairs=read(file).pairs
  assert.equal(pairs.length,30)
  await resultReady({ready,run,click})
  const next=await preview('delta')
  const ref=JSON.parse(next.match(/<execution>(.*?)<\/execution>/s)[1]).selection_ref
  assert.match(ref,/^[a-f0-9-]{36}$/)
  await enter(frame({tool_id:'convert_Sample_'+tool,selection_ref:ref}))
  await wait('visible("ai-batch-counts")?.innerText.includes("남은 30개")')
  let batch=await approve('',tool,resume?'stopped':normal?'success':'failed')
  if(resume){
    const before=batch
    const ledger=join(records,before.batch_id,'batch.json')
    const keep=read(ledger).items
    assert.equal(keep.filter(row=>row.state==='success').length,14)
    assert.equal(keep[14].state,'stopped')
    assert.equal(readdirSync(join(data,'output',before.batch_id)).length,14)
    await screen('stopped')
    await click('ai-resume')
    await wait('visible("ai-batch-counts")?.innerText.includes("남은 16개")')
    batch=await approve('',kind)
    assert.equal(batch.batch_id,before.batch_id)
    assert.notEqual(batch.execution_id,before.execution_id)
    assert.notEqual(batch.proposal_id,before.proposal_id)
    const after=read(ledger).items
    assert.deepEqual(after.slice(0,14),keep.slice(0,14))
    assert.ok(after.slice(14).every(row=>row.execution_id===batch.execution_id))
    report.resumed={preserved:14,reapproved:16,stopped:before.execution_id,finished:batch.execution_id}
  }
  const bid=batch.batch_id
  assert.equal(batch.selection_sha256,hash(file))
  assert.equal(batch.source_execution_id,selection.execution_id)
  const journal=join(records,bid,'batch.json'), entries=read(journal).items
  assert.deepEqual(entries.map(x=>x.pair_id),pairs.map(x=>x.pair_id))
  for(const key of ['exe_path','ConvertSample','SampleMath','two words','input_0001',profile])
    assert.ok(!bytes(journal).includes(key))
  const complete=entries.filter(x=>x.state==='success')
  assert.equal(complete.length,normal?30:kind==='cap'?2:0)
  assert.equal(new Set(complete.map(x=>x.child_execution_id)).size,complete.length)
  let independently=0
  for(const [index,pair] of pairs.entries()){
    const key='P'+String(index+1).padStart(3,'0')
    assert.equal(pair.pair_id,key)
    const base=Number(bytes(join(data,'Group_A',key+'.csv')).toString().split('\n')[1].split(',')[1])
    const raw=bytes(join(data,'Group_B',key+'.bin')).toString()
    assert.equal(raw,index===14?'delay':String(index+1))
    const original=raw==='delay'?15:Number(raw)
    assert.equal(base,index+1)
    assert.equal(original,index+1)
    const result=join(data,'output',bid,key,'result.csv')
    if(index>=complete.length){assert.equal(existsSync(result),false);continue}
    assert.equal(bytes(result).toString(),'sample\n'+original*2+'\n')
    assert.equal(complete[index].sha256,hash(result))
    independently+=base+original*2
  }
  const event={kind,completed:complete.length,approvals:2,selection_sha256:hash(file),journal_sha256:hash(journal)}
  report.flows.push(event)
  if(!normal){
    assert.equal(batch.error_code,'LIMIT')
    event.error=batch.error_code
    return
  }
  await screen('complete')
  const generation=Number(await run('visible("ai-feed").dataset.generation'))
  await click('ai-connect-results')
  assert.equal(Number(await run('visible("ai-feed").dataset.generation')),generation)
  await click('ai-connect-confirm')
  const third=await preview('delta')
  assert.equal(Number(await run('visible("ai-feed").dataset.generation')),generation+1)
  const views=JSON.parse(third.match(/<views>(.*?)<\/views>/s)[1])
  assert.deepEqual(Object.values(views.inputs),['selected_source','converted_results'])
  assert.ok(third.includes('<representative>')&&third.includes('sample')&&third.includes('Base'))
  await enter(frame({inputs:Object.keys(views.inputs)},sumCode))
  const final=await approve(sumCode)
  const summary=join(data,'output',final.execution_id,'summary.csv')
  assert.equal(independently,1395)
  assert.equal(bytes(summary).toString(),'Total\n'+independently+'\n')
  assert.deepEqual(read(join(records,final.execution_id,'inputs.json')).map(row=>row.files.length),[31,31])
  Object.assign(event,{approvals:resume?4:3,independent_total:independently,summary_sha256:hash(summary),
    selection_execution:selection.execution_id,batch_execution:batch.execution_id,summary_execution:final.execution_id})
  await screen('summary')
}
// Prewarm이 실패해도 분석 환경 없이 단독 도구가 동작해야 한다. 합성 경로 한 곳만 막는다.
const home=join(profile,'Analysis')
mkdirSync(home,{recursive:true})
const marker=join(home,'environments')
writeFileSync(marker,id,{flag:'wx'})
try{
  await launch()
  await settings()
  assert.equal(realpathSync.native(marker).toLowerCase(),marker.toLowerCase())
  assert.equal(readFileSync(marker,'utf8'),id)
  renameSync(marker,join(home,'qa-'+id))
  assert.equal(existsSync(marker),false)
  report.no_environment_during_registration=true
  report.flows=[]
  for(const kind of ['normal','resume','cap','wall'])await flow(kind)
  await close()
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  writeFileSync(join(evidence,'batch-accept.json'),JSON.stringify(report,null,2)+'\n')
  console.log(report)
}catch(error){
  if(ws?.readyState===WebSocket.OPEN){
    await screen('diagnosis').catch(()=>{})
    console.log(id, await run("window.nativeEvents?.slice(-3)").catch(()=>null),await run('document.body.innerText.slice(-500)').catch(()=>null))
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
