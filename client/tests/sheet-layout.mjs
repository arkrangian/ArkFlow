import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {chrome} from './chrome.mjs'

const checks=[]
let file
const stats=await chrome(async({send,wait,evaluate,evidence,shot})=>{
  file=join(evidence,'sheet-layout.json')
  async function pointer(id) {
    await wait('by("'+id+'") && !by("'+id+'").disabled')
    await wait(`(()=>{const t=by("${id}"),r=t.getBoundingClientRect();return t.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`)
    const {x,y}=await evaluate('(()=>{const r=by("'+id+'").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()')
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y})
    for (const type of ['mousePressed','mouseReleased'])
      await send('Input.dispatchMouseEvent',{type,button:'left',x,y,clickCount:1})
  }
  async function create(id,title) {
    await pointer(id)
    await wait('by("name-input")')
    await evaluate('setField(by("name-input"),"'+title+'")')
    await pointer('name-confirm')
    await wait('!by("name-input")')
  }
  await create('new-project','레이아웃 시험')
  await pointer('new-document')
  await create('new-sheet','범위')
  await wait('by("ai-open") && by("sheet-size") && qa(".univer-host canvas") && by("format-size")')
  await evaluate('document.fonts.ready.then(()=>true)')
  // 사용자가 중앙 패널을 축소한 폭에서 각 그룹이 잘리지 않고 표시되는지 확인한다.
  for (const width of [280,315,355,426,530,630,705,740,795,900,1024,1200]) {
    const result=await evaluate(`(async()=>{
      const area=qa('.view.active .sh-shell')
      area.style.width='${width}px'
      for(let n=0;n<4;n++) await new Promise(requestAnimationFrame)
      const bar=area.querySelector('.format-bar'), aux=area.querySelector('.sh-bar')
      const targets=[...bar.querySelectorAll('button,select')].map(t=>t.getBoundingClientRect())
      return {width:${width},format:bar.scrollWidth-bar.clientWidth,aux:aux.scrollWidth-aux.clientWidth,
        height:bar.offsetHeight,items:targets.length,more:!!by('format-more'),
        min:Math.min(...targets.flatMap(t=>[t.width,t.height]))}
    })()`)
    checks.push(result)
  }
  await evaluate('qa(".view.active .sh-shell").style.width=""')
  await wait('by("format-merge")?.textContent.includes("병합")')
  await shot('format-expanded')
  console.log(checks)
  for(const item of checks) {
    assert.ok(item.format<=1 && item.aux<=1 && item.min>=28,JSON.stringify(item))
    if(item.width>=740) assert.ok(item.items===19&&!item.more,JSON.stringify(item))
  }
})
writeFileSync(file,JSON.stringify({checks,stats},null,2))
