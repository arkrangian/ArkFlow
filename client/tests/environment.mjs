// ENV-01 · 웹 화면과 로컬 API는 실물, WebView2의 호스트 응답만 합성한다.
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {chrome} from './chrome.mjs'

const {version}=JSON.parse(readFileSync('../version.json','utf8'))
const {environment_sha256}=JSON.parse(readFileSync('../server/analysis.lock.json','utf8'))
const corrupt={code:'ENV_CORRUPT',stage:'InspectTree',diagnostic:
  'app='+version+' | stage=InspectTree | code=ENV_CORRUPT | env='+environment_sha256.slice(0,12)+' | detail=tree_invalid'}
let target
const result=await chrome(async({wait,send,key,evaluate:js,shot,stats,evidence})=>{
  target=join(evidence,'environment.json')
  async function click(id){
    const target='by('+JSON.stringify(id)+')'
    await wait(target+'&&!'+target+'.disabled')
    // 같은 실패 코드가 연속 도착해도 이전 진단의 복사 버튼을 누르지 않는다.
    const {x,y}=await js('(async()=>{let prev,last="";const end=performance.now()+10000;while(performance.now()<end){'+
      'await new Promise(requestAnimationFrame);const el='+target+';if(!el||el.disabled){prev=null;continue}'+
      'el.scrollIntoView({block:"nearest"});const rect=el.getBoundingClientRect();'+
      'const x=rect.x+rect.width/2,y=rect.y+rect.height/2,box=[x,y,rect.width,rect.height].join(",");'+
      'if(prev===el&&last===box&&el.contains(document.elementFromPoint(x,y)))return {x,y};'+
      'prev=el;last=box}throw Error("클릭 대상 확인 실패")})()')
    for(const type of ['mousePressed','mouseReleased'])
      await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1})
  }
  const requests='sent.filter(m=>m.command.startsWith("analysis_"))'
  let index=0
  async function answer(command,result,error){
    await wait(requests+'.length>'+index)
    const request=await js(requests+'['+index+']')
    index++
    assert.equal(request.command,'analysis_'+command)
    assert.deepEqual(request.payload,{})
    await js('deliver({data:'+JSON.stringify({request_id:request.request_id,ok:!error,result,error})+'})')
  }
  const idle=()=>wait('by("analysis-status")?.getAttribute("aria-busy")==="false"&&!by("analysis-refresh").disabled')
  const count=async()=>assert.equal(await js(requests+'.length'),index)
  const error=async code=>{
    await idle()
    await wait('by("analysis-error")?.dataset.code==='+JSON.stringify(code))
    assert.equal(await js('by("analysis-cleanup").disabled'),true)
    await count()
  }
  await click('settings')
  await wait('by("usage")')
  await count()
  await click('settings-analysis')
  await wait('by("analysis-status")')
  await js('window.card=by("analysis-status");true')
  await answer('status',{installed:false,legacy:true})
  await idle()
  assert.equal(await js('by("analysis-repair").textContent'),'분석 환경 설치')
  assert.equal(await js('by("analysis-cleanup").disabled'),true)
  await count()
  await click('analysis-repair')
  await wait('by("analysis-repair").disabled&&qa("[data-action-busy=true]")')
  await key('Escape')
  assert.equal(await js('card===by("analysis-status")'),true)
  await answer('repair',{installed:true,legacy:true})
  await idle()
  await wait('!by("analysis-cleanup").disabled')
  await count()
  await shot('environment-installed')

  await click('analysis-refresh')
  await wait('by("analysis-cleanup").disabled')
  await answer('status',undefined,corrupt)
  await error('ENV_CORRUPT')
  await shot('environment-repair')
  await js('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async s=>{window.copied=s}}});true')
  await click('diagnostic-copy')
  await wait('window.copied')
  assert.equal(await js('window.copied'),corrupt.diagnostic)
  // 직전 상태 조회의 오류를 해소한 다음, 새 설치 시도마다 진단을 대조한다.
  await click('analysis-refresh')
  await answer('status',{installed:true,legacy:true})
  await idle()
  await wait('!by("analysis-error")&&!by("analysis-cleanup").disabled')
  const probeCopies=[]
  for(const detail of ['output_probe_write_failed','output_probe_read_failed','output_probe_cleanup_failed']){
    const diagnostic='app='+version+' | stage=Probe | code=PATH_BLOCKED | env='+environment_sha256.slice(0,12)+' | detail='+detail
    await click('analysis-repair')
    await wait('by("analysis-status").getAttribute("aria-busy")==="true"&&!by("diagnostic-copy")')
    await answer('repair',undefined,{code:'PATH_BLOCKED',stage:'Probe',diagnostic})
    await error('PATH_BLOCKED')
    await js('window.copied=null')
    await click('diagnostic-copy')
    await wait('window.copied')
    assert.equal(await js('window.copied'),diagnostic)
    probeCopies.push(detail)
  }
  stats.probeCopies=probeCopies
  await js('delete navigator.clipboard')
  await click('analysis-repair')
  await answer('repair',undefined,{code:'BUSY'})
  await error('BUSY')
  assert.equal(await js('by("analysis-repair").disabled'),true)
  await click('analysis-refresh')
  await answer('status',undefined,corrupt)
  await error('ENV_CORRUPT')
  await click('analysis-repair')
  await answer('repair',{installed:true,legacy:true})
  await idle()
  await wait('!by("analysis-error")&&!by("analysis-cleanup").disabled')
  await count()
  await click('analysis-cleanup')
  await wait('by("analysis-repair").disabled&&by("analysis-cleanup").disabled')
  await answer('cleanup',{installed:true,legacy:false})
  await idle()
  await wait('by("analysis-status").dataset.legacy==="false"&&by("analysis-cleanup").disabled')
  assert.equal(await js('card===by("analysis-status")'),true)
  await count()
  stats.commands=await js(requests+'.map(m=>m.command)')
  assert.equal(stats.commands.filter(c=>c==='analysis_cleanup').length,1)
  Object.assign(stats,{installed:true,diagnosticCopy:true,blockedWhileBusy:true,explicitOnly:true,cardStable:true})
  await shot('environment-clean')
})
writeFileSync(target,JSON.stringify(result,null,2)+'\n')
console.log(result)
