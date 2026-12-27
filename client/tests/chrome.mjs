import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import {extname} from 'node:path'

export async function chrome(test,expectError){
const root=resolve('..'),evidence=process.env.ARKFLOW_EVIDENCE??join(root,'sandbox/v122/evidence')
const python=join(root,'sandbox/m1a/runtime/python.exe')
const app=resolve(process.env.ARKFLOW_SHEET_BUILD==='1'?'../sandbox/m2/sheet-dist':'dist')
mkdirSync(evidence, {recursive:true})
const dir = mkdtempSync(join(tmpdir(), 'ArkFlow-'+'M4'+'-'))
const exe = [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA]
  .map(base => join(base,'Google/Chrome/Application/chrome.exe')).find(existsSync)
assert(exe, 'Chrome이 필요합니다.')
const server = spawn(python,['-I','-B','-m','server','--data-root',dir],
  {cwd:root,windowsHide:true,env:{...process.env,LOCALAPPDATA:dir}})
const nonce = randomBytes(32)
const stats = {externalHTTP:0,websockets:0,consoleErrors:0,exceptions:0,unexpectedLogs:0,expectedCorsBlocks:0}
const lines = createInterface({input:server.stdout})
let browser, socket, send
const bounded = (promise,ms) => Promise.race([promise,delay(ms,null,{ref:false}).then(()=>{throw Error('시험 시간 초과')})])
const trusted = 'https://arkflow.example'
try {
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

  let seq=0
  const callbacks=new Map()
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
      const u=new URL(p.request.url),requestId=p.requestId
      if(u.origin===api)send('Fetch.continueRequest',{requestId})
      else if(u.origin===trusted&&/^\/[\w./-]+$/.test(u.pathname)&&existsSync(join(app,u.pathname))){
        const type={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8'}[extname(u.pathname)]
        send('Fetch.fulfillRequest',{requestId,responseCode:200,body:readFileSync(join(app,u.pathname)).toString('base64'),responseHeaders:[{name:'Content-Type',value:type||'application/octet-stream'}]})
      }else{
        stats.externalHTTP++
        console.error('외부 요청',u.origin)
        send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'})
      }
    }
    if(method==='Network.webSocketCreated')stats.websockets++
    if(method==='Runtime.exceptionThrown'){stats.exceptions++; console.error(p.exceptionDetails.exception?.description?.slice(0,1700))}
    if(method==='Runtime.consoleAPICalled'&&p.type==='error'){
      const text=p.args.map(a=>a.description||a.value).join(' ')
      if(expectError?.(text))stats.expectedErrors=(stats.expectedErrors??0)+1
      else {stats.consoleErrors++;console.error(text.slice(0,240))}
    }
    if(method==='Log.entryAdded'&&p.entry.level==='error'){stats.unexpectedLogs++;console.error(p.entry.text.slice(0,160))}
    if(method==='Page.javascriptDialogOpening'){stats.dialogs=(stats.dialogs??0)+1;send('Page.handleJavaScriptDialog',{accept:false})}
  })
  for(const area of ['Network','Page','Runtime','Log'])await send(area+'.enable')
  stats.browser=(await send('Browser.getVersion')).product
  await send('Fetch.enable',{patterns:[{urlPattern:'https://*/*'},{urlPattern:'http://*/*'}]})
  for(const name of ['local-network-access','loopback-network']){
    try{await send('Browser.setPermission',{permission:{name},setting:'granted',origin:trusted})}catch{}
  }
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`
    window.chrome=window.chrome||{};window.sent=[]
    window.chrome.webview={
      addEventListener:(key,fn)=>{window.deliver=fn},
      postMessage:value=>{
        if(typeof value==='string'){window.receipt=value.split('.')[0];return}
        window.sent.push(value)
        if(value.command==='storage_location')setTimeout(()=>window.deliver({data:{request_id:value.request_id,ok:true,result:{data_root:'시험 작업공간'}}}),0)
      }
    }
    window.qa=s=>document.querySelector(s)
    window.by=id=>qa('[data-testid="'+id+'"]')
    window.setField=(el,text)=>{
      const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto,'value').set.call(el,text)
      el.dispatchEvent(new Event('input',{bubbles:true}))
    }
  `})
  const evaluate=async expression=>{
    const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})
    if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description?.slice(0,220)||'화면 검증 실패')
    return r.result.value
  }
  const wait=async (expr,ms=15000)=>{
    const end=Date.now()+ms
    while(Date.now()<end){
      if(await evaluate('Boolean('+expr+')'))return
      await delay(65)
    }
    throw Error(expr+' 대기 초과 '+await evaluate('document.body.innerText.slice(0,350)'))
  }
  const click=async id=>{await wait('by('+JSON.stringify(id)+')'); await evaluate('by('+JSON.stringify(id)+').click()');await delay(90)}
  const key=async(key,modifiers=0,code=key.length===1?'Key'+key.toUpperCase():key)=>{
    for(const type of ['rawKeyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key,code,modifiers,windowsVirtualKeyCode:({Escape:27,Enter:13,Tab:9,Backspace:8})[key]??key.toUpperCase().charCodeAt(0)})
    await delay(80)
  }
  const size=async(width,height)=>{await send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});await delay(230)}
  const shot=async name=>{
    await evaluate('document.fonts.ready.then(()=>true)')
    writeFileSync(join(evidence,name+'.png'),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'))
  }
  const load=async()=>{
    await send('Page.navigate',{url:trusted+'/index.html'})
    await delay(200)
    await wait('window.deliver')
    await evaluate('deliver({data:'+JSON.stringify({generation:randomBytes(16).toString('hex'),session_token,port})+'})')
    await wait("window.receipt==='ready'")
  }
  await size(1440,900)
  await load()
  // UI에서 새로 만들지 않는 이전 버전 문서도 실제 서버 계약을 거쳐 준비한다.
  const fixture=async(method,path,body)=>{
    const response=await fetch(api+'/api/v1/'+path,{method,redirect:'error',
      headers:{Origin:trusted,Authorization:'Bearer '+session_token,'Idempotency-Key':crypto.randomUUID(),
        'Content-Type':'application/json'},body:JSON.stringify(body)})
    assert(response.ok,method+' '+path+' '+response.status)
    return response.json()
  }
  try{await test({wait,click,key,send,shot,size,evaluate,load,stats,evidence,delay,dir,nativeToken,api,fixture})}
  catch(e){await shot('debug');throw e}
  for(const field of ['externalHTTP','websockets','exceptions','unexpectedLogs','consoleErrors','dialogs'])assert.equal(stats[field]??0,0,field)
  return stats
}finally{
  if(socket?.readyState===1){await bounded(send('Browser.close'),1200).catch(()=>{});socket.close()}
  if(browser&&browser.exitCode===null)await bounded(once(browser,'exit'),4000).catch(()=>browser.kill())
  server.stdin.end()
  if(server.exitCode===null)await bounded(once(server,'exit'),4000).catch(()=>server.kill())
}
}
