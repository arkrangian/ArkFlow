// UI-01. 제품 DOM을 고정 좌표와 대조한다. 기존 스냅샷을 기대값으로 읽지 않는다.
import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join} from 'node:path'

const viewports=[[1024,768,344],[1279,800,599],[1280,800,600],[1440,900,760]]
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
let out
const result=await chrome(async({wait,click,send,shot,size,evaluate,stats,evidence})=>{
  const trusted=await trustedActions({send,evaluate,wait})
  out=join(evidence,'visual.json')
  stats.version=JSON.parse(readFileSync('../version.json','utf8')).version
  stats.build=digest('dist/index.html')
  stats.sizes=[]
  const name=async text=>{
    await wait("by('name-input')")
    await evaluate('setField(by("name-input"),'+JSON.stringify(text)+')')
    await click('name-confirm')
    await wait("!by('name-input')")
  }
  await click('new-project');await name('레이아웃 검사')
  await click('new-document');await click('new-sheet');await name('표본')
  await wait('qa(".univer-host canvas")')
  await trusted.click('ai-open')
  await wait('by("ai-panel")')
  const browser=JSON.parse(readFileSync(join(evidence,'browser.json'),'utf8'))
  for(const [w,h,stage] of viewports){
    await size(w,h)
    const reference=[[w,38],[238,h-38],[stage,h-38],[440,h-38],[stage,38],[stage,36],[280,26]]
    const standard=await evaluate(`document.fonts.ready.then(()=>['.titlebar','.sidebar','.stage','.ai-pane','.tabs','.sh-bar','.cmd-pill'].map(s=>{
      const r=qa(s).getBoundingClientRect()
      return [Math.round(r.width),Math.round(r.height)]
    }))`)
    assert.deepEqual(standard,reference,String(w))
    assert.deepEqual(browser.layout.find(s=>s.w===w&&s.h===h)?.standard,standard)
    await shot('reference-'+w)
    stats.sizes.push({w,h,reference,standard,sha256:digest(join(evidence,'reference-'+w+'.png'))})
  }
})
writeFileSync(out,JSON.stringify(result,null,2)+'\n')
console.log(result.sizes.map(v=>v.w),'UI-01 PASS')
