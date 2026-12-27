// QA-01. 진단 HTML만 로컬 응답으로 제공하고 API는 실제 동적 포트에 연결한다.
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const m1b = process.argv.includes('--m1b')
const m1c = process.argv.includes('--m1c')
const mode = m1c?'m1c':m1b?'m1b':'m1a'
const qa = resolve('sandbox',mode)
const target = process.argv.includes('--into-m4') ? 'm4' : process.argv.includes('--into-m3') ? 'm3' : process.argv.includes('--into-m2') ? 'm2' : null
const current = process.argv.includes('--evidence-m5')
const app = resolve(current||m1b||m1c?'desktop/src/ArkFlow.Desktop':target?'sandbox/'+target+'/diagnostic/publish':'sandbox/m1a/publish')
const python = current||m1b||m1c ? resolve('sandbox/m1a/runtime/python.exe') : join(app,'runtime/python.exe')
const evidence = process.argv.includes('--evidence-m5') ? resolve('sandbox/v122/regression',mode,'evidence') : target ? resolve('sandbox',target,'regression',mode,'evidence') : !m1c && process.argv.includes('--into-m1c')
  ? resolve('sandbox', 'm1c', 'regression', mode, 'evidence') : join(qa, 'evidence')
mkdirSync(evidence, {recursive:true})
const dir = mkdtempSync(join(tmpdir(), 'ArkFlow-'+mode.toUpperCase()+'-'))
const exe = [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA]
  .map(base => join(base,'Google/Chrome/Application/chrome.exe')).find(existsSync)
assert(exe, 'Chrome이 필요합니다.')
const server = spawn(python,['-I','-B','-m','server','--data-root',dir],
  {cwd:current||m1b||m1c?resolve('.'):app,windowsHide:true,env:{...process.env,LOCALAPPDATA:dir}})
const nonce = randomBytes(32)
const stats = {externalHTTP:0,websockets:0,consoleErrors:0,exceptions:0,unexpectedLogs:0,expectedCorsBlocks:0}
const lines = createInterface({input:server.stdout})
let browser, socket, send
const bounded = (promise,ms) => Promise.race([promise,delay(ms,null,{ref:false}).then(()=>{throw Error('시험 시간 초과')})])
const trusted = 'https://arkflow.example'
const foreign = 'https://other.example'
// 자격 증명은 신뢰한 진단 페이지에만 전달하고 증빙에는 건수와 결과만 남긴다.
async function storageScenario(base, token) {
  async function call(method, path, status, body) {
    const headers = {Authorization: 'Bearer '+token}
    if (body) headers['Content-Type'] = 'application/json'
    if (method !== 'GET') headers['Idempotency-Key'] = crypto.randomUUID()
    const response = await fetch(base+path, {
      method, headers, body: JSON.stringify(body), credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(5000)
    })
    if (response.status !== status || response.headers.get('Cache-Control') !== 'no-store')
      throw Error('응답 계약 불일치')
    return status === 204 ? null : response.json()
  }
  const project = await call('POST','/projects',201,{name:'Sample'})
  const prefix = '/projects/'+project.id
  const folder = await call('POST',prefix+'/data/folders',201,{parent:'',name:'Group_A'})
  const {conversation_id,generation} = await call('POST',prefix+'/conversations',201)
  const conversations = '/conversations/'+conversation_id
  const scope = conversations+'/scope'
  const targets = [{kind:folder.kind,path:folder.path,entry_version:folder.entry_version}]
  const attach = expected_generation => ({expected_generation,targets,skill_id:null})
  const selected = await call('PUT',scope,200,attach(generation))
  const empty = await call('PUT',scope,200,{...attach(selected.generation),targets:[]})
  const conflict = await call('PUT',scope,409,attach(selected.generation))
  const next = await call('PUT',scope,200,attach(empty.generation))
  await call('DELETE',conversations,204,{generation:next.generation})
  const original = await call('GET','/storage',200)
  let usage = original
  const levels = []
  for (const percentage of [80,90,100]) {
    usage = await call('PUT','/storage',200,{expected_version:usage.version,
      limit_bytes:Math.floor(usage.used_bytes*100/percentage)})
    levels.push(usage.warning)
  }
  const blocked = await call('POST','/projects',507,{name:'Unavailable'})
  const projects = await call('GET','/projects',200)
  const restored = await call('PUT','/storage',200,{expected_version:usage.version,limit_bytes:original.limit_bytes})
  return {generation,first:selected.attachments[0].id,revoked:empty.attachments.length,
    stale:conflict.error.code,reissued:next.attachments[0].id,levels,
    blocked:blocked.error.code,projects:projects.items.length,recovered:restored.warning}
}

// Chrome의 실제 drop 이벤트와 실제 API를 연결한다. 네이티브 객체 판정은 별도 EXE 시험에서 수행한다.
async function dropScenario(evaluate, base, nativeToken) {
  const waitFor = async expression => {
    for(let n=0;n<100;n++) {
      if(await evaluate(expression)) return
      await delay(40)
    }
    throw Error('화면 대기 실패 '+expression)
  }
  const snapshot = async name => {
    const shot = await send('Page.captureScreenshot',{format:'png'})
    writeFileSync(join(evidence,'chrome-'+name+'.png'),Buffer.from(shot.data,'base64'))
  }
  const host = async (path, body) => {
    const headers = {Authorization:'Bearer '+nativeToken}
    if(body) Object.assign(headers,{'Idempotency-Key':crypto.randomUUID(),'Content-Type':'application/json'})
    const response = await fetch(base+path,{method:body?'POST':'GET',headers,body:JSON.stringify(body),
      redirect:'error',signal:AbortSignal.timeout(5000)})
    assert(response.ok, '네이티브 시험 요청 실패 '+response.status)
    return response.json()
  }
  const deliver = data => evaluate('window.deliver({data:'+JSON.stringify(data)+'})')
  const ready = () => waitFor('document.querySelector("#drop").getAttribute("aria-disabled")==="false"')
  const button = id => evaluate('document.getElementById('+JSON.stringify(id)+').click()')
  const status = () => evaluate('document.getElementById("status").textContent')
  const request = async () => {
    const message = await evaluate('window.sent.shift()')
    assert(message)
    assert.equal(message.v,1)
    assert.deepEqual(Object.keys(message.payload).sort(),['count','kinds','project_id','target','target_version'])
    assert.equal(message.payload.target,'')
    assert.match(message.payload.project_id,/^[a-f0-9-]{36}$/)
    assert.match(message.payload.target_version,/^[a-f0-9]{64}$/)
    return message
  }
  await button('create')
  await ready()
  await deliver({event:'window_state_changed',seq:1,payload:{state:'normal'}})
  assert.equal(await evaluate('document.body.dataset.window'),'normal')
  const inputs = join(dir,'Synthetic')
  mkdirSync(inputs)
  const first = join(inputs,'자료 A.txt'), second = join(inputs,'자료 B.txt')
  const content = Buffer.from('sample')
  for(const path of [first,second]) writeFileSync(path,content)
  const drag = async (files, where, highlight=false) => {
    const {x,y} = await evaluate('(()=>{const r=document.getElementById('+JSON.stringify(where)+
      ').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()')
    const dispatch = type => send('Input.dispatchDragEvent',{type,x,y,data:{items:[],files,dragOperationsMask:1}})
    await dispatch('dragEnter')
    await dispatch('dragOver')
    assert.equal(await evaluate('document.querySelector("#drop").hasAttribute("data-drag")'),where==='drop')
    if(highlight) await snapshot('highlight')
    await dispatch('drop')
    await delay(60)
    assert.equal(await evaluate('document.querySelector("#drop").hasAttribute("data-drag")'),false)
  }
  await drag([first],'heading')
  await evaluate(`(()=>{
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(["sample"],"synthetic.txt"))
    document.getElementById("drop").dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer}))
  })()`)
  assert.equal(await evaluate('window.sent.length'),0)
  const reserve = async message => {
    const {project_id,target,target_version,count,kinds}=message.payload
    assert.equal(message.command,'drop_import')
    assert.equal(await evaluate('window.receivedCount'),count)
    assert.deepEqual(kinds,Array(count).fill('file'))
    const entries=['자료 A.txt','자료 B.txt'].slice(0,count).map(path=>({kind:'file',path,size_bytes:content.length}))
    const {import_id} = await host('/projects/'+project_id+'/imports',{target,target_version,entries})
    assert.match(import_id,/^[0-9a-f-]{36}$/)
    return import_id
  }

  await drag([first],'drop',true)
  const one = await request()
  const job = await reserve(one)
  const progress = {request_id:one.request_id,import_id:job,done_bytes:2,total_bytes:content.length}
  await deliver({event:'import_progress',seq:2,payload:progress})
  assert.equal(await evaluate('document.getElementById("progress").value'),2)
  await snapshot('progress')
  await button('cancel')
  for(let n=0;n<50;n++) {
    if((await host('/imports/'+job)).state==='cancelling')break
    await delay(40)
  }
  assert.equal((await host('/imports/'+job)).state,'cancelling')
  const cancelled = await host('/imports/'+job+'/finish',{cancelled:true,items:[]})
  await deliver({request_id:one.request_id,ok:true,result:cancelled})
  await ready()
  assert.match(await status(),/복사 취소/)
  await snapshot('cancel')

  await drag([first,second],'drop')
  const two = await request()
  assert.equal(two.payload.count,2)
  const pair = await reserve(two)
  const stage=join(dir,'Workspace','projects',two.payload.project_id,'.internal','staging',pair)
  writeFileSync(join(stage,'자료 A.txt'),content,{flag:'wx'})
  const sha256 = createHash('sha256').update(content).digest('hex')
  const partial = await host('/imports/'+pair+'/finish',{cancelled:false,items:[
    {path:'자료 A.txt',sha256},{path:'자료 B.txt',error:'COPY_FAILED'}]})
  assert.equal(partial.state,'partial')
  await deliver({request_id:two.request_id,ok:true,result:partial})
  await ready()
  assert.match(await status(),/1개 복사됨/)
  assert.equal(await evaluate('document.getElementById("issues").textContent'),'자료 B.txt · 복사 실패')
  await snapshot('partial')

  const folder = join(inputs,'빈 폴더')
  mkdirSync(folder)
  for(const files of [[folder],[first,folder]]) {
    await drag(files,'drop')
    // 디렉터리 객체를 받을 수 없는 환경에서도 혼합 요청의 일부만 보내서는 안 된다.
    if(await evaluate('window.sent.length')) {
      const dropped = await request()
      assert.equal(dropped.command,'drop_import')
      assert.deepEqual(dropped.payload.kinds,files.length === 1 ? ['folder'] : ['file','folder'])
      assert.equal(await evaluate('window.receivedCount'),files.length)
      await deliver({request_id:dropped.request_id,ok:false,error:{code:'PICK_REQUIRED'}})
    }
    assert.match(await status(),/폴더 선택/)
    assert.equal(await evaluate('window.sent.length'),0)
  }
  await snapshot('picker')
  await button('pick-folder')
  const picker = await request()
  assert.equal(picker.command,'pick_import')
  assert.deepEqual(picker.payload.kinds,['folder'])
  assert.notEqual(picker.payload.target_version,two.payload.target_version)
  await deliver({request_id:one.request_id,ok:true,result:cancelled})
  assert.equal(await evaluate('document.getElementById("activity").hidden'),false)
  await deliver({request_id:picker.request_id,ok:false,error:{code:'CANCELLED'}})
  await ready()
  assert.match(await status(),/선택을 취소/)
  return {highlight:true,dropOutsideBlocked:true,syntheticDropBlocked:true,progressBytes:2,
    cancel:cancelled.state,partial:partial.state,picker:'folder',mixedHeld:true,staleReplyIgnored:true,
    nativeBridge:'실제 EXE에서 별도 검증',inputSha256:sha256}
}

async function run(){
  const nativeToken = randomBytes(32).toString('base64url')
  const handshake = once(lines,'line')
  server.stdin.write(JSON.stringify({v:1,nonce:nonce.toString('base64url'),host_token:nativeToken})+'\n')
  const [data] = await bounded(handshake,12000)
  const {ready,port,session_token,proof}=JSON.parse(data)
  assert.equal(ready,true)
  assert.equal(proof,createHmac('sha256',nonce).update('v1|'+port+'|'+session_token).digest('hex'))
  const api='http://127.0.0.1:'+port
  const chromeProfile=join(dir,'Browser')
  browser=spawn(exe, ['--user-data-dir='+chromeProfile,'--no-first-run','--no-default-browser-check',
      '--remote-debugging-port=0','--disable-background-networking','--disable-extensions','--no-proxy-server',
      '--disable-sync','--disable-component-update','--headless=new','--window-size=960,640',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank'],
      {windowsHide:true,stdio:'ignore'})
  const active=join(chromeProfile,'DevToolsActivePort')
  for(let i=0;i<120&&!existsSync(active);i++)await delay(100)
  const debug=Number(readFileSync(active,'utf8').split('\n')[0])
  const targets=await (await fetch('http://127.0.0.1:'+debug+'/json/list')).json()
  socket=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl)
  await once(socket,'open')
  let seq=0,badOrigin=false
  const rejected = new Map()
  const callbacks=new Map(),preflights=new Set(),badCodes=[]
  send=(method,params={})=>new Promise((ok,fail)=>{
    callbacks.set(++seq,{ok,fail})
    socket.send(JSON.stringify({id:seq,method,params}))
  })
  socket.addEventListener('message',({data})=>{
    const {id,result,error,method,params:p}=JSON.parse(data)
    if(id){
      const pending=callbacks.get(id)
      callbacks.delete(id)
      if(error)pending.fail(new Error(error.message))
      else pending.ok(result)
      return
    }
    if(method==='Fetch.requestPaused'){
      const url=new URL(p.request.url)
      const files={'/index.html':'text/html; charset=utf-8','/diagnostic.js':'text/javascript','/surface.css':'text/css'}
      if(url.origin===api){
        send('Fetch.continueRequest',{requestId:p.requestId})
      }else if([trusted,foreign].includes(url.origin)&&Object.hasOwn(files,url.pathname)){
        const body=readFileSync(join(app,'wwwroot',url.pathname.slice(1)))
        send('Fetch.fulfillRequest',{requestId:p.requestId,responseCode:200,body:body.toString('base64'),
              responseHeaders:[{name:'Content-Type',value:files[url.pathname]}]})
      }else if([trusted,foreign].includes(url.origin)&&url.pathname==='/favicon.ico'){
        send('Fetch.fulfillRequest',{requestId:p.requestId,responseCode:204})
      }else{
        stats.externalHTTP++
        send('Fetch.failRequest',{requestId:p.requestId,errorReason:'BlockedByClient'})
      }
    }
    if(method==='Network.requestWillBeSent'&&p.request.method==='OPTIONS')preflights.add(p.requestId)
    if(method==='Network.webSocketCreated')stats.websockets++
    if(method==='Runtime.exceptionThrown')stats.exceptions++
    if(method==='Runtime.consoleAPICalled'&&p.type==='error')stats.consoleErrors++
    if(method==='Network.responseReceived'&&p.response.url===api+'/api/v1/health'){
      if(!badOrigin&&p.response.status===200)stats.health=200
      if(badOrigin)badCodes.push(p.response.status)
    }
    if(m1b && method==='Network.responseReceived' && !badOrigin){
      const {url,status}=p.response
      if ((status===507 && url===api+'/api/v1/projects') ||
          (status===409 && url.startsWith(api+'/api/v1/conversations/') && url.endsWith('/scope'))) {
        rejected.set(url,status)
      }
    }
    if(method==='Network.responseReceivedExtraInfo'&&badOrigin)badCodes.push(p.statusCode)
    if(method==='Log.entryAdded'&&p.entry.level==='error'){
      const denied = p.entry.text.includes("from origin '"+foreign+"' has been blocked by CORS policy") &&
        p.entry.text.includes(api+'/api/v1/health')
      const failed = p.entry.source==='network' && p.entry.url===api+'/api/v1/health' && p.entry.text.includes('Failed to load resource')
      if(badOrigin && (denied || failed))stats.expectedCorsBlocks++
      else if(m1b && p.entry.source==='network' && rejected.has(p.entry.url) &&
              p.entry.text.includes('Failed to load resource') &&
              p.entry.text.includes(String(rejected.get(p.entry.url))))stats.expectedPolicyLogs++
      else {stats.unexpectedLogs++;console.error('브라우저 진단',p.entry.source,p.entry.text.slice(0,140))}
    }
  })
  for(const area of ['Network','Page','Runtime','Log'])await send(area+'.enable')
  stats.browser=(await send('Browser.getVersion')).product
  await send('Fetch.enable',{patterns:[{urlPattern:'https://*/*'},{urlPattern:'http://*/*',requestStage:'Request'}]})
  await send('Page.addScriptToEvaluateOnNewDocument',{source:
    `window.chrome=window.chrome||{}; window.sent=[];
    window.chrome.webview={
      addEventListener:(key,fn)=>{if(!window.diagnose)window.diagnose=fn;else window.deliver=fn},
      postMessage:value=>{if(typeof value==='string')window.receipt=value.split('.')[0];else window.sent.push(value)},
      postMessageWithAdditionalObjects:(value,objects)=>{
        if(!objects.every(o=>o instanceof File))throw Error()
        window.receivedCount=objects.length;window.sent.push(value)
      }
    }`})
  const evaluate=async expression=>{
    const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})
    if(r.exceptionDetails)throw Error('화면 검증 실패')
    return r.result.value
  }
  for(const origin of [trusted,foreign,trusted]){
    badOrigin=origin===foreign
    for(const name of ['local-network-access','loopback-network']){
      try{await send('Browser.setPermission',{permission:{name},setting:'granted',origin})}catch{}
    }
    await send('Page.navigate',{url:origin+'/index.html'})
    for(let i=0;i<100;i++){
      if(await evaluate("location.origin==="+JSON.stringify(origin)+"&&document.readyState==='complete'&&!!window.diagnose"))break
      await delay(50)
    }
    assert.equal(await evaluate('location.origin'),origin)
    const token = badOrigin ? randomBytes(32).toString('base64url') : session_token
    const receipt=await evaluate('window.diagnose({data:'+JSON.stringify({port,session_token:token,generation:randomBytes(16).toString('hex')})+'}).then(()=>window.receipt)')
    await delay(200)
    console.log(origin,receipt,stats,badCodes)
    if(!badOrigin){
      assert.equal(receipt,'ready')
      assert.equal(stats.health,200)
      if(stats.rejected===403)stats.recovered=true
      if(m1c && !stats.drop) stats.drop=await dropScenario(evaluate,api+'/api/v1',nativeToken)
      if(m1b && !stats.data) {
        stats.expectedPolicyLogs=0
        const args = JSON.stringify([api+'/api/v1',token])
        stats.data = await evaluate('('+storageScenario.toString()+')(...'+args+')')
        assert.deepEqual(stats.data,{generation:1,first:'src_01',revoked:0,stale:'STALE_SCOPE',
          reissued:'src_02',levels:[80,90,90],blocked:'QUOTA_EXCEEDED',projects:1,recovered:0})
        assert.deepEqual([...rejected.values()],[409,507])
        stats.policyResponses=[...rejected.values()]
        await delay(200)
      }
      const shot=await send('Page.captureScreenshot',{format:'png'})
      writeFileSync(join(evidence,'chrome-ready.png'),Buffer.from(shot.data,'base64'))
    }else{
      assert.equal(receipt,'unavailable')
      assert(badCodes.includes(403))
      stats.rejected=403
    }
  }
  stats.preflights=preflights.size
  for(const key of ['externalHTTP','websockets','consoleErrors','exceptions','unexpectedLogs'])assert.equal(stats[key],0)
  assert(stats.preflights>=2)
  assert(stats.recovered)
  writeFileSync(join(evidence,'chrome.json'),JSON.stringify(stats,null,2)+'\n')
}
try{
  await bounded(run(),45000)
}finally{
  if(send&&socket.readyState===1)await bounded(send('Browser.close'),2000).catch(()=>{})
  if(socket)socket.close()
  if(browser&&browser.exitCode===null)await bounded(once(browser,'exit'),3000).catch(()=>browser.kill())
  server.stdin.end()
  if(server.exitCode===null)await bounded(once(server,'exit'),4000).catch(()=>server.kill())
  lines.close()
}
