// DAT-04 · PAR-02 · BUD-01. 실제 앱의 다회 조회와 프롬프트 경계 검증.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

import {qa,installed,legacy} from './location.mjs'
import {copyPrompt} from './relay-check.mjs'

assert.equal(legacy,'')
const folder=process.argv[2]==='--installed'?process.argv[3]:null
const out=folder?installed(folder):join(qa,'publish')
const evidence=join(qa,'evidence'),profiles=join(qa,'profiles')
for(const dir of [profiles,evidence,out]){
  if(dir!==out)mkdirSync(dir,{recursive:true})
  assert.equal(realpathSync.native(dir).toLowerCase(),dir.toLowerCase())
}
const id=randomUUID(),profile=join(profiles,id),user=join(profile,'WebView2')
mkdirSync(profile)
const executable=join(out,'ArkFlow.exe')
const env={...process.env,LOCALAPPDATA:profile,WEBVIEW2_USER_DATA_FOLDER:user,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port=0 --disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'}
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex')
const report={installed:!!folder,exe_sha256:hash(executable),host_sha256:hash(join(out,'ArkFlow.dll')),
  network:{external:0,ws:0,errors:0,exceptions:0},pages:[]}

// 앱과 같은 백엔드로 비어 있는 격리 프로필을 초기화한다. 이후 조회는 모두 화면에서 요청한다.
const pid=execFileSync(join(out,'runtime','python.exe'),['-B','-I','-X','utf8','-',profile],
  {env,cwd:out,encoding:'utf8',windowsHide:true,input:String.raw`
from pathlib import Path
from uuid import UUID
import sys
from server.storage.database import Database
from server.storage.tree import TreeStore
from server.storage.files import Storage

root = Path(sys.argv[1])
assert root.parent.name == 'profiles' and root.parent.parent.name == 'v122'
assert str(UUID(root.name)) == root.name and not any(root.iterdir())
with Database(root) as db:
    pid = TreeStore(db).create_project("Sample")["id"]
    base = Storage(db).base(pid) / 'Data_Folder'
    (base / 'unshared.csv').write_text('SecretCellOnly', encoding='utf8')
    (base / 'Extra').mkdir()
    (base / 'Extra' / 'added.csv').write_bytes(b'Key,Condition\n1,NewScopeOnly\n')
    folder = base / 'Group'
    folder.mkdir()
    for name, encoding, sep in [('Alpha','cp949',';'), ('Beta','utf-16','|'), ('Gamma','utf-16-be','\t')]:
        text = "\r\n  \n이름: 표본,하나\n값=2\n\n" + sep.join(["#순번", "이름", "값"])
        text += "\r\n\n" + sep.join(["1", '"가,나"', "3"]) + "\n" + sep.join(["2", "다", "4"])
        (folder / (name + '.csv')).write_bytes(text.encode(encoding))
    (folder / 'Other').mkdir()
    (folder / 'Widths').mkdir()
    (folder / 'Other' / 'Ambiguous.csv').write_bytes(b'1,2\n3,4')
    for width, name in [(300,'Small'),(301,'Medium'),(2000,'Wide')]:
        labels = ['#key', '중복', '중복', ''] + [f'{i:04}' + ("🍀<&"*19 if width == 2000 else '') for i in range(4,width)]
        text = '\nowner=test\n' + ','.join(labels) + '\n' + ','.join(str(i) for i in range(width)) + '\n'
        (folder / 'Widths' / (name + '.csv')).write_bytes(text.encode('utf-8-sig'))
    (folder / 'Other' / 'Long.csv').write_bytes(b'Index,Value\n'+b''.join(str(i).encode()+b','+b'a'*6000+b'\n' for i in range(50)))
    print(pid)
`}).trim()
assert.match(pid,/^[a-f0-9-]{36}$/)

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
  writeFileSync(join(evidence,'tabular-'+name+'.png'),Buffer.from(data,'base64'))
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
  await Promise.all(['Network','Page','Runtime'].map(name=>send(name+'.enable')))
  await wait('document.body?.dataset.state==="ready"')
  await run(`window.visible=id=>[...document.querySelectorAll('[data-testid="'+id+'"]')].find(e=>e.getClientRects().length);true`)
  report.browser=await run('navigator.userAgent.match(/(?:Edg|Chrome)[/][0-9.]+/g)?.at(-1)')
  await wait('visible("project-switch")?.textContent.includes("Sample")')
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
  for(const type of ['mousePressed','mouseReleased']){
    await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1})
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


const frame=(name,meta)=>'<arkflow_tool name="'+name+'">\n<meta>'+JSON.stringify({input_id:'src_01',...meta})+'</meta>\n</arkflow_tool>'
const done=()=>wait('visible("ai-input")?.value===""&&!visible("ai-attach")?.disabled')
const pressed=mode=>wait('visible("ai-'+mode+'")?.getAttribute("aria-pressed")==="true"')
const attach=async(name,count)=>{
  await click('ai-attach')
  await click('ai-pick-folder-'+name)
  await wait('visible("ai-feed")?.dataset.attachments==="'+count+'"&&!visible("ai-attach").disabled')
}
const extract=(text,section)=>JSON.parse(text.split('<'+section+'>').at(-1).split('</'+section+'>')[0])
async function prompt(mode='delta'){
  await ready('ai-copy-now')
  const text=await copyPrompt({ready,click,run,wait,send,report},mode)
  assert.ok(text.length<=240000&&text.split('\n').at(-1).startsWith('[출력 형식 필수]'))
  assert.ok(!text.includes('SecretCellOnly')&&!text.includes('unshared.csv'))
  return text
}
async function page(tool,fields){
  await enter(frame(tool,fields))
  await done()
  const text=await prompt(), data=extract(text,'read_result')
  assert.equal(data.tool,tool)
  report.pages.push({tool,units:text.length,offset:data.offset,next:data.next_offset,reason:data.truncated_reason})
  return data
}
async function direct(){
  await attach('Group',1)
  await type('ai-input','질문 초안')
  await click('ai-reply')
  await type('ai-input','응답 초안')
  await click('ai-question')
  assert.equal(await run('visible("ai-input").value'),'질문 초안')
  await type('ai-input','')
  await click('ai-reply')
  assert.equal(await run('visible("ai-input").value'),'응답 초안')

  // 실제 서버가 처리한 첫 응답을 읽은 직후에만 전달을 끊는다. 토큰, 본문이나 요청 ID는 증빙에 기록하지 않는다.
  await run(`window.realFetch=window.fetch;window.attempts=[]
    window.fetch=async(...args)=>{
      const r=await realFetch(...args)
      if(args[0].endsWith('/reply')){
        const {direct_id}=JSON.parse(args[1].body),key=args[1].headers['Idempotency-Key']
        const turn=(await r.clone().json()).prompt?.turn_id
        attempts.push({status:r.status,direct_id,key,turn})
        if(attempts.length===1)throw TypeError()
      }
      return r
    };true`)
  await enter(frame('list_files',{offset:0,limit:3,pattern:'*.CSV'}))
  await wait('visible("ai-error")&&!visible("ai-send").disabled')
  await click('ai-send')
  await done()
  const text=await prompt('full')
  const retry=await run(`window.fetch=realFetch
    attempts.length===2&&attempts.every(x=>x.status===200&&x.direct_id&&x.key&&x.turn)&&JSON.stringify(attempts[0])===JSON.stringify(attempts[1])`)
  assert.equal(retry,true)
  report.directRetry=retry
  report.drafts=true
  return text
}
async function detect(text){
  const samples=Array.from(text.matchAll(/<sample>(.*?)<\/sample>/gs),m=>JSON.parse(m[1]))
  const sample=name=>samples.find(s=>s.path.startsWith('Group/')&&s.path.endsWith('/'+name+'.csv'))
  report.samples=samples.length
  assert.equal(samples.length,8)
  const first=extract(text,'read_result')
  assert.equal(first.files.length,3)
  assert.equal(first.next_offset,3)
  const tail=await page('list_files',{offset:3,limit:12,pattern:'*.CSV'})
  assert.equal(tail.has_more,false)
  const refs=new Map([...first.files,...tail.files].map(x=>[x.path,x.file_ref]))
  assert.equal(refs.size,8)
  const ref=name=>{const item=sample(name);assert.equal(refs.get(item.path.slice('Group/'.length)),item.file_ref);return item.file_ref}
  report.encodings=[]
  for(const [name,encoding,delimiter] of [['Alpha','cp949',';'],['Beta','utf-16-le','|'],['Gamma','utf-16-be','\t']]){
    const info=sample(name)
    assert.deepEqual([info.encoding,info.delimiter,info.header_row_index,info.data_start_row,info.preamble_lines],
                     [encoding,delimiter,5,7,5])
    assert.deepEqual(info.columns,['#순번','이름','값'])
    assert.equal(info.confidence,'high')
    assert.equal(info.original_top,undefined)
    const slice=await page('read_csv_slice',{file_ref:ref(name),columns:['이름',0],row_offset:0,row_limit:2})
    assert.deepEqual(slice.rows,[['가,나','1'],['다','2']])
    report.encodings.push(encoding)
  }
  const ambiguous=sample('Ambiguous')
  assert.equal(ambiguous.confidence,'ambiguous')
  assert.deepEqual(ambiguous.original_top,['1,2','3,4'])
  assert.ok(ambiguous.warnings.length)
  report.ambiguous=true
  report.widths=[]
  for(const [name,width] of [['Small',300],['Medium',301],['Wide',2000]]){
    const info=sample(name)
    assert.equal(info.column_count,width)
    const indices=Array.from({length:width<=300?300:30},(_,i)=>i)
    assert.deepEqual(info.column_indices,indices)
    assert.deepEqual(info.rows[0],indices.map(String))
    assert.deepEqual(info.columns.slice(0,4),['#key','중복','중복',''])
    if(width>300){
      assert.deepEqual(info.tail_indices,Array.from({length:10},(_,i)=>width-10+i))
      assert.equal(info.ranges.reduce((n,r)=>n+r.count,0),width)
    }
    report.widths.push(width)
  }
  const columns=[]
  do{
    const part=await page('read_columns',{file_ref:ref('Wide'),offset:columns.length,limit:2000})
    if(!columns.length)assert.equal(part.truncated_reason,'budget')
    assert.ok(part.columns.length>0&&part.offset===columns.length)
    assert.deepEqual(part.column_indices,part.columns.map((_,i)=>columns.length+i))
    columns.push(...part.columns)
    if(!part.has_more)break
    assert.equal(part.next_offset,columns.length)
  }while(columns.length<2000)
  assert.equal(columns.length,2000)
  for(let i=4;i<columns.length;i++)assert.equal(columns[i],String(i).padStart(4,'0')+'🍀<&'.repeat(19))
  const filter=await page('read_columns',{file_ref:ref('Wide'),offset:0,pattern:'중?',limit:2000})
  assert.deepEqual(filter.column_indices,[1,2])
  const cut=await page('read_csv_slice',{file_ref:ref('Wide'),columns:[2,'#key',3,1999],row_offset:0,row_limit:1})
  assert.deepEqual(cut.rows,[['2','0','3','1999']])
  let from=0
  while(from<50){
    const part=await page('read_csv_slice',{file_ref:ref('Long'),columns:['Index',1],row_offset:from,row_limit:50})
    assert.ok(part.rows.length>0)
    if(!from)assert.equal(part.truncated_reason,'budget')
    for(const [index,value] of part.rows){
      assert.equal(index,String(from++))
      assert.equal(value,'a'.repeat(6000))
    }
    if(part.has_more)assert.equal(part.next_offset,from)
    else break
  }
  assert.equal(from,50)
  report.completePages={columns:columns.length,rows:from}
}
async function reattach(){
  await enter('첫 확인을 마쳤습니다.')
  await pressed('question')
  await attach('Extra',2)
  await enter('새로 추가한 폴더를 확인합니다.')
  await ready('ai-copy-now')
  assert.equal(await run('visible("ai-input").value'),'')
  assert.equal(await run('[...visible("ai-feed").querySelectorAll(".msg-user")].at(-1)?.textContent'),'새로 추가한 폴더를 확인합니다.')
  assert.equal(await run('visible("ai-mode-info").dataset.mode'),'delta')
  await click('ai-copy-now')
  await pressed('reply')
  const changed=await run('window.copyAttempts.at(-1).text')
  assert.ok(changed.includes('NewScopeOnly')&&changed.includes('<scope_changed>')&&!changed.includes('가,나'))
  await enter('새로 추가한 자료를 읽었습니다.')
  await pressed('question')
  await click('ai-attachment-src_02')
  await wait('visible("ai-feed").dataset.attachments==="1"&&!visible("ai-attach").disabled')
  await enter('남은 자료만 확인합니다.')
  await ready('ai-copy-now')
  assert.equal(await run('visible("ai-input").value'),'')
  assert.equal(await run('[...visible("ai-feed").querySelectorAll(".msg-user")].at(-1)?.textContent'),'남은 자료만 확인합니다.')
  const delta=await prompt()
  assert.ok(delta.includes('<scope_changed>')&&!delta.includes('NewScopeOnly'))
  await click('ai-full-context')
  await wait('visible("ai-mode-info")?.dataset.mode==="full"')
  const full=await prompt('full')
  assert.ok(!full.includes('NewScopeOnly')&&!full.includes('새로 추가한 자료를 읽었습니다.')&&full.includes('가,나'))
  assert.ok(await run('visible("ai-feed").textContent.includes("새로 추가한 자료를 읽었습니다.")'))
  report.scopeChanged={added:changed.length,removed:delta.length,rebuilt:full.length,leak:0}
}
async function preview(){
  await click('open-data')
  await click('entry-Group')
  await click('entry-Group/Alpha.csv')
  await wait('document.querySelector(".preview-body td")?.textContent==="1"')
  const cells=await run('[...document.querySelectorAll(".preview-body th,.preview-body td")].map(e=>e.textContent)')
  assert.deepEqual(cells,['#순번','이름','값','1','가,나','3','2','다','4'])
  report.cp949Preview=true
  await screen('preview')
}

try{
  await launch()
  const text=await direct()
  await detect(text)
  await reattach()
  await preview()
  assert.deepEqual(readdirSync(join(profile,'Workspace','projects',pid,'.internal','executions')),[])
  await close()
  assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
  writeFileSync(join(evidence,'tabular-accept.json'),JSON.stringify(report,null,2)+'\n')
  console.log(report)
}catch(error){
  console.log({samples:report.samples,widths:report.widths,pages:report.pages})
  if(ws?.readyState===WebSocket.OPEN)await screen('diagnosis').catch(()=>{})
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
