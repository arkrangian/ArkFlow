// AUD-01. 배포된 웹 UI에서 원문과 클립보드를 실제 마우스로 확인한다.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'

const files={
  license:'LICENSE.txt',notice:'NOTICE.txt',web:'THIRD-PARTY-NOTICES.txt',
  server:'SERVER-NOTICES.txt',analysis:'ANALYSIS-NOTICES.txt',desktop:'DESKTOP-NOTICES.txt',
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const repository='https://github.com/arkrangian/ArkFlow'
let out
const result=await chrome(async ctx=>{
  const {stats,evidence,send,wait,evaluate,shot,key}=ctx
  const ui=await trustedActions(ctx)
  out=join(evidence,'about.json')
  stats.build=sha(readFileSync('dist/index.html'))
  stats.version=JSON.parse(readFileSync('../version.json','utf8')).version
  const history=()=>send('Page.getNavigationHistory')
  const before=await history()
  const id=name=>'qaShown('+JSON.stringify(name)+')'
  const press=async name=>{
    await ui.ready(name)
    await evaluate(id(name)+'.scrollIntoView({block:"nearest",behavior:"instant"})')
    await ui.click(name)
  }
  await press('settings')
  await press('settings-about')
  await wait("qaShown('about-version')&&qaShown('about-repository')")
  assert.equal(await evaluate("qaShown('about-version').textContent.trim()"),'v'+stats.version)
  const panel="qaShown('about-version').closest('[role=tabpanel]')"
  const header=await evaluate(panel+'.innerText')
  for(const label of ['ArkFlow','Personal AI Data Workspace','Apache License 2.0','Copyright 2026 arkrangian','주소 복사'])
    assert.ok(header.includes(label),label)
  stats.repository=await evaluate("qaShown('about-repository').textContent.trim()")
  assert.equal(stats.repository,repository)
  assert.equal(await evaluate(panel+'.querySelectorAll("a").length'),0)
  for(const part of Object.keys(files)){
    await ui.ready('about-'+part)
    assert.equal(await evaluate('!!'+id('about-'+part+'-text')),false)
  }
  const layers={web:'웹 UI',server:'로컬 서버',analysis:'분석 환경',desktop:'데스크톱 호스트 및 런타임'}
  const checkRow=async(part,open)=>{
    if(!layers[part])return
    const row=id('about-'+part)
    assert.equal(await evaluate(row+'.textContent.trim()'),layers[part])
    assert.equal(await evaluate(row+'.querySelector(".about-action")===null'),true)
    assert.equal(await evaluate(row+'.getAttribute("aria-expanded")'),String(open))
    const arrow=row+'.querySelector(".about-arrow")'
    assert.ok(await evaluate(arrow+'.getClientRects().length'))
    assert.equal(await evaluate('getComputedStyle('+arrow+').transform!=="none"'),open)
  }
  const terms=readFileSync('../NOTICE','utf8').trimEnd().split(/\r?\n/).slice(-2)
  assert.deepEqual(await evaluate('Array.from('+panel+'.querySelectorAll(".about-terms p"),p=>p.textContent)'),
    [...terms,'Microsoft Visual C++ Runtime에는 별도의 재배포 약관이 적용됩니다.'])
  for(const part of Object.keys(layers))await checkRow(part,false)
  await evaluate('document.fonts.ready.then(()=>true)')
  assert.ok(await evaluate(panel+'.scrollHeight<='+panel+'.clientHeight'),'첫 화면에서 면책 안내까지 보여야 합니다.')
  stats.header=await evaluate(`(()=>{
    const box=sel=>document.querySelector(".about-pane header "+sel).getBoundingClientRect()
    const center=r=>(r.top+r.bottom)/2
    const logo=box(".brand-mark"), title=box("h2"), version=box(".about-version"), subtitle=box("p")
    return {
      titleOffset:Math.abs(center(title)-center(version)),
      logoOffset:Math.abs(center(logo)-(title.top+subtitle.bottom)/2),
      subtitleGap:subtitle.top-title.bottom,
      leftOffset:Math.abs(title.left-subtitle.left)
    }
  })()`)
  const {titleOffset,logoOffset,leftOffset,subtitleGap}=stats.header
  assert.ok(titleOffset<=0.5&&logoOffset<=0.5&&leftOffset<=0.5,JSON.stringify(stats.header))
  assert.ok(subtitleGap>=0&&subtitleGap<=4,JSON.stringify(stats.header))
  await shot('about')
  stats.sha256=sha(readFileSync(join(evidence,'about.png')))

  // 화면에 실제 펼쳐진 텍스트의 UTF-8 바이트를 원본 및 빌드 산출물과 대조한다.
  stats.notices={}
  for(const [part,file] of Object.entries(files)){
    const button='about-'+part,pre=id(button+'-text')
    const original=readFileSync(join('public',file))
    assert.ok(original.length>0)
    assert.equal(sha(readFileSync(join('dist',file))),sha(original),file)
    if(part==='license'||part==='notice')
      assert.equal(sha(original),sha(readFileSync('../'+part.toUpperCase())),file)
    await press(button)
    await wait(pre+'?.textContent.length>0')
    await checkRow(part,true)
    assert.equal(await evaluate(pre+'.matches("pre")&&'+pre+'.childElementCount===0'),true,file)
    const content=await evaluate(pre+'.textContent')
    stats.notices[file]=sha(Buffer.from(content,'utf8'))
    assert.equal(stats.notices[file],sha(original),file)
    await press(button)
    await wait('!'+pre)
    await checkRow(part,false)
  }
  stats.terms=true
  stats.layerToggles=Object.keys(layers).length

  await send('Browser.setPermission',{permission:{name:'clipboard-read'},setting:'granted',origin:'https://arkflow.example'})
  await press('about-copy')
  await wait(`[...document.querySelectorAll('[data-sonner-toast] [data-title]')].some(el=>
    el.getClientRects().length && el.textContent==='저장소 주소를 복사했습니다.')`)
  stats.toast=true
  assert.equal(await evaluate('navigator.clipboard.readText()'),repository)
  assert.equal(await evaluate("!!qaShown('about-manual')"),false)
  stats.copied=true

  // 실패 경로만 Clipboard API 호출을 거절하고 나머지 UI는 동일하게 조작한다.
  await evaluate(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
    writeText:async()=>{throw new DOMException('복사 불가','NotAllowedError')}
  }});true`)
  try{
    await press('about-copy')
    await wait("qaShown('about-manual')?.readOnly")
    const input=id('about-manual')
    assert.equal(await evaluate(input+'.value'),repository)
    await press('about-manual')
    await key('a',2)
    assert.deepEqual(await evaluate('['+input+'.selectionStart,'+input+'.selectionEnd]'),[0,repository.length])
    stats.manualFallback=true
  }finally{await evaluate('delete navigator.clipboard')}
  assert.deepEqual(await history(),before)
  assert.equal(await evaluate(panel+'.querySelectorAll("a").length'),0)
  stats.noNavigation=true
})
writeFileSync(out,JSON.stringify(result,null,2)+'\n')
console.log(result)
