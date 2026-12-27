// HST-02 · EDT-02. 실제 게시물과 합성 프로필만 열고 편집기의 포커스와 종료 전후 SQLite를 확인한다.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

const stage=process.argv.includes('--v122')?'v122':process.argv.includes('--into-m4')?'m4':process.argv.includes('--into-m3')?'m3':'m2'
const base=resolve(import.meta.dirname,'../../../sandbox',stage)
const out=join(base,'publish'), evidence=join(base,'evidence')
const executable=join(out,'ArkFlow.exe')
for(const sub of ['profiles','evidence'])mkdirSync(join(base,sub),{recursive:true})
const profile=join(base,'profiles',randomUUID())
mkdirSync(profile)
const image=join(profile,'Sample.png')
const report={
  exe_sha256:createHash('sha256').update(readFileSync(executable)).digest('hex'),
  host_sha256:createHash('sha256').update(readFileSync(join(out,'ArkFlow.dll'))).digest('hex'),
  backend:JSON.parse(readFileSync(resolve(base,'../../version.json'),'utf8')).version, launches:0, network:{external:0,ws:0,errors:0,exceptions:0}, checks:{},
}
const home='https://arkflow.example/index.html'
let app,ws,channel,exited,route
const limit=async(fn,name,ms=14000)=>{
  const until=Date.now()+ms
  while(Date.now()<until){
    if(app && app.exitCode!==null)throw Error('작업대 조기 종료 '+app.exitCode)
    const v=await fn()
    if(v)return v
    await sleep(55)
  }
  throw Error(name+' 시간 초과')
}
async function launch(){
  report.launches++
  const user=join(profile,'WebView2')
  const flags='--remote-debugging-port=0 --disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'
  app=spawn(executable,['--sandbox',profile],{cwd:out,stdio:'ignore',env:{...process.env,LOCALAPPDATA:profile,
    WEBVIEW2_USER_DATA_FOLDER:user,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:flags}})
  exited=once(app,'exit')
  const target=await limit(async()=>{
    try{
      const port=Number(readFileSync(join(user,'EBWebView','DevToolsActivePort'),'utf8').split('\n')[0])
      if(!(port>0 && port<65536))return
      const tabs=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(800)})).json()
      const tab=tabs.find(t=>t.type==='page'&&t.url===home)
      if(tab&&tab.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:'+port+'/'))return tab
    }catch{}
  },'게시 WebView2 기동',25000)
  ws=new WebSocket(target.webSocketDebuggerUrl)
  await once(ws,'open')
  const callbacks=new Map()
  let seq=0
  channel=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++seq
    callbacks.set(id,{resolve,reject})
    ws.send(JSON.stringify({id,method,params}))
  })
  ws.addEventListener('message',({data})=>{
    const {id,result,error,method,params}=JSON.parse(data)
    const cb=callbacks.get(id)
    if(cb){
      callbacks.delete(id)
      if(error)cb.reject(Error(error.message))
      else cb.resolve(result)
    }
    const stats=report.network
    if(method==='Network.requestWillBeSent'){
      const url=new URL(params.request.url)
      if(['http:','https:'].includes(url.protocol)&&url.origin!=='https://arkflow.example'
         &&url.hostname!=='127.0.0.1')stats.external++
    }
    if(method==='Network.webSocketCreated')stats.ws++
    if(method==='Runtime.consoleAPICalled'&&params.type==='error')stats.errors++
    if(method==='Runtime.exceptionThrown'){
      stats.exceptions++
      console.error('예외',report.launches,params.exceptionDetails.exception?.description?.slice(0,900)??params.exceptionDetails.text)
    }
    if(method==='Fetch.requestPaused')void route(params)
  })
  ws.addEventListener('close',()=>{
    callbacks.forEach(cb=>cb.reject(Error('웹 화면 종료')))
    callbacks.clear()
  })
  for(const name of ['Network','Runtime','Page'])await channel(name+'.enable')
  await wait('document.body?.dataset.state==="ready"',20000)
  await run(`window.visible=id=>[...document.querySelectorAll('[data-testid="'+id+'"]')].find(e=>e.getClientRects().length);
    window.eventsSeen=[];
    chrome.webview.addEventListener('message',({data})=>{
      if (data.event) eventsSeen.push([data.event,data.payload.request_id,performance.now()])
    });true`)
  report.browser=await run('navigator.userAgent.match(/Edg[/][0-9.]+/)?.[0]||navigator.userAgent.match(/Chrome[/][0-9.]+/)[0]')
  await ready('win-close')
  console.log('작업대 기동',report.launches)
}
async function run(expression){
  const res=await channel('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})
  if(res.exceptionDetails)throw Error(res.exceptionDetails.exception?.description?.slice(0,600)??res.exceptionDetails.text)
  return res.result.value
}
const wait=(expr,ms)=>limit(()=>run(expr),expr,ms)
const pick=id=>'visible('+JSON.stringify(id)+')'
const ready=id=>wait('!!'+pick(id)+'&&!'+pick(id)+'.disabled')
const position=async(expr)=>{
  const rect=await run('(()=>{const r=('+expr+')?.getBoundingClientRect();return r&&{x:r.x+r.width/2,y:r.y+r.height/2}})()')
  assert.ok(rect,expr)
  return rect
}
const clickAt=async({x,y},count=1)=>{
  await channel('Input.dispatchMouseEvent',{type:'mouseMoved',x,y})
  for(const type of ['mousePressed','mouseReleased'])await channel('Input.dispatchMouseEvent',
    {type,x,y,button:'left',clickCount:count})
}
async function click(id){
  await ready(id)
  await clickAt(await position(pick(id)))
}
async function text(id,value){
  await ready(id)
  await run(pick(id)+'.focus();'+pick(id)+'.select();true')
  await channel('Input.insertText',{text:value})
  await wait(pick(id)+'.value==='+JSON.stringify(value))
}
async function key(key,code=key,vk=13,text=''){
  for(const type of ['keyDown','keyUp'])await channel('Input.dispatchKeyEvent',{
    type,key,code,windowsVirtualKeyCode:vk,nativeVirtualKeyCode:vk,
    ...(type==='keyDown'&&text?{text,unmodifiedText:text}:{})})
}
async function screenshot(name){
  const {data}=await channel('Page.captureScreenshot',{format:'png'})
  writeFileSync(join(evidence,'desktop-'+name+'.png'),Buffer.from(data,'base64'))
}
function closeHandle(){
  execFileSync('powershell.exe',['-NoProfile','-Command',
    '$p=Get-Process -Id '+app.pid+';if($p.ProcessName -ne "ArkFlow" -or !$p.CloseMainWindow()){exit 1}'],
    {windowsHide:true})
}
async function shutdown(viaButton=false,timeout=23000){
  if(viaButton)await click('win-close')
  else closeHandle()
  await limit(()=>app.exitCode!==null,'종료 저장',timeout).catch(e=>{
    if(app.exitCode!==0)throw e
  })
  assert.equal((await exited)[0],0)
  ws.close()
  app=null
}
function checkDatabase(){
  const python=join(out,'runtime','python.exe')
  const db=join(profile,'Workspace','arkflow.sqlite3')
  return JSON.parse(execFileSync(python,['-I','-B','-c',`
import json,sqlite3,sys
from pathlib import Path
conn=sqlite3.connect(Path(sys.argv[1]).as_uri()+"?mode=ro",uri=True)
assert conn.execute("pragma integrity_check").fetchone()==("ok",)
assert not conn.execute("pragma foreign_key_check").fetchall()
rows={name:dict(id=key,version=ver,body=json.loads(data)) for key,name,ver,data in conn.execute("select id,name,version,body_json from documents where deleted_at is null")}
print(json.dumps(rows))
`,db],{encoding:'utf8',windowsHide:true}))
}
async function name(value){
  await text('name-input',value)
  await click('name-confirm')
  await wait('!visible("name-input")')
}
async function create(kind,value){
  await click('new-document')
  await click('new-'+kind)
  await name(value)
  await ready(kind==='sheet'?'sheet-address':'memo-input')
}
async function open(doc,id){
  await click('tree-'+doc.id)
  await ready(id)
}
const same=(doc,version)=>assert.equal(doc.version,version)
function cell(doc){
  const book=doc.body.workbook
  return book.sheets[book.sheetOrder[0]].cellData?.[0]?.[0]
}
async function enterCell(){
  await wait('[...document.querySelectorAll(".univer-host canvas")].some(c=>c.offsetHeight>100)')
  await sleep(600)
  const rect=await run(`(()=>{const h=[...document.querySelectorAll('.univer-host')].find(c=>c.offsetHeight>100)
    const r=h.getBoundingClientRect();return {x:r.x+84,y:r.y+42}})()`)
  await clickAt(rect)
  await sleep(160)
  await clickAt(rect,2)
  await sleep(240)
  await channel('Input.insertText',{text:'17385'})
  // 입력 중인 숫자는 시트 캔버스에만 보인다. 수식 입력줄에 반영되기 전에 닫아 저장 결과로 판정한다.
  await sleep(160)
  assert.equal(await run('visible("sheet-value").value'), '')
  await screenshot('cell-in-progress')
}
async function upload(){
  const file=await run(`(()=>{const c=document.createElement('canvas');c.width=144;c.height=66;const p=c.getContext('2d')
    p.fillStyle='#4f46e5';p.fillRect(0,0,c.width,c.height);p.fillStyle='#fff';p.font='18px Segoe UI'
    p.fillText('Sample 17',25,40);return c.toDataURL().split(',')[1]})()`)
  const png=Buffer.from(file,'base64')
  writeFileSync(image,png)
  report.png_sha256=createHash('sha256').update(png).digest('hex')
  const {result}=await channel('Runtime.evaluate',{expression:`visible('sheet-address').closest('.sh-shell').querySelector('[data-testid=sheet-image-input]')`})
  await channel('DOM.setFileInputFiles',{objectId:result.objectId,files:[image]})
}
// 정상 실행 외에 네트워크 지연, 업로드 실패, 뒤늦은 종료 응답을 한 건씩 주입한다.
async function fileCase(){
  await launch()
  await ready('new-project')
  await sleep(350)
  await click('new-project')
  await name('Sample')
  report.checks.frame=JSON.parse(execFileSync('powershell.exe',
    ['-NoProfile','-File',join(import.meta.dirname,'frame.ps1'),String(app.pid),stage],{encoding:'utf8',windowsHide:true}))
  assert.deepEqual(report.checks.frame.hit.sort((a,b)=>a-b),[10,11,12,13,14,15,16,17])
  await click('win-maximize')
  await wait('visible("win-maximize").getAttribute("aria-label")==="복원"')
  await sleep(250)
  await screenshot('maximized')
  await click('win-maximize')
  await wait('visible("win-maximize").getAttribute("aria-label")==="최대화"')
  await sleep(250)
  await create('memo','Clean')
  await create('memo','Note')
  await text('memo-input','Sample 17')
  await create('sheet','Grid')
  await enterCell()
  await shutdown()
  const docs=checkDatabase()
  same(docs.Clean,1); same(docs.Grid,2); same(docs.Note,2)
  assert.equal(docs.Note.body.text,'Sample 17')
  const found=cell(docs.Grid)
  assert.equal(String(found?.v??found?.p?.body?.dataStream?.trim()),'17385')
  report.checks.pre_enter={cell:'A1',value:'17385',version_delta:1,hidden_memo_delta:1,clean_memo_delta:0}
  console.log('셀·숨은 메모 +1, 깨끗한 탭 +0')
  return docs
}

async function imageCase(docs){
  await launch()
  await open(docs.Note,'memo-input')
  assert.equal(await run('visible("memo-input").value'),'Sample 17')
  await open(docs.Grid,'sheet-address')
  await wait('visible("sheet-value").value==="17385"')
  let delayed=0
  route=async({requestId,request})=>{
    if(request.method==='POST'){
      delayed++
      await sleep(1200)
    }
    await channel('Fetch.continueRequest',{requestId})
  }
  await channel('Fetch.enable',{patterns:[{urlPattern:'*/documents/*/attachments',requestStage:'Request'}]})
  await upload()
  const start=Date.now()
  await shutdown(true)
  const elapsed=Date.now()-start
  assert.equal(delayed,1)
  assert.ok(elapsed>=900)
  const next=checkDatabase()
  same(next.Grid,3);same(next.Note,2);same(next.Clean,1)
  const [id]=next.Grid.body.attachment_ids
  assert.ok(id)
  assert.equal(next.Grid.body.workbook.images[0].attachment_id,id)
  assert.equal(createHash('sha256').update(readFileSync(join(profile,'Workspace','objects',docs.Grid.id,report.png_sha256))).digest('hex'),report.png_sha256)
  report.checks.image_on_close={delay_ms:1200,elapsed_ms:elapsed,version_delta:1,object_verified:true}
  console.log('이미지 업로드 직후 닫기, 다시 열린 워크북 해시 검증')
  return next
}

async function errorCase(docs){
  await launch()
  await open(docs.Grid,'sheet-address')
  await wait('visible("sheet-image")?.naturalWidth===144')
  await wait('[...document.querySelectorAll(".univer-host canvas")].some(c=>c.offsetHeight>100)')
  await sleep(950)
  await screenshot('restored')
  async function address(addr){
    await text('sheet-address',addr)
    await key('Enter')
    await wait('visible("sheet-address").value==='+JSON.stringify(addr.split(':')[0]))
    await sleep(150)
  }
  await address('C4')
  await text('sheet-value','Sample 17')
  await key('Enter')
  await address('C4:E5')
  for(const command of ['merge','horizontal-center']){
    await click('format-'+command)
    await wait('visible("format-'+command+'").getAttribute("aria-pressed")==="true"')
  }
  await screenshot('format')
  await address('A1')
  await wait('visible("sheet-value").value==="17385"')
  await click('more')
  await click('export-xlsx')
  await sleep(900)
  const exported=execFileSync('powershell.exe',['-NoProfile','-File',join(import.meta.dirname,'export.ps1'),String(app.pid),stage],{encoding:'utf8',windowsHide:true,timeout:22000}).trim()
  assert.match(exported,/^export-[0-9a-f]{32}\.xlsx$/)
  const bytes=readFileSync(join(evidence,exported))
  assert.equal(bytes.readUint32LE(),0x04034b50)
  execFileSync(join(out,'runtime','python.exe'),['-I','-B','-c',`
import zipfile,sys
with zipfile.ZipFile(sys.argv[1]) as f:
    assert f.testzip() is None
    from xml.etree import ElementTree as ET
    sheet = ET.fromstring(f.read("xl/worksheets/sheet1.xml"))
    assert b"17385" in f.read("xl/worksheets/sheet1.xml")
    assert sheet.find(".//{*}mergeCell[@ref='C4:E5']") is not None
    index = int(sheet.find(".//{*}c[@r='C4']").attrib["s"])
    styles = ET.fromstring(f.read("xl/styles.xml")).find("{*}cellXfs")
    assert styles[index].find("{*}alignment").attrib["horizontal"] == "center"
    assert any(n.startswith("xl/media/") for n in f.namelist())
`,join(evidence,exported)],{windowsHide:true})
  report.checks.toolbar={merged:'C4:E5',horizontal:'center',verified_in_xlsx:true}
  report.checks.xlsx={file:exported,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
  console.log('네이티브 저장 경로 선택 후 통합 문서 내보내기')
  const cancelled='eventsSeen.some(([name])=>name==="close_cancelled")'
  let failed=0
  route=async({requestId,request})=>{
    if(request.method==='POST'){
      failed++
      await sleep(400)
      await channel('Fetch.failRequest',{requestId,errorReason:'Failed'})
    }else await channel('Fetch.continueRequest',{requestId})
  }
  await channel('Fetch.enable',{patterns:[{urlPattern:'*/documents/*/attachments',requestStage:'Request'}]})
  await upload()
  await click('win-close')
  await wait(cancelled)
  await wait('document.body.innerText.includes("이미지 다시 올리기")&&!document.querySelector(".af-busy")')
  assert.equal(failed,1)
  await channel('Fetch.disable')
  await text('sheet-value','17890')
  await screenshot('upload-blocked')
  await clickAt(await position('[...document.querySelectorAll("button")].find(b=>b.textContent.includes("이미지 다시 올리기"))'))
  await wait('!document.body.innerText.includes("이미지 다시 올리기")')
  await shutdown()
  const next=checkDatabase()
  same(next.Grid,4);same(next.Note,2)
  assert.equal(String(cell(next.Grid)?.v),'17890')
  report.checks.failure={close_prevented:true,input_recovered:true,retry_delta:1}
  console.log('업로드 실패 시 종료 차단, 입력·재시도 저장')
  return next
}

async function timeoutCase(docs){
  await launch()
  await open(docs.Note,'memo-input')
  await text('memo-input','Sample 29')
  await run(`(()=>{
    const web=chrome.webview,post=web.postMessage.bind(web)
    Object.defineProperty(web,"postMessage",{configurable:true,value(m){
      if(m?.command==='close_result'&&m.payload.canClose&&!window.delayed){
        window.delayed=m
        return
      }
      post(m)
    }})
    web.addEventListener('message',({data})=>{
      if(data.request_id&&data.request_id===window.delayed?.request_id)
        window.late=data.error?.code||"accepted"
    })
  })()`)
  await click('win-close')
  await wait('!!window.delayed')
  await wait('eventsSeen.some(([name])=>name==="close_cancelled")&&!document.querySelector(".af-busy")',18000)
  const elapsed=await run(`eventsSeen.find(a=>a[0]==='close_cancelled')[2]-eventsSeen.find(a=>a[0]==='prepare_close')[2]`)
  assert.ok(elapsed>14700 && elapsed<18000)
  await run('chrome.webview.postMessage(window.delayed)')
  await wait('window.late==="STALE_REQUEST"')
  await text('memo-input','Sample 31')
  await screenshot('timeout-recovered')
  await shutdown(true)
  const next=checkDatabase()
  same(next.Note,4);same(next.Clean,1);same(next.Grid,4)
  assert.equal(next.Note.body.text,'Sample 31')
  report.checks.timeout={elapsed_ms:Math.round(elapsed),stale_reply_rejected:true,input_recovered:true}
  console.log('15초 시간 제한과 늦은 응답 거절, 이어 쓰기')
}

try{
  const docs=await fileCase()
  const next=await imageCase(docs)
  const last=await errorCase(next)
  await timeoutCase(last)
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  writeFileSync(join(evidence,'desktop-accept.json'),JSON.stringify(report,null,2)+'\n')
  console.log(report)
}catch(e){
  if(ws?.readyState===WebSocket.OPEN){
    console.log(await run(`JSON.stringify({body:document.body.innerText.slice(0,700),active:document.activeElement.tagName,events:eventsSeen.map(x=>x[0])})`).catch(()=>null))
    await screenshot('diagnosis').catch(()=>{})
  }
  throw e
}finally{
  ws?.close()
  if(app && app.exitCode===null){
    try{closeHandle()}catch{}
    await Promise.race([exited,sleep(3200)])
    if(app.exitCode===null)app.kill()
  }
}
