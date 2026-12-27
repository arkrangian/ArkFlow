import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const {version}=JSON.parse(readFileSync(new URL('../../version.json',import.meta.url)))

// React가 처리한 주입 오류만 정해진 순서대로 한 번씩 별도 집계한다.
export function recoveryProbe(){
  const expected=['sheet','app']
  const seen=[]
  const expectError=description=>{
    const next=expected[seen.length]
    if(!next||description.split('\n')[0]!=='Error: QA_RENDER_'+next+'_private.tmp')return false
    seen.push(next)
    return true
  }
  const check=()=>{assert.deepEqual(seen,expected);return seen}
  return {expectError,check}
}

export async function checkBoundaries({send,evaluate,wait,shot}){
  // 응답 DTO의 렌더 시점 getter에서만 예외를 발생시킨다. 배포 코드에 시험 분기 없음.
  await evaluate(`(()=>{
    const json=Response.prototype.json
    window.qaFault=''
    window.qaCopies=[]
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      async writeText(text){qaCopies.push(text)}
    }})
    function inject(object,field,name){
      const value=object[field]
      Object.defineProperty(object,field,{enumerable:true,configurable:true,get(){
        if(window.qaFault===name)throw new Error('QA_RENDER_'+name+'_private.tmp')
        return value
      }})
    }
    Response.prototype.json=async function(){
      const dto=await json.call(this)
      if(dto?.kind==='sheet'&&dto.body)inject(dto,'body','sheet')
      if(new URL(this.url).pathname==='/api/v1/projects')dto?.items?.forEach(item=>inject(item,'name','app'))
      return dto
    }
    return true
  })()`)
  const {ready,click,text,name}=await trustedActions({send,evaluate,wait})
  async function checkCopy(which,index){
    await click('diagnostic-copy')
    await wait('qaCopies.length==='+index)
    assert.equal(await evaluate('qaCopies.at(-1)'),'app='+version+' | stage=Render | code='+which+'_RENDER_FAILED')
    assert.equal(await evaluate('document.body.innerText.includes("private.tmp")'),false)
  }

  await click('new-project')
  await name('복구 검증')
  if(!await evaluate("!!qaShown('new-document')"))await click('sidebar-toggle')
  await click('new-document')
  await click('new-memo')
  await name('메모')
  await text('memo-input','다른 탭 내용')
  await click('save')
  await wait("document.querySelector('.view.active')?.dataset.state==='ready'")
  const activeTab=()=>evaluate("document.querySelector('.tab.active button').dataset.testid")
  const memo=await activeTab()
  await click('new-document')
  await click('new-sheet')
  await name('시트')
  await wait("!!document.querySelector('.view.active canvas')")
  const sheet=await activeTab()
  await text('sheet-value','317')
  await click('save')
  await wait("document.querySelector('.view.active')?.dataset.state==='ready'&&qaShown('sheet-value')?.value==='317'")
  await text('sheet-value','419')
  await click('sheet-address')
  await wait("document.querySelector('.view.active')?.dataset.state==='dirty'")
  if(await evaluate("!!qaShown('ai-open')"))await click('ai-open')
  await text('ai-input','질문 초안')
  await click('sheet-address')
  await evaluate("window.qaFault='sheet'")
  await send('Input.insertText',{text:'1'})
  await ready('editor-recovery')
  await evaluate("window.qaFault=''")
  assert.equal(await evaluate("qaShown('editor-reopen').innerText"),'시트 다시 열기')
  assert.equal(await evaluate("qaShown('ai-input')?.value"),'질문 초안')
  await shot('recovery-sheet')
  await checkCopy('SHEET',1)
  await click(memo)
  await ready('memo-input')
  assert.equal(await evaluate("qaShown('memo-input').value"),'다른 탭 내용')
  await click(sheet)
  await click('editor-reopen')
  await click('reopen-cancel')
  await ready('editor-recovery')
  assert.equal(await evaluate("document.querySelector('.view.active').dataset.state"),'dirty')
  await click('editor-reopen')
  await click('reopen-confirm')
  await wait("qaShown('sheet-value')?.value==='317'&&!!document.querySelector('.view.active canvas')")
  assert.equal(await evaluate("document.querySelector('.view.active').dataset.state"),'ready')
  assert.equal(await evaluate("qaShown('ai-input')?.value"),'질문 초안')
  await shot('recovery-reopened')

  await evaluate("window.qaFault='app'")
  await click('sidebar-toggle')
  await ready('app-recovery')
  await evaluate("window.qaFault=''")
  await shot('recovery-app')
  await checkCopy('APP',2)
  await click('app-retry')
  await wait("qaShown('project-switch')?.innerText==='복구 검증'&&!qaShown('app-recovery')")
  return {tabIsolation:true,assistantDraft:true,diagnosticAllowlist:true,
    dirtyCancel:true,lastSavedValue:317,appRetry:true}
}
