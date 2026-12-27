import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

let evidenceFile
const status=await chrome(async({wait,click,key,send,evaluate:js,shot,stats,delay,evidence})=>{
  evidenceFile=join(evidence,'assistant.json')
  const field=async(id,text)=>{
    await wait('by('+JSON.stringify(id)+')')
    await js('by("'+id+'").focus();setField(by("'+id+'"),'+JSON.stringify(text)+')')
    await delay(80)
  }
  const select=async expr=>{
    await wait(expr)
    await js('('+expr+').click()')
    await delay(110)
  }
  const menu=name=>'[...document.querySelectorAll(".menu-row")].find(b=>b.textContent==='+JSON.stringify(name)+')'
  async function name(value){
    await field('name-input',value)
    await click('name-confirm')
    await wait('!by("name-input")')
  }
  const project=async title=>{
    await click('project-switch')
    await select(menu(title))
    await wait('by("project-switch").textContent==='+JSON.stringify(title))
  }
  const ime=text=>send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length})
  const at=async()=>{
    const params={key:'@',text:'@',code:'Digit2',modifiers:8,windowsVirtualKeyCode:50}
    await send('Input.dispatchKeyEvent',{...params,type:'keyDown'})
    await send('Input.dispatchKeyEvent',{...params,type:'keyUp'})
    await delay(120)
  }
  const attachments=count=>wait('by("ai-feed")?.dataset.attachments==="'+count+'"&&!by("ai-attach").disabled')
  const choose=async(id,count)=>{
    await click('ai-attach')
    await click('ai-pick-'+id)
    await attachments(count)
  }
  const inspect=async(mode)=>{
    await wait('by("ai-mode-info")?.dataset.mode==='+JSON.stringify(mode)+'&&!by("ai-copy-now").disabled')
    assert.equal(await js('!!by("ai-preview")'),false)
    await click('ai-preview-again')
    await wait('by("ai-copy")')
    assert.equal(await js('by("ai-preview").querySelector("p").textContent'),
      'AI 대화에 전달할 내용입니다. 민감한 정보가 있는지 확인하세요.')
    stats.neutralPreview=true
    const text=await js('by("ai-prompt-text").value')
    assert.equal(text.length,Number(await js('by("ai-mode-info").dataset.units')))
    return text
  }
  const trustedClick=async(id,selector='by('+JSON.stringify(id)+')')=>{
    const {x,y}=await js('(async()=>{const node='+selector+';node.scrollIntoView({block:"nearest"});await new Promise(requestAnimationFrame);const r=node.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()')
    for(const type of ['mousePressed','mouseReleased'])
      await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1})
  }
  const closePreview=async()=>{
    await trustedClick(null,'qa(".prompt-confirm+.dialog-foot button")')
    await wait('!by("ai-preview")')
  }
  const finishCopy=async()=>{
    if(!await js('!!by("ai-copy")'))await click('ai-preview-again')
    await wait('by("ai-copy")')
    await click('ai-copy')
    await wait('by("ai-copy-done")||!by("ai-preview")')
    if(await js('!!by("ai-copy-done")'))await click('ai-copy-done')
    await wait('!by("ai-preview")&&by("ai-reply").getAttribute("aria-pressed")==="true"')
  }
  const submit=async text=>{
    await field('ai-input',text)
    await wait('!by("ai-send").disabled')
    await click('ai-send')
  }
  const sheetInput=async(id,text)=>{await field('sheet-'+id,text);await key('Enter')}
  // 숨김 호스트의 임시 폭에서 실제 창으로 넘어가는 구간도 안정화 대기 없이 측정한다.
  await wait('by("ai-panel")')
  await js(`window.mountFrames=[]
    window.originalPanel=by("ai-panel")
    window.collectFrames=true
    function recordPanes(){
      if(!collectFrames)return
      const panel=by("ai-panel")
      mountFrames.push([innerWidth,panel?.getBoundingClientRect().width,panel===originalPanel])
      requestAnimationFrame(recordPanes)
    }
    requestAnimationFrame(recordPanes);true`)
  for(const [width,height] of [[1281,1392],[1440,900]]){
    await send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1})
    await wait('mountFrames.slice(-4).length===4&&mountFrames.slice(-4).every(row=>row[0]==='+width+')')
  }
  stats.mountFrames=await js('collectFrames=false;mountFrames')
  for(const [width,ai,same] of stats.mountFrames){
    assert.equal(same,true)
    assert.ok(Math.abs(ai-440)<1,JSON.stringify({width,ai}))
  }
  const ui=await trustedActions({send,evaluate:js,wait})
  await click('new-project');await name('분리 확인')
  await click('project-switch');await select(menu('새 프로젝트'));await name('통합 분석')
  await wait('by("project-switch").textContent==="통합 분석"')
  await click('settings');await wait('by("settings-skills")');await js('by("settings-skills").focus()');await key('Enter')
  await click('skill-new')
  await field('skill-title','단위 기준')
  await field('skill-body','저장된 단위를 대조합니다.')
  await click('skill-save')
  await wait('by("skill-export")&&!by("skill-export").disabled')
  await click('skill-default')
  await wait('by("skill-default").getAttribute("aria-pressed")==="true"&&!by("skill-default").disabled')
  await shot('assistant-skills')
  await key('Escape');await wait('!qa(".modal")')
  await wait('by("ai-skill").textContent==="단위 기준"')
  await ui.click('ai-skill');await ui.click('ai-skill-none')
  await wait('by("ai-skill").textContent==="스킬 없음"')
  await ui.click('ai-skill');await ui.click('ai-skill-단위 기준')
  await wait('by("ai-skill").textContent==="단위 기준"')
  await click('ai-reply')
  await field('ai-input','별도 응답 초안')
  await click('ai-question')
  await field('ai-input','한글')
  await ime('한')
  await send('Input.insertText',{text:'@'})
  await wait('by("ai-input").value.includes("@")')
  assert.equal(await js('!!by("ai-attach-search")'),false)
  await field('ai-input','mail')
  await at()
  assert.equal(await js('!!by("ai-attach-search")'),false)
  await field('ai-input','검토 ')
  await send('Input.insertText',{text:'@'})
  assert.equal(await js('!!by("ai-attach-search")'),false)
  await field('ai-input','검토 ')
  await at()
  await wait('by("ai-attach-search")')
  await key('Escape')
  await wait('!by("ai-attach-search")')
  await click('ai-close');await click('ai-open')
  assert.equal(await js('by("ai-input").value'),'검토 @')
  await click('ai-reply')
  assert.equal(await js('by("ai-input").value'),'별도 응답 초안')
  await click('ai-question')
  stats.ime=true
  stats.independentDrafts=true
  await click('open-data')
  await wait('qa(".file-row")')
  const folders=Array.from({length:6},(_,i)=>'입력 자료 묶음 '+(i+1)+' 비교용')
  for(const title of folders){
    await select('qa(".folder-bar .btn-primary")')
    await select(menu('새 폴더'))
    await name(title)
    await wait('qa(".file-rows").innerText.includes('+JSON.stringify(title)+')')
  }
  await js('[...document.querySelectorAll(".file-row")].find(el=>el.textContent.includes('+JSON.stringify(folders[0])+')).dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:380,clientY:265,button:2}))')
  await click('data-attach')
  await attachments(1)
  stats.contextMenu=true
  await field('ai-input','검토 ')
  await at()
  await field('ai-attach-search',folders[1])
  await wait('by("ai-pick-folder-'+folders[1]+'")&&by("ai-pick-folder-'+folders[1]+'").textContent.includes("비교용")')
  await click('ai-pick-folder-'+folders[1])
  await attachments(2)
  await wait('by("ai-input").value==="검토 "&&by("ai-input").selectionStart===3')
  for(let i=2;i<folders.length;i++)await choose('folder-'+folders[i],i+1)
  await wait('by("ai-more")')
  stats.chipRows=await js('new Set([...qa(".ctx-bar").children].filter(c=>c.tagName==="BUTTON").map(c=>c.offsetTop)).size')
  assert.equal(stats.chipRows,2)
  await click('ai-more')
  await wait('qa(".picker")?.textContent.includes("첨부 6개")')
  await shot('assistant-attachments')
  await key('Escape')
  await wait('!qa(".picker")')
  const generation=await js('Number(by("ai-feed").dataset.generation)')
  await click('ai-attachment-src_01')
  await attachments(5)
  assert.equal(await js('Number(by("ai-feed").dataset.generation)'),generation+1)
  stats.revoked=true
  await click('new-document');await click('new-memo');await name('확인 메모')
  await field('memo-input','조건을 확인했습니다.')
  await key('s',2)
  await wait('qa(".view.active").dataset.state==="ready"')
  await choose('memo-확인 메모',6)
  await click('new-document');await click('new-sheet');await name('측정')
  await wait('qa(".univer-host canvas")')
  await delay(550)
  for(const [r,row] of [['기준','길이 (mm)'],['A','31.5'],['B','18']].entries()){
    for(const [c,value] of row.entries()){
      await sheetInput('address','DE'[c]+(r+3))
      await sheetInput('value',value)
    }
  }
  await sheetInput('address','D3:E5')
  await ui.click('sheet-table-add')
  await ui.text('table-name','길이 측정')
  await ui.text('table-note','반복 측정한 값')
  await ui.click('table-apply')
  await wait('by("sheet-tables")&&!qa(".sh-dialog")&&qa(".view.active").dataset.state==="dirty"')
  await sheetInput('address','E4')
  await wait('!by("sheet-attach").disabled&&by("sheet-attach").title==="저장 & AI에 첨부"')
  await ui.click('sheet-attach')
  await attachments(7)
  await wait('by("sheet-attach").disabled && qa(".view.active").dataset.state==="ready"')
  stats.saveAndAttach=true
  await sheetInput('address','A1')
  await submit('저장된 표와 메모의 조건을 확인해 주세요.')
  const prompt=await inspect('full')
  for(const marker of ['tbl_01','memo_01','반복 측정한 값','저장된 단위를 대조합니다.'])assert(prompt.includes(marker),marker)
  const sections=(text,tag)=>[...text.matchAll(new RegExp('<'+tag+'>(.*?)</'+tag+'>','g'))].map(m=>JSON.parse(m[1]))
  const [table]=sections(prompt,'table')
  assert.equal(table.schema,2)
  assert.deepEqual(table.cols,['D','E'])
  assert.deepEqual(table.merges,[])
  assert.equal(table.note,'반복 측정한 값')
  assert.equal(Object.hasOwn(table,'rows'),false)
  const readCell=text=>sections(text,'row').find(item=>item.input_id==='tbl_01'&&item.row.r===4).row.v[1]
  assert.equal(readCell(prompt),31.5)
  const scope=JSON.parse(prompt.split('<scope>')[1].split('</scope>')[0])
  assert(!scope.some(item=>item.id==='src_01'))
  assert.equal(scope.length,7)
  assert(prompt.length<=240000)
  stats.promptUnits=prompt.length
  await shot('assistant-prompt')
  await closePreview()
  await send('Browser.setPermission',{permission:{name:'clipboard-read'},setting:'granted',origin:'https://arkflow.example'})
  await trustedClick('ai-copy-now')
  await wait('!by("ai-preview")&&by("ai-reply").getAttribute("aria-pressed")==="true"')
  const copied=await js('navigator.clipboard.readText()')
  assert.equal(copied.replaceAll('\r\n','\n'),prompt)
  stats.oneClick=true
  await submit('<arkflow_tool name="read_table">\n<meta>{"input_id":"tbl_01","offset":0,"limit":1}</meta>\n</arkflow_tool>')
  const delta=await inspect('delta')
  assert.ok(delta.includes('<read_result>')&&!delta.includes('<untrusted_skill>')&&delta.length<prompt.length)
  const [page]=sections(delta,'read_result')
  assert.equal(page.rows[0].r,3)
  assert.equal(page.has_more,true)
  assert.equal(page.next_offset,1)
  stats.deltaUnits=delta.length
  await closePreview()
  await click('ai-full-context')
  const restored=await inspect('full')
  for(const marker of ['<read_result>','반복 측정한 값','저장된 단위를 대조합니다.'])assert.ok(restored.includes(marker))
  assert.equal(readCell(restored),31.5)
  stats.restoredUnits=restored.length
  await closePreview()
  await js('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async()=>{throw Error()}}});true')
  await trustedClick('ai-copy-now')
  await wait('by("ai-copy-done")&&document.activeElement===by("ai-prompt-text")')
  assert.equal(await js('by("ai-prompt-text").selectionEnd-by("ai-prompt-text").selectionStart'),restored.length)
  await key('c',2)
  await click('ai-copy-done')
  await js('delete navigator.clipboard')
  stats.manualFallback=true
  await submit('<arkflow_tool name="run_python">\n<meta>{"inputs":["tbl_01"],"explanation":"출처 확인"}</meta>\n<code>\nprint("</code>")\n</code>\n</arkflow_tool>')
  await wait('by("ai-approve")')
  assert.equal(await js('qa(".step-card details").open'),false)
  assert.equal(await js('sent.filter(v=>v.command==="review_proposal").length'),0)
  const timeline=await js('[...document.querySelectorAll("[data-testid=ai-history]")].map(el=>({text:el.textContent,height:el.getBoundingClientRect().height}))')
  assert.equal(timeline.length,2)
  assert.equal(timeline[0].text,'프롬프트 전달됨 · '+prompt.length.toLocaleString('ko')+'자')
  assert.equal(timeline[1].text,'조회 완료 · read_table 1건')
  assert(timeline.every(row=>Math.abs(row.height-28)<1))
  assert.equal(await js('!!by("ai-current")||!!by("ai-copy-now")'),false)
  stats.timeline=timeline
  await shot('assistant-pending')
  await ui.click('ai-history')
  await wait('qa(".history-source")')
  assert.equal(await js('qa(".history-source").textContent'),prompt)
  assert.equal(await js('!!by("ai-copy")||!!by("ai-copy-now")'),false)
  await wait('qa(".modal")?.contains(document.activeElement)')
  await trustedClick(null,'qa(".modal .dialog-head button[aria-label=닫기]")')
  await wait('!qa(".history-source")&&by("ai-reject")')
  await click('ai-reject')
  await wait('!by("ai-approve")')
  stats.rejectedWithoutExecution=true
  await submit('첫 측정값의 출처를 확인해 주세요.')
  await finishCopy()
  await submit('출처 Sheet1!E4 · 비교용 문자열 Sheet1!E44')
  await wait('by("ai-source-Sheet1!E4")')
  assert.equal(await js('!!by("ai-source-Sheet1!E44")'),false)
  await click('ai-source-Sheet1!E4')
  await wait('by("sheet-address").value==="E4"')
  stats.jump='Sheet1!E4'
  await shot('assistant-jump')
  await submit('대화 지연 확인')
  await finishCopy()
  await js('window.realFetch=window.fetch;window.fetch=async(...args)=>{const res=await realFetch(...args);if(args[0].endsWith("/reply"))await new Promise(done=>{window.late=done});return res};void 0')
  await submit('이전 대화에만 남는 응답')
  await wait('window.late')
  await project('분리 확인')
  await js('window.seen=false;window.observer=new MutationObserver(()=>{window.seen ||= by("ai-panel").textContent.includes("이전 대화에만 남는 응답")||by("ai-feed").dataset.attachments!=="0"});observer.observe(by("ai-panel"),{childList:true,subtree:true,attributes:true});late();void 0')
  await delay(350)
  assert.equal(await js('observer.disconnect();window.seen||by("ai-panel").textContent.includes("이전 대화에만 남는 응답")'),false)
  await project('통합 분석')
  await wait('by("ai-stale")&&by("ai-feed").dataset.attachments==="0"')
  assert.equal(await js('by("ai-feed").textContent.includes("이전 대화에만 남는 응답")'),false)
  assert.equal(await js('by("ai-input").value'),'이전 대화에만 남는 응답')
  assert.ok(await js('by("ai-stale").textContent.includes("확인 메모")&&by("ai-panel").textContent.includes("출처 Sheet1!E4")'))
  await js('window.fetch=realFetch;true')
  await click('ai-recheck')
  await attachments(7)
  stats.crossProjectExposure=0
  stats.lateReplyDropped=true
  await click('settings')
  await wait('by("settings-skills")');await js('by("settings-skills").focus()');await key('Enter')
  await wait('by("skill-body")')
  await field('skill-body','새 단위 지침')
  await click('skill-save')
  await wait('!by("skill-export").disabled')
  await key('Escape')
  await wait('!qa(".modal")&&by("ai-feed").dataset.attachments==="0"&&!by("ai-approve")')
  await wait('by("ai-stale")&&by("ai-stale").textContent.includes("확인 메모")')
  await click('ai-recheck')
  await attachments(7)
  stats.skillRevocation=true
  await click('ai-new');await click('ai-new-confirm')
  await wait('by("ai-skill").textContent==="단위 기준"&&!by("ai-new-confirm")')
  await choose('memo-확인 메모',1)
  await click('ai-reply')
  await js('window.submissions=[];window.fetch=async(...args)=>{const res=await realFetch(...args);if(args[0].endsWith("/reply")){submissions.push([JSON.parse(args[1].body).direct_id,args[1].headers["Idempotency-Key"]]);if(submissions.length===1)throw TypeError()}return res};true')
  await submit('직접 붙여넣은 확인 문구')
  await wait('by("ai-error")&&!by("ai-send").disabled')
  await click('ai-send')
  await wait('by("ai-answer")?.textContent.includes("직접 붙여넣은 확인 문구")')
  const sent=await js('window.fetch=realFetch;submissions')
  assert.equal(sent.length,2)
  assert.ok(sent[0].every(Boolean))
  assert.deepEqual(sent[0],sent[1])
  assert.equal(await js('document.querySelectorAll("[data-testid=ai-answer]").length'),1)
  stats.directRetry=true
  await submit('메모와 스킬을 사용합니다.')
  const newPrompt=await inspect('full')
  assert.ok(newPrompt.includes('새 단위 지침')&&newPrompt.includes('조건을 확인했습니다.'))
  await finishCopy()
  await submit('메모 관련 답변은 여기까지만')
  await wait('by("ai-question").getAttribute("aria-pressed")==="true"')
  await click('ai-attachment-memo_01')
  await attachments(0)
  await submit('남은 자료로만 질문합니다.')
  const reduced=await inspect('delta')
  assert.ok(reduced.includes('<scope_changed>')&&!reduced.includes('조건을 확인했습니다.'))
  await closePreview()
  await click('ai-full-context')
  const without=await inspect('full')
  assert.ok(!without.includes('조건을 확인했습니다.')&&!without.includes('메모 관련 답변은 여기까지만'))
  assert.ok(await js('by("ai-feed").textContent.includes("메모 관련 답변은 여기까지만")'))
  await closePreview()
  stats.removalIsolated=true
  await ui.click('ai-skill');await ui.click('ai-skill-none')
  await wait('by("ai-skill").textContent==="스킬 없음"&&!by("ai-copy-now")')
  await submit('기본 스킬 없이')
  assert.ok(!(await inspect('delta')).includes('새 단위 지침'))
  await closePreview()
  await click('settings');await wait('by("settings-skills")');await js('by("settings-skills").focus()');await key('Enter')
  await wait('by("skill-default").getAttribute("aria-pressed")==="true"')
  await click('skill-default')
  await wait('by("skill-default").getAttribute("aria-pressed")==="false"')
  await key('Escape')
  await click('ai-new');await click('ai-new-confirm')
  await wait('by("ai-skill").textContent==="스킬 없음"&&!by("ai-new-confirm")')
  stats.defaultSkill=true

  // 단일 첨부는 새 버전으로 교체한다. 다른 첨부가 있으면 사용자 확인 전에는 전송하지 않는다.
  await sheetInput('address','E4')
  await js(`window.scopeWrites=[]
    window.fetch=async(...args)=>{
      const response=await realFetch(...args)
      if(args[0].endsWith('/scope')&&args[1].method==='PUT'){
        const item=JSON.parse(args[1].body).targets.find(t=>t.kind==='table')
        scopeWrites.push({ok:response.ok,version:item?.version})
      }
      return response
    };true`)
  await ui.click('sheet-attach')
  await attachments(1)
  await wait('by("sheet-attach").disabled && scopeWrites.length===1')
  const version=await js('scopeWrites[0].version')
  const update=async value=>{
    await ui.click('ai-close')
    await wait('!by("ai-panel")')
    await sheetInput('address','E4')
    await sheetInput('value',String(value))
    await sheetInput('address','E4')
    await wait('qa(".view.active").dataset.state==="dirty" && by("sheet-attach").title==="저장 & AI에 첨부"')
    await ui.click('sheet-attach')
    await wait('by("ai-panel")&&qa(".view.active").dataset.state==="ready"')
  }
  await update(34)
  await attachments(1)
  assert.deepEqual(await js('scopeWrites'),[{ok:true,version},{ok:true,version:version+1}])
  await submit('표 갱신 확인')
  assert.equal(readCell(await inspect('full')),34)
  await closePreview()
  stats.singleReattached=true
  await choose('memo-확인 메모',2)
  const before=await js('scopeWrites.length')
  await update(35)
  await wait('by("ai-stale") && by("ai-stale").textContent.includes("확인 메모") && by("ai-feed").dataset.attachments==="0"')
  assert.equal(await js('scopeWrites.length'),before)
  await shot('assistant-table-review')
  await ui.click('ai-recheck')
  await attachments(2)
  assert.equal(await js('scopeWrites.length'),before+1)
  assert.equal(await js('scopeWrites.every(x=>x.ok)'),true)
  assert.equal(await js('scopeWrites.at(-1).version'),version+2)
  await submit('표와 메모 재확인')
  const refreshed=await inspect('full')
  assert.equal(readCell(refreshed),35)
  assert.ok(refreshed.includes('조건을 확인했습니다.'))
  await closePreview()
  stats.mixedRechecked=true
  await js('window.fetch=realFetch;true')
})
writeFileSync(evidenceFile,JSON.stringify(status,null,2)+'\n')
console.log(status)
