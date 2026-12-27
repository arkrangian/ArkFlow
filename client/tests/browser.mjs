import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

let target
const stats=await chrome(async({wait,click,key,send,shot,size,evaluate:js,stats,evidence,delay})=>{
  target=join(evidence,'browser.json')
  await js(`window.counts={apply:0,cleanup:0,refresh:0,save:0}
    const original=window.fetch
    window.fetch=async(...args)=>{
      const result=await original(...args)
      if(!result.ok)console.error(args[1].method, (await result.clone().json()).error?.message)
      if(args[0].endsWith('/storage'))counts[args[1].method==='GET'?'refresh':'apply']++
      if(args[0].endsWith('/storage/cleanup'))counts.cleanup++
      if(args[0].endsWith('/content'))counts.save++
      return result
    }`)
  const name=async text=>{
    await wait("by('name-input')")
    await js('setField(by("name-input"),'+JSON.stringify(text)+')')
    await click('name-confirm')
    await wait("!by('name-confirm')")
  }
  async function create(kind,title){
    await click('new-document');await click('new-'+kind);await name(title)
  }
  const press=async expression=>{await js('('+expression+').click()');await delay(150)}
  await click('new-project')
  await name('데이터 분석')
  await click('new-folder');await name('분석 기록')
  await create('memo','관찰 노트')
  await wait('by("memo-input")')
  await js(`setField(by('memo-input'),'# 분석 기록\\n\\n- 표본 **A**\\n- 표본 B\\n<img src="https://invalid.example/">')`)
  await press("[...document.querySelectorAll('.view.active button')].find(b=>b.innerText==='미리보기')")
  assert.equal(await js("qa('.memo-wrap h1').textContent"),'분석 기록')
  assert.equal(await js("qa('.memo-wrap img')"),null)
  await key('s',2)
  await wait('counts.save===1')
  await create('sheet','조건별 비교')
  await wait('qa(".univer-host canvas")')
  await wait('by("ai-open")&&!by("ai-panel")')
  const trusted=await trustedActions({send,evaluate:js,wait})
  await trusted.click('ai-open')
  await wait('by("ai-panel")')
  await delay(550)
  await js('window.editor=qa(".univer-host");window.sheetTab=qa(".tab.active button");void 0')
  const field=async(id,text)=>{
    await js('by("'+id+'").focus(); setField(by("'+id+'"),'+JSON.stringify(text)+')')
    await delay(70);await key('Enter')
  }
  for(const [r,row] of [['조건','길이 (mm)','측정값'],['A','15','23.8'],['B','20','27.3'],['C','25','29.1']].entries()){
    for(const [c,value] of row.entries()){
      await field('sheet-address','ABC'[c]+(r+1))
      await field('sheet-value',value)
    }
  }
  await field('sheet-address','A1:C1')
  await click('format-bold')
  await click('format-horizontal-center')
  await field('sheet-address','A1:C4')
  await click('sheet-table-add')
  await wait('by("table-name")?.value==="표 1" && by("table-note")')
  await trusted.click('table-apply')
  await wait('by("sheet-tables")&&!qa(".sh-dialog")')
  await size(1024,768)
  assert.equal(await js('qa(".sh-bar").getBoundingClientRect().height'),36)
  assert(await js('!by("sheet-attach").disabled && by("sheet-attach").title==="저장 & AI에 첨부" && qa(".sh-bar").scrollWidth<=qa(".sh-bar").clientWidth'))
  await shot('workbench-attach-1024')
  await size(1440,900)
  await click('save')
  await wait('counts.save===2 && qa(".view.active").dataset.state==="ready"')
  await field('sheet-address','B6')
  await delay(2200)
  stats.layout=[]
  for(const [w,h] of [[1024,768],[1279,800],[1280,800],[1440,900]]){
    await size(w,h)
    const read=()=>js(`['.titlebar','.sidebar','.stage','.ai-pane','.tabs','.sh-bar','.cmd-pill'].map(s=>{const r=qa(s)?.getBoundingClientRect();return r?[Math.round(r.width),Math.round(r.height)]:null})`)
    const standard=await read()
    assert.equal(standard[0][1],38)
    assert.equal(standard[1][0],238)
    assert.equal(standard[3][0],440)
    assert.equal(standard[4][1],38)
    assert.equal(standard[5][1],36)
    assert.equal(standard[6][0],280)
    assert(await js('by("format-merge").offsetWidth>0&&by("format-horizontal-center").offsetWidth>0'))
    assert(await js('qa(".format-bar").scrollWidth<=qa(".format-bar").clientWidth'),'toolbar '+w)
    await shot('workbench-'+w)
    await click('ai-wide')
    await delay(160)
    const wide=await read()
    assert.equal(!wide[1],w<1280)
    assert(Math.abs(wide[3][0]-w*.58)<2,JSON.stringify(wide))
    assert(wide[2][0]>=280)
    await shot('wide-'+w)
    await click('ai-wide');await wait('by("sidebar")')
    stats.layout.push({w,h,standard,wide})
  }
  await click('ai-close')
  assert.equal(await js('document.querySelectorAll(".splitter").length'),1)
  await click('ai-open')
  await wait('by("ai-panel")')
  assert.equal(await js('qa(".univer-host")===editor'),true)
  const drag=async(i,dx)=>{
    const x=await js('document.querySelectorAll(".splitter")['+i+'].getBoundingClientRect().left+2')
    for(const [type,n] of [['mouseMoved',0],['mousePressed',0],['mouseMoved',dx],['mouseReleased',dx]]){
      await send('Input.dispatchMouseEvent',{type,x:x+n,y:452,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});await delay(50)
    }
  }
  await drag(0,40);await drag(1,-42)
  stats.resized=await js('[qa(".sidebar").offsetWidth,qa(".ai-pane").offsetWidth]')
  assert(stats.resized[0]>255&&stats.resized[1]>465,String(stats.resized))
  await js('by("settings").focus()')
  await click('settings')
  await wait('by("usage")&&by("storage-clean")')
  await shot('settings')
  assert.deepEqual(await js('[qa(".modal").offsetWidth,qa(".modal").offsetHeight]'),[820,560])
  await js(`window.audit={blank:0,replaced:0,frames:0}
    window.checking=true
    window.usage=by('usage')
    function frame(){
      if(!checking)return
      audit.frames++
      if(by('usage')!==usage||!usage.offsetHeight)audit.blank++
      if(qa('.univer-host')!==editor)audit.replaced++
      requestAnimationFrame(frame)
    }
    frame()`)
  const start=await js('({...counts})')
  for(let i=1;i<=10;i++){
    await click('storage-apply')
    await wait('counts.apply==='+ (start.apply+i))
    await click('storage-clean');await click('storage-confirm')
    await wait('counts.cleanup==='+ (start.cleanup+i)+'&&!by("storage-confirm")')
    await click('storage-refresh')
    await wait('counts.refresh==='+ (start.refresh+i)+'&&!by("storage-refresh").disabled')
  }
  stats.query=await js('checking=false;({...audit,counts})')
  assert.equal(stats.query.blank+stats.query.replaced,0)
  await js('qa("#limit").focus();qa("#limit").select()')
  const limit=await js('qa("#limit").value')
  await key('c',2);await key('v',2)
  assert.equal(await js('qa("#limit").value'),limit)
  await key('Tab')
  assert(await js('document.activeElement.matches(":focus-visible")&&!!document.activeElement.closest(".modal")'))
  await key('Escape');await wait('!qa(".modal")')
  await key('k',2);await wait('by("search-input")')
  await js(`by('search-input').focus();document.execCommand('insertText',false,'관찰');by('search-input').select()`)
  await key('c',2);await key('v',2)
  await wait('qa(".cmd-row")')
  await shot('search')
  await key('Escape');await wait('!qa(".modal")')
  assert.equal(await js('by("sheet-value").value'),'')
  assert.equal(await js('qa(".univer-host")===editor'),true)
  for(let i=1;i<=6;i++)await create('memo','표본 데이터 검토 노트 '+i)
  await wait('qa(".tab-list").scrollLeft>0')
  stats.tabScroll=await js('qa(".tab-list").scrollLeft')
  await click('open-data')
  await wait('by("data-folder")&&qa(".file-row")')
  await shot('data-folder')
  await press('qa(".file-row")')
  await wait('qa(".crumb").innerText.includes("output")')
  await press('qa(".crumb button")')
  await wait('qa(".file-row")')
  await press('sheetTab')
  assert(await js('qa(".view.active .univer-host")===editor'))
  stats.focus=true
  stats.protectionDialogs=await js(`[...document.querySelectorAll('[role=dialog],.univer-modal')].filter(d=>d.getBoundingClientRect().width>0&&d.textContent.includes('보호')).length`)
  assert.equal(stats.protectionDialogs,0)
})
writeFileSync(target,JSON.stringify(stats,null,2)+'\n')
console.log(stats)
