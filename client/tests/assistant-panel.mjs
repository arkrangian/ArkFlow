import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

let target
const result=await chrome(async ctx=>{
  const {stats,evidence,wait,evaluate,send,shot}=ctx
  const {click,text,name}=await trustedActions(ctx)
  target=join(evidence,'assistant-panel.json')
  const panel=open=>wait(open?"!!qaShown('ai-panel')&&!qaShown('ai-open')":"!!qaShown('ai-open')&&!qaShown('ai-panel')")
  const active=()=>evaluate("qa('.tab.active button').dataset.testid")
  async function create(kind,label){
    await click('new-document')
    await click('new-'+kind)
    await name(label)
    await wait(kind==='sheet'?"!!qa('.view.active canvas')":"!!qa('.view.active .memo-input')")
    return active()
  }
  async function tab(id,open){
    await click(id)
    await wait('qa(".tab.active button")?.dataset.testid==='+JSON.stringify(id))
    await panel(open)
  }
  async function clearInput(){
    await click('ai-input')
    await evaluate("qaShown('ai-input').select()")
    for(const type of ['rawKeyDown','keyUp'])await send('Input.dispatchKeyEvent',{
      type,key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8,nativeVirtualKeyCode:8})
    await wait("qaShown('ai-input')?.value===''")
  }

  await panel(true)
  await click('new-project')
  await name('패널 확인')
  const memo=await create('memo','작성 메모')
  await panel(true)
  const first=await create('sheet','기준값')
  await panel(false)
  await shot('assistant-auto-fold')
  await tab(memo,true)
  await click('open-data')
  await wait("!!qaShown('data-folder')")
  await panel(true)
  const data=await active()
  await tab(first,false)
  stats.sheetOnly=true

  // 입력 모드를 바꿔 숨겨진 초안도 보존하고 같은 탭에서는 취소 직후 접지 않는다.
  await tab(memo,true)
  await text('ai-input','질문 보호')
  await click('ai-reply')
  await tab(first,true)
  await click('ai-question')
  assert.equal(await evaluate("qaShown('ai-input').value"),'질문 보호')
  await clearInput()
  await click('ai-reply')
  await text('ai-input','응답 보호')
  await click('ai-question')
  const second=await create('sheet','비교값')
  await panel(true)
  await click('ai-reply')
  assert.equal(await evaluate("qaShown('ai-input').value"),'응답 보호')
  await clearInput()
  await click('ai-question')
  await tab(first,false)
  stats.drafts=true

  await tab(memo,true)
  await click('ai-attach')
  await click('ai-pick-memo-작성 메모')
  await wait("qaShown('ai-feed')?.dataset.attachments==='1'&&!qaShown('ai-attach').disabled")
  await tab(second,true)
  await click('ai-attachment-memo_01')
  await wait("qaShown('ai-feed')?.dataset.attachments==='0'&&!qaShown('ai-attach').disabled")
  await tab(first,false)
  stats.attachments=true
  await tab(data,true)
  await click('ai-reply')
  await text('ai-input','기록된 답변')
  await click('ai-send')
  await wait("qaShown('ai-answer')?.textContent.includes('기록된 답변')")
  await tab(second,true)
  await click('ai-new')
  await click('ai-new-confirm')
  await wait("!qaShown('ai-new-confirm')&&!qaShown('ai-answer')&&!qaShown('ai-attach').disabled")
  await tab(first,false)
  stats.messages=true

  await click('ai-open')
  await tab(second,true)
  await tab(memo,true)
  await tab(first,true)
  await click('ai-close')
  await tab(memo,false)
  await tab(data,false)
  await tab(second,false)
  stats.manualChoice=true
})
writeFileSync(target,JSON.stringify(result,null,2))
console.log(result)
