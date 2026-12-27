// PKG-02. 새 프로필의 설치본에서 다시 연 프로젝트의 실제 WebView2 UI를 읽는다.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {readFileSync, realpathSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as poll} from 'node:timers/promises'
import {trial} from './location.mjs'

const profile=trial(process.argv[2]), start=Number(process.argv[3])
const endpoint=join(profile,'WebView2','EBWebView','DevToolsActivePort')
assert.ok(Number.isFinite(start)&&Date.now()-start<45000)
const deadline=AbortSignal.timeout(18000)
while ((statSync(endpoint, {throwIfNoEntry:false})?.mtimeMs ?? 0) < start) await poll(50,undefined,{signal:deadline})
assert.equal(realpathSync.native(endpoint).toLowerCase(),endpoint.toLowerCase())
assert.ok(statSync(endpoint).mtimeMs>=start)
const [number,browser]=readFileSync(endpoint,'utf8').split(/\r?\n/)
assert.match(number,/^\d+$/)
assert.ok(Number(number)>0&&Number(number)<65536)
assert.match(browser,/^\/devtools\/browser\/[a-z0-9-]+$/i)
const host='127.0.0.1:'+number
const fetchLocal=async path=>(await fetch('http://'+host+path,{
  signal:AbortSignal.timeout(5000),redirect:'error',
})).json()
assert.equal((await fetchLocal('/json/version')).webSocketDebuggerUrl,'ws://'+host+browser)
let tab
while(!tab){
  const pages=await fetchLocal('/json/list')
  tab=pages.find(x=>x.type==='page'&&x.url==='https://arkflow.example/index.html')
  if(!tab)await poll(50,undefined,{signal:deadline})
}
assert.ok(tab?.webSocketDebuggerUrl?.startsWith('ws://'+host+'/devtools/page/'))
const ws=new WebSocket(tab.webSocketDebuggerUrl)
try{
  await once(ws,'open',{signal:deadline})
  for(let id=1; ; id++){
    const reply=once(ws,'message',{signal:deadline})
    const expression='document.body.dataset.state==="ready" && document.querySelector("[data-testid=project-switch]")?.textContent.trim()==="Sample"'
    ws.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,returnByValue:true}}))
    const [{data}]=await reply
    const result=JSON.parse(data)
    assert.equal(result.id,id)
    assert.ok(!result.error&&!result.result.exceptionDetails)
    if(result.result.result.value===true)break
    await poll(100,undefined,{signal:deadline})
  }
}finally{ws.close()}
