// S1~S3 · 게시된 창에서 좌표·키 입력과 렌더 결과, 실제 저장 내용을 함께 대조한다.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,readFileSync,writeFileSync,realpathSync,existsSync,statSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {setTimeout as poll} from 'node:timers/promises'

const base=resolve(import.meta.dirname,'../../../sandbox/v122')
const candidate=process.argv.includes('--candidate')
const out=join(base,candidate?'candidate':'publish')
const evidence=join(base,candidate?'candidate-evidence':'evidence')
const executable=join(out,'ArkFlow.exe')
const parent=candidate?join(base,'old','sandbox','m2','profiles'):join(base,'profiles')
for(const folder of [base,out,evidence,parent]){
  if(folder===evidence||folder===parent)mkdirSync(folder,{recursive:true})
  assert.equal(realpathSync.native(folder).toLowerCase(),folder.toLowerCase())
}
const profile=join(parent,randomUUID())
mkdirSync(profile)
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
const report={candidate,exe_sha256:sha(executable),host_sha256:sha(join(out,'ArkFlow.dll')),
  network:{external:0,ws:0,errors:0,exceptions:0}, launches:0,expectedErrors:0,checks:{}}
const home='https://arkflow.example/index.html'
let app,ws,channel,exited
const limit=async(fn,name,ms=14000)=>{
  const until=Date.now()+ms
  while(Date.now()<until){
    if(app && app.exitCode!==null)throw Error('작업대 조기 종료 '+app.exitCode)
    const v=await fn()
    if(v)return v
    await poll(40)
  }
  throw Error(name+' 시간 초과')
}
async function launch(expectError){
  report.launches++
  const user=join(profile,'WebView2')
  const endpoint=join(user,'EBWebView','DevToolsActivePort')
  const previous=existsSync(endpoint)?statSync(endpoint).mtimeMs:0
  const flags='--remote-debugging-port=0 --disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'
  app=spawn(executable,['--sandbox',profile],{cwd:out,stdio:'ignore',env:{...process.env,LOCALAPPDATA:profile,
    WEBVIEW2_USER_DATA_FOLDER:user,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:flags}})
  exited=once(app,'exit')
  const target=await limit(async()=>{
    try{
      if(statSync(endpoint,{throwIfNoEntry:false})?.mtimeMs<=previous)return
      const port=Number(readFileSync(endpoint,'utf8').split('\n')[0])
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
    if(method==='Runtime.consoleAPICalled'&&params.type==='error'){
      const text=params.args.map(a=>a.description??a.value).join(' ')
      if(expectError?.(text))report.expectedErrors++
      else {stats.errors++;console.error('콘솔',text.slice(0,500))}
    }
    if(method==='Runtime.exceptionThrown'){
      stats.exceptions++
      console.error('예외',report.launches,params.exceptionDetails.exception?.description?.slice(0,900)??params.exceptionDetails.text)
    }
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

const send=(method,params)=>channel(method,params)
const frames=(n=2)=>run("new Promise(resolve=>{let n="+n+";function frame(){if(!--n)resolve(true);else requestAnimationFrame(frame)};requestAnimationFrame(frame)})")
const center=async expr=>limit(()=>run(`(async()=>{
  const el=${expr}
  if(!el)return null
  const first=el.getBoundingClientRect()
  for(let i=0;i<2;i++){
    await new Promise(requestAnimationFrame)
    const r=el.getBoundingClientRect()
    if(!el.isConnected||!r.width||!r.height||r.x!==first.x||r.y!==first.y||
       r.width!==first.width||r.height!==first.height)return null
  }
  const x=first.x+first.width/2,y=first.y+first.height/2
  return el.contains(document.elementFromPoint(x,y))?{x,y}:null
})()`),'클릭 위치 '+expr)
const mouse=async({x,y},button='left')=>{
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y})
  for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',
    {type,x,y,button,clickCount:1})
}
async function click(id){
  await ready(id)
  await mouse(await center(pick(id)))
}
async function text(id,value){
  await ready(id)
  await run(pick(id)+'.focus();'+pick(id)+'.select();true')
  await channel('Input.insertText',{text:value})
  await wait(pick(id)+'.value==='+JSON.stringify(value))
}
async function key(key,code=key,vk=13,text='',modifiers=0){
  for(const type of ['keyDown','keyUp'])await channel('Input.dispatchKeyEvent',{
    type,key,code,modifiers,windowsVirtualKeyCode:vk,nativeVirtualKeyCode:vk,
    ...(type==='keyDown'&&text?{text,unmodifiedText:text}:{})})
}
async function screenshot(name){
  const {data}=await channel('Page.captureScreenshot',{format:'png'})
  writeFileSync(join(evidence,'sheet-'+name+'.png'),Buffer.from(data,'base64'))
}
function closeHandle(){
  execFileSync('powershell.exe',['-NoProfile','-Command',
    '$p=Get-Process -Id '+app.pid+';if($p.ProcessName -ne "ArkFlow" -or !$p.CloseMainWindow()){exit 1}'],
    {windowsHide:true})
}
async function shutdown(viaButton=false,timeout=23000){
  if(viaButton)await click('win-close')
  else if(app?.exitCode===null)closeHandle()
  await limit(()=>app.exitCode!==null,'종료 저장',timeout).catch(e=>{
    if(app.exitCode!==0)throw e
  })
  assert.equal((await exited)[0],0)
  ws.close()
  app=null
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

async function cleanup(){
  if(app&&app.exitCode===null){
    try{await shutdown(false,6000)}finally{if(app&&app.exitCode===null)app.kill()}
  }
  ws?.close()
}
// 화면에 그려진 실제 선택 테두리의 중심으로 클릭한다. 창 배율에 독립적이다.
const selectionPoint=async()=>limit(()=>run(`(()=>{
 const c=[...document.querySelectorAll('.view.active .univer-host canvas')].find(c=>c.clientWidth>300)
 const s=c.width/c.clientWidth
 const w=c.width,h=c.height,scan=c.getContext('2d').getImageData(0,0,w,h).data
 let left=w,right=0,top=h,bottom=0,n=0
 for(let y=Math.round(s*23);y<h-s*16;y++)for(let x=Math.round(s*49);x<w-s*10;x++){
   const i=(y*w+x)*4
   if(scan[i]>90||scan[i+1]>140||scan[i+2]<180||scan[i+3]<120)continue
   left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);n++
 }
 return n>20?{x:(left+right)/2/s,y:(top+bottom)/2/s,n,width:(right-left)/s,height:(bottom-top)/s}:null
})()`),'선택 위치',4000)
const pid=()=>app?.pid
export {base,profile,report,evidence,launch,ready,click,name,create,send,run as evaluate,wait,screenshot as shot,shutdown,cleanup,
  key,text,limit,frames,center,mouse,pid,selectionPoint}
