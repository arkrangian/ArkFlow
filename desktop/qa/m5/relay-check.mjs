// 일반 회귀는 합성 기록 장치, 전용 설치본 인수는 실제 시스템 클립보드와 별도 복원 도우미를 사용한다.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {legacy} from './location.mjs'

export async function nativeClipboard({click,run,send},button,expected){
  await send('Page.bringToFront')
  assert.equal(await run('delete navigator.clipboard; typeof navigator.clipboard?.writeText'), 'function')
  const digest=createHash('sha256').update(expected.replaceAll('\r\n','\n')).digest('hex')
  const guard=spawn('powershell.exe',['-NoProfile','-STA','-File',join(import.meta.dirname,'clipboard.ps1'),'-Expected',digest],
    {windowsHide:true,stdio:['ignore','pipe','inherit']})
  const ended=once(guard,'exit')
  let events=''
  guard.stdout.on('data',b=>{events+=String(b)})
  await Promise.race([once(guard.stdout,'data'),ended])
  assert.ok(events.includes('READY'),'클립보드 원상 복구 준비를 확인하지 못했습니다.')
  try { await click(button) }
  finally {
    const [status]=await ended
    assert.equal(status,0)
    assert.ok(events.includes('MATCH_RESTORED'))
    await run("Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true});true")
  }
  return {button,utf16:expected.length,match:true,restored:true}
}

export async function copyPrompt({ready,click,run,wait,send,report},mode,{restore=false,manual=false,newInput=null}={}){
  const finish='!visible("ai-preview")&&visible("ai-reply")?.getAttribute("aria-pressed")==="true"'
  if(legacy){
    await ready('ai-copy')
    const text=await run('visible("ai-prompt-text").value')
    await click('ai-copy')
    await click('ai-copy-done')
    await wait(finish)
    return text
  }
  const check=async expected=>{
    await ready('ai-copy-now')
    assert.equal(await run('visible("ai-mode-info").dataset.mode'),expected)
    assert.equal(await run('!!visible("ai-preview")'),false)
    assert.equal(await run('!!visible("ai-full-context")'),expected==='delta')
    return Number(await run('visible("ai-mode-info").dataset.units'))
  }
  const omit=['<inventory>','<previous>','<current_code>','<memo>','<table>','ArkFlow 수동 중계 v2']
  const delta=text=>{
    for(const item of omit){
      if(item==='<inventory>'&&newInput){
        const inventories=[...text.matchAll(/<inventory>(.*?)<\/inventory>/gs)].map(m=>JSON.parse(m[1]).inputs)
        assert.deepEqual(inventories,[[newInput]])
        const samples=[...text.matchAll(/<sample>(.*?)<\/sample>/gs)].map(m=>JSON.parse(m[1]).input_id)
        assert.ok(samples.length>0&&samples.every(id=>id===newInput))
        assert.ok(text.includes('<scope_changed>'))
      }else assert.ok(!text.includes(item),item)
    }
  }
  let units=await check(mode)
  if(restore){
    assert.equal(mode,'delta')
    await click('ai-preview-again')
    await ready('ai-copy')
    const text=await run('visible("ai-prompt-text").value')
    assert.equal(text.length,units)
    delta(text)
    await click('qa-dialog-close')
    await wait('!visible("ai-preview")')
    await click('ai-full-context')
    await wait('visible("ai-mode-info")?.dataset.mode==="full"')
    units=await check('full')
    assert.ok(units>text.length)
    report.restored={delta_units:text.length,full_units:units}
  }
  await run(`window.copyAttempts=[]
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      async writeText(text){
        window.copyAttempts.push({text,active:navigator.userActivation.isActive})
        if(${manual})throw new DOMException('Denied','NotAllowedError')
      }
    }})
    true`)
  await click('ai-copy-now')
  await wait('window.copyAttempts.length>0')
  if(manual){
    await ready('ai-copy-done')
    await wait('(()=>{const t=visible("ai-prompt-text");return t&&t.selectionStart===0&&t.selectionEnd===t.value.length})()')
    assert.equal(await run('visible("ai-prompt-text").value===window.copyAttempts[0].text'),true)
    await click('ai-copy-done')
  }
  await wait(finish)
  const attempts=await run('window.copyAttempts')
  assert.equal(attempts.length,1)
  const [{text,active}]=attempts
  assert.ok(active)
  assert.equal(text.length,units)
  if(mode==='delta'&&!restore)delta(text)
  else assert.ok(text.includes('ArkFlow 수동 중계 v2'))
  ;(report.clipboard_probe??=[]).push({mode:restore?'full':mode,manual,units,gesture:active})
  return text
}

// 기준판과 이번 설치본 모두 결과 프롬프트가 자동으로 준비되어야 한다.
export async function resultReady({ready,run}){
  await ready('ai-copy-now')
  assert.equal(await run('!!visible("ai-result-copy")'),false)
  assert.equal(await run('visible("ai-copy-now").textContent.trim()'),'실행 결과 복사')
  const state=await run('visible("ai-copy-now").closest("[data-testid=ai-execution]")?.dataset.state')
  assert.ok(state==='success'||state==='failed')
}
