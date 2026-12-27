// 실제 WebView2에 표시된 상태를 검증한다. 입력은 공용 CDP 클릭 경로와 WPF 승인 경로를 거친다.
import assert from 'node:assert/strict'
import {existsSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {resultReady} from './relay-check.mjs'

export async function observe({run}){
  // 조회 결과를 복사한 다음부터 실행 결과를 직접 누르기 전까지는 클립보드 호출이 없어야 한다.
  assert.equal(await run('window.copyAttempts.length'),1)
  await run(`window.actionClicks=[]
    document.addEventListener('click',e=>{
      const id=e.target.closest('button')?.dataset.testid
      if(id==='ai-copy-now'||id==='ai-result-copy')actionClicks.push({id,trusted:e.isTrusted})
    },true)
    window.trackSamples=[]
    window.progressWatch=new MutationObserver(()=>{
      const count=visible('ai-progress-count'),bar=count?.parentElement.querySelector('progress')
      if(bar&&bar.max===200&&trackSamples.at(-1)?.value!==bar.value){
        trackSamples.push({value:bar.value,text:count.textContent,spinner:!!visible('ai-execution')?.querySelector('.relay-spinner')})
      }
    })
    progressWatch.observe(visible('ai-feed'),{subtree:true,childList:true,characterData:true,attributes:true})
    true`)
}

export async function track({run,wait,screen}){
  // 최초 1회 또는 종료 직전 프레임 대신 중간 진행률과 단계명을 한 화면에 담는다.
  await wait(`(()=>{
    const count=visible("ai-progress-count"),bar=count?.parentElement.querySelector("progress")
    return bar?.max===200&&bar.value>=40&&bar.value<=160&&count.textContent.includes(" / 200 (")&&
      visible("ai-execution").innerText.includes("표본 검사")
  })()`)
  await run('visible("ai-progress-count").scrollIntoView({block:"nearest"});true')
  await screen('track')
}

async function output({run,click,wait,screen},id,eid,raw){
  assert.equal(await run('visible("'+id+'").title'),'verified.json')
  assert.equal(await run('visible("'+id+'").textContent.includes("확인하러 가기")'),true)
  await click(id)
  const entry='entry-output/'+eid+'/verified.json'
  await wait('visible("tab-data")?.getAttribute("aria-pressed")==="true"&&!!visible('+JSON.stringify(entry)+')')
  await wait('visible("data-folder")?.querySelector(".preview-pane.chosen .preview-body pre")?.textContent.length>0')
  assert.equal(await run('visible("data-folder").querySelector(".preview-body pre").textContent'),raw)
  await screen(id==='ai-output-chip'?'output-chip':'output-row')
}

export async function success(ctx,eid,raw){
  const {report,run}=ctx
  const rows=await run('progressWatch.disconnect();trackSamples')
  assert.ok(rows.some(r=>r.spinner&&r.value>0&&r.value<200))
  for(const {value,text} of rows)assert.equal(text,value+' / 200 ('+Math.floor(value/200*100)+'%)')
  const events=await run('nativeEvents.filter(e=>e.name==="execution_progress")')
  const phases=[...new Set(events.map(e=>e.phase))]
  for(const phase of ['env_check','staging','awaiting_approval','running'])assert.ok(phases.includes(phase),phase)
  assert.ok(events.some(e=>e.id===eid&&e.current===200&&e.total===200&&e.stage==='표본 검사'))
  report.timeline.track={total:200,completed:200,phases,samples:rows}
  assert.equal(await run('window.copyAttempts.length'),1)
  assert.equal(await run('visible("ai-execution").contains(visible("ai-output-open"))'),true)
  assert.equal(await run('!!visible("ai-output-chip")'),false)
  await output(ctx,'ai-output-open',eid,raw)
  report.timeline.row=true
}

export async function oneClick({run,report}){
  assert.deepEqual(await run('actionClicks'),[{id:'ai-copy-now',trusted:true}])
  assert.equal(await run('window.copyAttempts.length'),1)
  report.timeline.one_click=true
}

export async function finalAnswer(ctx,eid,raw,doc){
  const {report,run,click,wait,screen,sha}=ctx
  await wait('visible("ai-answer")?.contains(visible("ai-output-chip"))')
  assert.equal(await run('document.querySelectorAll("[data-testid=ai-output-chip]").length'),1)
  assert.equal(await run('!!visible("ai-copy-now")'),false)
  const history=await run(`[...document.querySelectorAll('[data-testid=ai-history]')].map(e=>({
    title:e.textContent,height:e.getBoundingClientRect().height
  }))`)
  assert.equal(history.length,3)
  assert.ok(history.every(r=>r.height>=27&&r.height<=29))
  for(const [i,label] of ['프롬프트 전달됨','조회 완료','실행 결과 전달됨'].entries())
    assert.ok(history[i].title.startsWith(label),history[i].title)
  report.timeline.history=history
  await run('visible("ai-history").scrollIntoView({block:"start"});true')
  await screen('history')
  await click('ai-history')
  await wait('!!document.querySelector(".modal .history-source")')
  assert.equal(sha(await run('document.querySelector(".modal .history-source").textContent')),report.timeline.first_digest)
  assert.equal(await run('!!visible("ai-copy")||!!visible("ai-copy-now")'),false)
  await click('qa-dialog-close')
  await wait('!document.querySelector(".modal .history-source")')
  assert.equal(await run('visible("tab-data").getAttribute("aria-pressed")'),'false')
  await output(ctx,'ai-output-chip',eid,raw)
  report.timeline.chip=true
  await click('tab-'+doc)
  await wait('visible("sheet-address")?.value==="E4"&&visible("sheet-value")?.value==="31.5"')
}

const failureCode=`import arkflow, sys

assert len(arkflow.inputs()) == 3
print("Checked sample input")
try:
    int("invalid sample")
except ValueError as error:
    print("ValueError:", error, file=sys.stderr)
    sys.exit(1)
`

export async function failureAndPicker(ctx){
  const {report,ready,run,click,wait,screen,sha,records,root,read,send,type,enter,attach,approvePython,preview}=ctx
  const before=readdirSync(records)
  assert.equal(before.length,1)
  const [prior]=before
  await click('ai-new')
  await click('ai-new-confirm')
  await wait('visible("ai-feed")?.dataset.attachments==="0"&&!visible("ai-execution")')
  await attach()
  await enter('입력 오류의 원문과 표준 출력을 구분해 확인해 주세요.')
  await preview('full')
  await enter('<arkflow_tool name="run_python">\n<meta>{"inputs":["src_01","src_02","tbl_01"],"explanation":"오류 표시를 확인합니다."}</meta>\n<code>\n'+failureCode+'</code>\n</arkflow_tool>')
  await ready('ai-approve')
  assert.equal(await run('visible("ai-proposal").querySelector("pre").textContent'),failureCode)
  assert.deepEqual(readdirSync(records),before)
  await click('ai-approve')
  const approval=approvePython(sha(failureCode),prior)
  await wait('visible("ai-execution")?.dataset.state==="failed"')
  await resultReady({ready,run,click})
  const changes=readdirSync(records).filter(item=>item!==prior)
  assert.equal(changes.length,1)
  const [eid]=changes,record=join(records,eid)
  const state=read(join(record,'state.json'))
  assert.equal(state.state,'failed')
  assert.equal(state.exit_code,1)
  assert.equal(state.code_sha256,sha(failureCode))
  assert.equal(existsSync(join(root,'.internal','staging',eid)),false)
  assert.equal(existsSync(join(root,'Data_Folder','output',eid)),false)
  assert.equal(sha(readFileSync(join(root,'Data_Folder','output',prior,'verified.json'))),report.execution.output_sha256)
  const stderr=readFileSync(join(record,'stderr.log'),'utf8')
  const stdout=readFileSync(join(record,'stdout.log'),'utf8')
  assert.match(stderr,/ValueError:.*invalid sample/)
  assert.match(stdout,/Checked sample input/)
  assert.equal(await run('!!visible("ai-output-open")'),false)
  await click('ai-log-summary')
  await ready('ai-log-text')
  assert.equal(await run('visible("ai-log-stderr").getAttribute("aria-selected")'),'true')
  assert.equal(await run('visible("ai-log-text").textContent'),stderr)
  await run('visible("ai-log-text").scrollIntoView({block:"nearest"});true')
  await screen('stderr')
  await click('ai-log-stdout')
  await wait('visible("ai-log-text")?.getAttribute("aria-label")==="stdout 원문"')
  assert.equal(await run('visible("ai-log-text").textContent'),stdout)
  report.timeline.stderr={raw:true,bytes:Buffer.byteLength(stderr),sha256:sha(stderr),approval}

  // 별도 빈 프로젝트에서 목록 로딩, 자료 없음, 검색 결과 없음의 표시와 실제 포커스를 구분한다.
  await click('project-switch')
  await click('qa-new-project')
  await type('name-input','Sample Empty')
  await click('name-confirm')
  await wait('visible("project-switch")?.textContent.includes("Sample Empty")&&!visible("name-input")')
  await click('ai-attach')
  await wait('visible("ai-attach-search")===document.activeElement&&!!visible("ai-pick-folder-Data_Folder 전체")')
  await wait(`['지정된 AI 표가 없습니다','작성된 메모가 없습니다'].every(s=>document.querySelector('.pick-list')?.innerText.includes(s))`)
  const focus=await run(`(()=>{
    const field=visible('ai-attach-search'),box=field.closest('.pick-filter')
    const style=getComputedStyle(box)
    return getComputedStyle(field).outlineStyle==='none'&&style.outlineStyle==='solid'
       &&parseFloat(style.outlineWidth)>0&&parseFloat(style.outlineOffset)<=-parseFloat(style.outlineWidth)
  })()`)
  assert.ok(focus)
  await screen('empty-picker')
  await type('ai-attach-search','Missing sample')
  await wait('visible("ai-pick-status")?.textContent==="일치하는 항목이 없습니다"')
  assert.equal(await run('document.querySelectorAll(".pick-list h4").length'),0)
  await screen('search')
  report.timeline.picker={empty:true,focus,no_match:true}
  for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
  await wait('!visible("ai-attach-search")')
}
