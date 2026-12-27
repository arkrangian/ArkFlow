import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {readdirSync,readFileSync,writeFileSync,mkdtempSync,unlinkSync,rmdirSync} from 'node:fs'
import {join} from 'node:path'
import ExcelJS from 'exceljs'
import {inspectPackage} from '../src/sheet/zip.ts'

let out=''
const checks={}
const stats=await chrome(async({wait,click,key,send,shot,evaluate,stats,evidence,delay})=>{
  out=join(evidence,'sheet-browser.json')
  const trusted=await trustedActions({send,evaluate,wait})
  const files=mkdtempSync(join(evidence,'sheet-'))
  await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:files})
  await evaluate(`window.getField=id=>qa('.view.active [data-testid="'+id+'"]')
    window.saves=[]
    const rawFetch=window.fetch
    window.fetch=async(...args)=>{
      const response=await rawFetch(...args)
      if(String(args[0]).endsWith('/content')&&args[1].method==='PUT'){
        const result=await response.clone().json()
        if(result.error)console.error(result.error.message)
        else saves.push(result)
      }
      return response
    }`)
  const field=async(id,text)=>{
    const current='getField('+JSON.stringify(id)+')'
    // 이미지 표시는 새 시트 엔진의 좌표 서비스 초기화보다 먼저 끝날 수 있다.
    await wait(current+' && !'+current+'.disabled && !'+current+'.closest("[inert]")')
    await trusted.text(id,text)
    assert.equal(await evaluate(current+'===document.activeElement'),true)
    await key('Enter')
  }
  const select=async addr=>{
    await field('sheet-address',addr)
    await wait('getField("sheet-address").value==='+JSON.stringify(addr.split(':')[0]),3000)
  }
  const write=async(addr,value)=>{
    await select(addr)
    await field('sheet-value',String(value))
    await wait('getField("sheet-value").value==='+JSON.stringify(String(value)),3000)
  }
  const press=async selector=>{await wait(selector);await evaluate(selector+'.click()');await delay(135)}
  const button=(where,text)=>press('[...document.querySelectorAll('+JSON.stringify(where+' button')+')].find(el=>el.innerText.includes('+JSON.stringify(text)+'))')
  const save=async()=>{
    const n=await evaluate('saves.length')
    await click('save')
    await wait('saves.length==='+ (n+1)+' && qa(".view.active").dataset.state==="ready"',8000)
  }
  const file=async(selector,path)=>{
    const {root}=await send('DOM.getDocument')
    const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector})
    assert(nodeId)
    await send('DOM.setFileInputFiles',{nodeId,files:[path]})
  }
  await trusted.click('new-project')
  await trusted.click('name-confirm')
  await wait('!by("name-confirm")')
  await trusted.click('new-document')
  await trusted.click('new-sheet')
  await trusted.click('name-confirm')
  await wait('!by("name-confirm")')
  await wait('getField("sheet-address") && qa(".univer-host canvas")')
  await delay(510)
  await shot('sheet-empty')
  assert.equal(await evaluate('qa(".view.active").dataset.state'),'ready')
  await write('B2','시료')
  await write('C2','길이 (mm)')
  await write('D2','측정값')
  await write('B3','1')
  await write('B4','2')
  await write('C3','1.5')
  await write('C4','0')
  await write('D3','=SUM(C3:C4)')
  await write('D4','31.5')
  await select('B2:D4')
  await trusted.click('sheet-table-add')
  await wait('by("table-name")?.value==="표 1" && by("table-range")?.value==="B2:D4" && by("table-note")')
  assert.equal(await evaluate('qa(".sh-dialog").querySelectorAll("select,details").length'),0)
  await trusted.text('table-note','행별 길이 측정')
  await trusted.click('table-apply')
  await wait('getField("sheet-tables") && !qa(".sh-dialog")')
  await save()
  const initial=await evaluate('saves.at(-1).tables[0]')
  assert.equal(initial.range_a1,'B2:D4')
  assert.equal(initial.error_code,null)
  assert.equal(initial.layout_type,'raw_grid')
  assert.equal(initial.name,'표 1')
  assert.equal(initial.spec.note,'행별 길이 측정')
  checks.first=initial.range_a1
  await shot('sheet-table')
  await click('sheet-tables')
  await button('.sh-tables','출처')
  await wait('by("table-source-D4")?.title.includes("Sheet1!D4")')
  await shot('sheet-source')
  await trusted.click('table-source-D4')
  await wait('getField("sheet-address").value==="D4" && getField("sheet-value").value==="31.5"')
  checks.source='Sheet1!D4'
  await click('sheet-tables')
  await button('.sh-tables','구조 수정')
  await wait('by("table-note")?.value==="행별 길이 측정"')
  await trusted.text('table-name','결과')
  await trusted.click('table-apply')
  await wait('!qa(".sh-dialog")')
  await click('sheet-tables')
  await button('.sh-tables','범위 다시 지정')
  await select('B2:D5')
  await button('.sh-bar','선택 범위 적용')
  await wait('by("table-range")?.value==="B2:D5"')
  await trusted.click('table-apply')
  await wait('!qa(".sh-dialog")')
  await save()
  assert.equal(await evaluate('saves.at(-1).tables[0].name'),'결과')
  assert.equal(await evaluate('saves.at(-1).tables[0].spec.note'),'행별 길이 측정')
  assert.equal(await evaluate('saves.at(-1).tables[0].range_a1'),'B2:D5')
  assert.equal(await evaluate('saves.at(-1).tables[0].id'),initial.id)
  checks.resized='B2:D5'
  await select('F2')
  const png=join(files,'tiny.png')
  writeFileSync(png,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'))
  await file('[data-testid=sheet-image-input]',png)
  await save()
  await wait('getField("sheet-image")?.naturalWidth===1')
  checks.image=await evaluate('saves.at(-1).body.workbook.images[0].anchor')
  assert.deepEqual(checks.image,{row:1,col:5,width:1,height:1})
  await click('more')
  await click('export-xlsx')
  for(let i=0;i<120&&!readdirSync(files).some(f=>f.endsWith('.xlsx'));i++) await delay(100)
  const filename=readdirSync(files).find(f=>f.endsWith('.xlsx'))
  assert(filename)
  const path=join(files,filename)
  const bytes=Uint8Array.from(readFileSync(path)).buffer
  await inspectPackage(bytes,true)
  writeFileSync(join(evidence,'sheet-browser.xlsx'),new Uint8Array(bytes))
  const excel=new ExcelJS.Workbook()
  await excel.xlsx.load(bytes)
  const sheet=excel.worksheets[0]
  assert.equal(sheet.getCell('D3').formula,'SUM(C3:C4)')
  assert.equal(sheet.getCell('D3').result,1.5)
  assert.equal(sheet.getCell('C4').value,0)
  assert.equal(sheet.getImages()[0].range.tl.col,5)
  await file('[data-testid=import-xlsx]',path)
  await wait('by("name-input")')
  await evaluate('setField(by("name-input"),"다시 연 통합 문서")')
  await trusted.click('name-confirm')
  await wait('!by("name-confirm")')
  await wait('saves.at(-1).name==="다시 연 통합 문서" && getField("sheet-image")?.naturalWidth===1')
  assert.equal(await evaluate('saves.at(-1).tables.length'),0)
  await select('D3')
  await wait('getField("sheet-value").value==="=SUM(C3:C4)"')
  await shot('sheet-reopened')
  checks.xlsx='PASS'
  await select('B3:D4')
  await press('getField("sheet-table-add")')
  await wait('by("table-note") && by("table-range")?.value==="B3:D4"')
  assert.equal(await evaluate('qa(".sh-dialog").querySelectorAll("select,details").length'),0)
  await shot('sheet-structure')
  await key('Escape')
  await wait('!qa(".sh-dialog")')
  checks.ambiguous='PASS'
  const tab=await evaluate('saves[0].id')
  await click('tab-'+tab)
  await select('D4')
  await press('getField("sheet-tables")')
  await button('.sh-tables','제거')
  await save()
  assert.equal(await evaluate('saves.at(-1).tables.length'),0)
  assert.equal(await evaluate('getField("sheet-value").value'),'31.5')
  checks.removed='PASS'
  const count=await evaluate('saves.length')
  await press('qa(".tab.active button:nth-child(2)")')
  await wait('!by("tab-"+saves[0].id)')
  await click('tree-'+tab)
  await wait('getField("sheet-image")?.naturalWidth===1')
  await delay(790)
  await click('save')
  await delay(720)
  assert.equal(await evaluate('saves.length'),count,'다시 연 깨끗한 시트에 저장 요청이 발생했습니다.')
  checks.clean='PASS'
  unlinkSync(path)
  unlinkSync(png)
  rmdirSync(files)
  assert.equal(stats.consoleErrors,0)
})
writeFileSync(out,JSON.stringify({checks,stats},null,2))
console.log({checks,stats})
