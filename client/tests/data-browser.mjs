import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'

let report
const result=await chrome(async({wait,click,send,shot,evaluate:js,stats,delay,evidence,dir,nativeToken,api,fixture,load,size})=>{
  report=join(evidence,'data-browser.json')
  await click('new-project')
  await click('name-confirm')
  await click('open-data')
  await wait('qa(".file-row")')
  await click('ai-close')
  await js('chrome.webview.postMessageWithAdditionalObjects=(m,files)=>{if(files.length!==m.payload.count)throw Error();sent.push(m)}')
  // Chrome에서 호스트 쪽 파일 복사만 합성한다. 토큰과 실제 경로는 페이지에 전달하지 않는다.
  async function post(path,body){
    const res=await fetch(api+'/api/v1'+path,{method:'POST',headers:{'Idempotency-Key':randomUUID(),
      Authorization:'Bearer '+nativeToken,'Content-Type':'application/json'},body:JSON.stringify(body)})
    assert(res.ok,'host '+res.status)
    return res.json()
  }
  let project
  async function importFiles(prefix,n,ext='.csv'){
    const names=Array.from({length:n},(_,i)=>prefix+String(i+1).padStart(3,'0')+ext)
    const data=Buffer.from('항목,측정값,단위\n표본 A,10,mm\n표본 B,0,mm\n"<img src=x>",30,mm\n'.replaceAll(',',ext==='.tsv'?'\t':','))
    const files=names.map(name=>join(dir,name))
    files.forEach(p=>writeFileSync(p,data,{flag:'wx'}))
    const {x,y}=await js('(()=>{const r=qa(".drop-strip").getBoundingClientRect();return {x:r.left+30,y:r.top+8}})()')
    const drag=type=>send('Input.dispatchDragEvent',{type,x,y,data:{items:[],files,dragOperationsMask:1}})
    await drag('dragEnter');await drag('dragOver');await delay(100)
    assert(await js('by("data-folder").style.outline.includes("dashed")'))
    await drag('drop')
    await wait('sent.some(m=>m.command==="drop_import")')
    const m=await js('sent.splice(sent.findIndex(m=>m.command==="drop_import"),1)[0]')
    const {target,target_version,project_id,kinds}=m.payload
    assert.match(project_id,/^[0-9a-f-]{36}$/)
    project=project_id
    assert.equal(target,'')
    assert.deepEqual(kinds,names.map(()=>'file'))
    const entries=names.map(path=>({kind:'file',path,size_bytes:data.length}))
    const {import_id}=await post('/projects/'+project_id+'/imports',{target,target_version,entries})
    assert.match(import_id,/^[0-9a-f-]{36}$/)
    const stage=join(dir,'Workspace','projects',project_id,'.internal','staging',import_id)
    const items=names.map((path,i)=>{
      const content=readFileSync(files[i])
      writeFileSync(join(stage,path),content,{flag:'wx'})
      return {path,sha256:createHash('sha256').update(content).digest('hex')}
    })
    const result=await post('/imports/'+import_id+'/finish',{cancelled:false,items})
    assert(result.items.every(i=>i.status==='imported'))
    await js('deliver({data:'+JSON.stringify({request_id:m.request_id,ok:true,result})+'})')
    await wait('!qa(".folder-bar button.btn-primary").disabled')
  }
  await importFiles('기록 ',55)
  await wait('document.querySelectorAll(".file-row").length===56')
  await js('setField(qa(".folder-list input"),"기록");qa(".file-rows").scrollTop=450')
  await delay(170)
  await js('document.querySelectorAll(".file-row")[16].click()')
  await wait('qa(".preview-body table")')
  assert.equal(await js('qa(".preview-body img")'),null)
  assert(await js('qa(".preview-body").innerText.includes("<img src=x>")'))
  const read=()=>js('[qa(".file-rows").scrollTop,qa(".file-row.active")?.innerText,qa(".folder-list input").value]')
  const before=await read()
  assert(before[0]>0&&before[1])
  await importFiles('추가 ',1,'.tsv')
  assert.deepEqual(await read(),before)
  stats.files=56
  stats.scroll=before[0]
  stats.selectionPreserved=true
  stats.escaped=true
  await delay(2800)
  await shot('data-preview')
  await js('qa(".file-row.active").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:385,clientY:310,button:2}))')
  await wait('qa("[role=menu]")?.innerText.includes("이름 변경")')
  await js('[...document.querySelectorAll("[role=menuitem]")].find(i=>i.textContent.includes("이름 변경")).click()')
  await wait('by("name-input")')
  await js('setField(by("name-input"),"기록 017a.csv")')
  await click('name-confirm')
  await wait('qa(".file-row.active")?.innerText.includes("017a.csv")&&qa(".preview-body table")')
  assert.equal((await read())[0],before[0])
  stats.rename=true

  // Chrome은 호스트 명령의 경계와 신규 시트 열기를 검증한다. 변환 결과의 검증은 설치본에서 한다.
  const ui=await trustedActions({send,evaluate:js,wait})
  const versioned=async command=>{
    const requested='sent.find(m=>m.command==="'+command+'")'
    await wait(requested)
    const {request_id,payload}=await js(requested)
    assert.deepEqual(Object.keys(payload).sort(),['entry_version','path','project_id'])
    assert.equal(payload.project_id,project)
    assert.equal(payload.path,'기록 017a.csv')
    assert.ok(payload.entry_version)
    return request_id
  }
  await ui.click('preview-export-csv-xlsx')
  const exported=await versioned('export_csv_xlsx')
  await wait('by("preview-open-csv-sheet").disabled')
  await js('deliver({data:'+JSON.stringify({request_id:exported,ok:false,error:{code:'FILE_EXISTS'}})+'})')
  await wait('!by("preview-open-csv-sheet").disabled && document.body.innerText.includes("같은 이름의 파일")')
  const point=await js('(()=>{const r=qa(".file-row.active").getBoundingClientRect();return {x:r.left+35,y:r.top+r.height/2}})()')
  for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{...point,type,button:'right',clickCount:1})
  await wait('by("data-open-csv-sheet") && by("data-export-csv-xlsx")')
  await ui.click('data-open-csv-sheet')
  const opened=await versioned('open_csv_sheet')
  const sheet=await fixture('POST','projects/'+project+'/documents',{kind:'sheet',name:'기록 017a'})
  await js('deliver({data:'+JSON.stringify({request_id:opened,ok:true,result:{id:sheet.id,warnings:['첫째 줄을 건너뛰었습니다.']}})+'})')
  await wait('by("tree-'+sheet.id+'")&&by("tab-'+sheet.id+'")?.getAttribute("aria-pressed")==="true"')
  await wait('qa(".view.active").dataset.state==="ready" && qa(".view.active .univer-host canvas")')
  assert.equal(await js('sent.filter(m=>m.command==="export_csv_xlsx"||m.command==="open_csv_sheet").length'),2)
  stats.bridgePayloads=true

  // 내보내는 동안 이미 열린 문서로 돌아가면 늦게 도착한 시트가 탭을 가로채지 않는다.
  await js('window.visibleHost=qa(".view.active .univer-host");true')
  await ui.click('tab-data')
  await wait('qa(".view.active [data-testid=data-folder]")')
  await js('setField(qa(".folder-list input"),"추가")')
  await ui.click('entry-추가 001.tsv')
  await wait('by("preview-export-csv-xlsx") && qa(".preview-body table")')
  await ui.click('preview-open-csv-sheet')
  await wait('sent.filter(m=>m.command==="open_csv_sheet").length===2')
  const late=await js('sent.filter(m=>m.command==="open_csv_sheet").at(-1)')
  assert.equal(late.payload.path,'추가 001.tsv')
  await ui.click('tab-'+sheet.id)
  await wait('qa(".view.active .univer-host")===visibleHost')
  const second=await fixture('POST','projects/'+project+'/documents',{kind:'sheet',name:'추가 001'})
  await js('deliver({data:'+JSON.stringify({request_id:late.request_id,ok:true,result:{id:second.id,warnings:[]}})+'})')
  await wait('by("tree-'+second.id+'")&&by("data-folder").dataset.actionBusy==="false"')
  assert.equal(await js('qa(".view.active .univer-host")===visibleHost && !by("tab-'+second.id+'")'),true)
  stats.lateTsvPreservedTab=true

  const folders='projects/'+project+'/data/folders'
  await fixture('POST',folders,{parent:'',name:'묶음'})
  await fixture('POST',folders,{parent:'묶음',name:'세부'})
  await load()
  const actual=await trustedActions({send,evaluate:js,wait})
  await actual.click('open-data')
  await wait('by("data-check-output")?.disabled && by("data-check-묶음")')
  await size(1024,768)
  assert.equal(await js('qa(".folder-list input").type'),'search')
  assert.equal(await js('document.querySelectorAll("button.file-row input").length'),0)
  const files=['기록 001.csv','기록 003.csv','기록 002.csv']
  const mark=async name=>{
    const id='data-check-'+name
    await js('by('+JSON.stringify(id)+').scrollIntoView({block:"nearest"})')
    await actual.click(id)
    await wait('by('+JSON.stringify(id)+').checked')
  }
  await mark(files[0])
  await actual.click('data-clear-selection')
  await wait('by("data-attach-selected").disabled')
  await js(`window.scopePuts=[]
    window.initialList=qa('.file-rows')
    window.initialFile=by('entry-기록 001.csv')
    window.blankOrReplaced=0
    window.observeList=new MutationObserver(()=>{
      if(!initialList.childElementCount||!initialList.isConnected||!initialFile.isConnected)blankOrReplaced++
    })
    observeList.observe(by('data-folder'),{subtree:true,childList:true})
    const original=window.fetch
    window.fetch=async(...args)=>{
      const response=await original(...args)
      if(args[0].endsWith('/scope')&&args[1].method==='PUT'){
        const current=await response.clone().json()
        const {targets,expected_generation}=JSON.parse(args[1].body)
        window.scopePuts.push({targets,expected_generation,generation:current.generation})
      }
      return response
    };true`)
  for(const file of files)await mark(file)
  await wait('by("data-attach-selected").textContent.includes("선택 3개 AI에 첨부")')
  assert(await js('qa(".selection-tools").scrollWidth<=qa(".selection-tools").clientWidth'))
  await shot('data-multi-selected')
  await actual.click('data-attach-selected')
  await wait('by("ai-feed")?.dataset.attachments==="3"&&scopePuts.length===1&&by("data-attach-selected").disabled')
  const [request]=await js('observeList.disconnect();scopePuts')
  assert.deepEqual(request.targets.map(t=>t.path),files)
  assert(request.targets.every(t=>t.entry_version&&t.kind==='file'))
  assert.equal(request.generation,request.expected_generation+1)
  assert.equal(await js('blankOrReplaced'),0)
  stats.multi={selected:3,scopePuts:1,generationChange:1,blankOrReplaced:0}
  await shot('data-multi-attached')

  await mark('묶음')
  await actual.click('data-attach-selected')
  await wait('by("ai-feed").dataset.attachments==="4" && scopePuts.length===2 && by("data-attach-selected").disabled')
  await mark('기록 004.csv')
  await js('by("entry-묶음").scrollIntoView({block:"nearest"})')
  await actual.click('entry-묶음')
  await wait('by("data-check-묶음/세부") && by("data-attach-selected").disabled')
  await mark('묶음/세부')
  await actual.click('data-attach-selected')
  await wait('by("ai-error")?.innerText.includes("겹칩니다")')
  assert.equal(await js('scopePuts.length'),2)
  assert.equal(await js('by("ai-feed").dataset.attachments'),'4')
  assert(await js('by("data-check-묶음/세부").checked'))
  stats.overlapRejectedBeforeSend=true
  await shot('data-parent-overlap')
})
writeFileSync(report,JSON.stringify(result,null,2)+'\n')
console.log(result)
