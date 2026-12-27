import {chrome} from './chrome.mjs'
import assert from 'node:assert/strict'
import {readdirSync,readFileSync,writeFileSync,mkdtempSync,unlinkSync,rmdirSync} from 'node:fs'
import {join} from 'node:path'
import ExcelJS from 'exceljs'
import {inspectPackage} from '../src/sheet/zip.ts'

let out=''
const checks={}
const stats=await chrome(async({wait,click,key,send,shot,evaluate,stats,evidence,delay,size})=>{
  out=join(evidence,'sheet-toolbar.json')
  await size(1920,980)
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
    await wait(current)
    await evaluate(current+'.focus();setField('+current+','+JSON.stringify(text)+')')
    await delay(55)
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
  const save=async()=>{
    const n=await evaluate('saves.length')
    await click('save')
    await wait('saves.length==='+ (n+1)+' && qa(".view.active").dataset.state==="ready"',8000)
  }
  await click('new-project')
  await evaluate('setField(by("name-input"),"품질 검토")')
  await click('name-confirm')
  await click('new-document')
  await click('new-sheet')
  await evaluate('setField(by("name-input"),"시료 측정표")')
  await click('name-confirm')
  await wait('getField("sheet-address") && qa(".univer-host canvas")')
  await delay(510)
  const action=id=>press('getField("format-'+id+'")')
  const state=(id,pressed=true)=>wait('getField("format-'+id+'").getAttribute("aria-pressed")==="'+pressed+'"',3000)
  const dropdown=async(id,val)=>{
    const field='getField("format-'+id+'")'
    await evaluate('var choice='+field+';choice.value='+JSON.stringify(val)+';choice.dispatchEvent(new Event("change",{bubbles:true}))')
    await delay(140)
  }
  await wait('getField("format-size").value==="11"')
  await write('B2','시료별 측정 결과')
  await select('B2:G3')
  await action('merge')
  await state('merge')
  await action('undo')
  await state('merge',false)
  await action('redo')
  await state('merge')
  await action('unmerge')
  await state('merge',false)
  await select('B2:G3')
  await action('merge')
  await action('horizontal-center')
  await action('vertical-middle')
  await action('bold')
  await action('italic')
  await dropdown('size','16')
  await action('fill')
  await press('qa(\'.color-menu [aria-label="#bae6fd"]\')')
  await action('fontColor')
  await press('qa(\'.color-menu [aria-label="#0369a1"]\')')
  for(const id of ['merge','horizontal-center','vertical-middle','bold','italic']) await state(id)
  await wait('getField("format-size").value==="16"')
  await write('B5','12.3')
  await write('C5','0')
  await select('B5:C5')
  await action('merge')
  await wait('document.body.innerText.includes("좌상단 이외")')
  await state('merge',false)
  await action('borders')
  await action('horizontal-right')
  await state('horizontal-right')
  await dropdown('number','#,##0.00')
  await wait('getField("format-number").value==="#,##0.00"',3000)
  await action('moreDecimals')
  await wait('getField("format-number").value==="#,##0.000"',3000)
  await action('lessDecimals')
  await wait('getField("format-number").value==="#,##0.00"',3000)
  const values=[
    ['길이 (mm)','편차 (mm)','시료','온도 (°C)','중량 (g)','상태'],
    [12.3,0,'A-01',21.7,47.1,'적합'],
    [12.4,0.1,'A-02',21.8,47.2,'적합'],
    [12.1,-0.2,'A-03',21.9,47.1,'검토'],
    [12.35,0.05,'A-04',22.1,47.4,'적합'],
    [12.33,0.03,'A-05',21.9,47.3,'적합'],
    [12.3,0,'A-06',22,47.5,'적합'],
  ]
  for(const [r,row] of values.entries())for(const [col,val] of row.entries()){
    if(r!==1||col>=2) await write(String.fromCharCode(66+col)+(4+r),val)
  }
  const color=async(id,val)=>{
    await action(id)
    await press('qa(\'.color-menu [aria-label="'+val+'"]\')')
  }
  await select('B4:G10')
  await action('borders')
  await action('vertical-middle')
  await select('B4:G4')
  await action('bold')
  await action('horizontal-center')
  await color('fill','#0f172a')
  await color('fontColor','#ffffff')
  await select('B5:C10')
  await dropdown('number','#,##0.00')
  await action('horizontal-right')
  await select('D5:G10')
  await action('horizontal-center')
  await select('G5:G10')
  await color('fill','#ecfdf5')
  await color('fontColor','#047857')
  await select('G7')
  await color('fill','#fff7ed')
  await color('fontColor','#c2410c')
  await save()
  const tab=await evaluate('saves[0].id')
  await press('qa(".tab.active button:nth-child(2)")')
  await wait('!by("tab-"+saves[0].id)')
  await click('tree-'+tab)
  await wait('getField("sheet-address") && qa(".univer-host canvas")')
  await delay(640)
  await select('B2:G3')
  for(const id of ['merge','horizontal-center','vertical-middle','bold','italic']) await state(id)
  await wait('getField("format-size").value==="16" && getField("sheet-value").value==="시료별 측정 결과"')
  await size(1712,808)
  await wait('!qa("[data-sonner-toast]")',9000)
  await shot('sheet-format')
  checks.reopen='B2:G3'
  checks.history='PASS'
  await select('C5')
  await wait('getField("sheet-value").value==="0"')
  await state('horizontal-right')
  checks.mergeGuard='PASS'
  await click('more')
  await click('export-xlsx')
  for(let i=0;i<120&&!readdirSync(files).some(f=>f.endsWith('.xlsx'));i++) await delay(100)
  const filename=readdirSync(files).find(f=>f.endsWith('.xlsx'))
  assert(filename)
  const path=join(files,filename)
  const bytes=Uint8Array.from(readFileSync(path)).buffer
  await inspectPackage(bytes,true)
  writeFileSync(join(evidence,'sheet-toolbar.xlsx'),new Uint8Array(bytes))
  const excel=new ExcelJS.Workbook()
  await excel.xlsx.load(bytes)
  const sheet=excel.worksheets[0]
  assert.equal(sheet.getCell('E3').master.address,'B2')
  const cell=sheet.getCell('B2')
  assert.equal(cell.value,'시료별 측정 결과')
  assert.equal(cell.font.size,16)
  assert.equal(cell.font.bold,true)
  assert.equal(cell.font.italic,true)
  assert.equal(cell.font.color.argb.toUpperCase(),'FF0369A1')
  assert.equal(cell.fill.fgColor.argb.toUpperCase(),'FFBAE6FD')
  assert.equal(cell.alignment.horizontal,'center')
  assert.equal(cell.alignment.vertical,'middle')
  assert.equal(sheet.getCell('C5').value,0)
  assert.equal(sheet.getCell('B5').border.bottom.style,'thin')
  assert.equal(sheet.getCell('B5').alignment.horizontal,'right')
  assert.equal(sheet.getCell('B5').numFmt,'#,##0.00')
  checks.xlsx='PASS'
  unlinkSync(path)
  rmdirSync(files)
  assert.equal(stats.consoleErrors,0)
})
writeFileSync(out,JSON.stringify({checks,stats},null,2))
console.log({checks,stats})
