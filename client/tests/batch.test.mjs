import test from 'node:test'
import assert from 'node:assert/strict'
import {proposalSummary,resultTargets} from '../src/batchLogic.ts'

const common={conversation_id:'a',generation:2}
const scope={...common,attachments:[
  {id:'src_01',kind:'folder',label:'Group_A'},
  {id:'src_02',kind:'folder',label:'Group_B'},
  {id:'src_03',kind:'file',label:'sample.bin'},
  {id:'memo_01',kind:'memo',label:'설명'},
  {id:'tbl_01',kind:'table',label:'측정값'}
]}
const single={...common,kind:'run_local_tool',state:'pending_approval',inputs:['src_03'],tool_id:'convert',config_sha256:'a'.repeat(64)}
const batch={...single,inputs:['src_01','src_02'],selection_ref:'selection',batch_id:'batch',total_count:30,completed_count:14}

test('PAR-02 · TOOL-02 직접 도구, 테스트 전용·메모·표·코드 혼입 차단',()=>{
  assert.deepEqual(proposalSummary(single,scope),['src_03 · sample.bin'])
  for(const patch of [{kind:'tool_test'},{code:'pass'},{config_sha256:null},{selection_ref:'selection'},
    {inputs:['memo_01']},{inputs:['src_01']},{inputs:['tbl_01']},{inputs:['src_03','src_03']}])
    assert.throws(()=>proposalSummary({...single,...patch},scope))
})

test('BAT-01 · API-05 현재 범위의 폴더만 승인하고 다른 대화·세대·입력 ID는 거절',()=>{
  assert.deepEqual(proposalSummary(batch,scope),['src_01 · Group_A','src_02 · Group_B'])
  for(const patch of [{conversation_id:'b'},{generation:1},{state:'invalidated'},
    {selection_ref:null},{inputs:['src_02','src_03']},{inputs:['src_99']},{inputs:[]}])
    assert.throws(()=>proposalSummary({...batch,...patch},scope))
})

test('BAT-02 재개는 동일 배치 번호와 남은 입력이 필요',()=>{
  assert.equal(proposalSummary(batch,scope,'batch').length,2)
  assert.throws(()=>proposalSummary(batch,scope,'another'))
  for(const patch of [{total_count:201},{completed_count:-1},{completed_count:30},{batch_id:null}])
    assert.throws(()=>proposalSummary({...batch,...patch},scope,'batch'))
})

const file=(reference_id,label)=>({reference_id,kind:'result',label,expires_at:Date.now()+60000})
const a=file('a','selected_source'),b=file('b','converted_results')
const execution={state:'success',report:{state:'success',batch_id:'batch',outputs:Array(30)},references:[b,a]}

test('SEL-01 선별 원본 → 변환 결과 순서로 한 번에 연결',()=>{
  assert.deepEqual(resultTargets(batch,execution),[{kind:'result',reference_id:'a'},{kind:'result',reference_id:'b'}])
  assert.deepEqual(resultTargets(batch,{...execution,references:[{...a,expires_at:null},{...b,expires_at:null}]}),
    resultTargets(batch,execution))
  for(const references of [[a],[a,a],[a,{...b,reference_id:'a'}],[a,{...b,expires_at:0}],
    [a,{...b,kind:'selection'}],[a,{...b,label:'selection.json'}],[a,b,b]])
    assert.throws(()=>resultTargets(batch,{...execution,references}))
})

test('SEL-01 일부 성공분과 다른 배치의 참조는 집계에 연결하지 않음',()=>{
  for(const patch of [{state:'failed'},{state:'stopped'},{outputs:Array(14)},{batch_id:'another'}])
    assert.throws(()=>resultTargets(batch,{...execution,report:{...execution.report,...patch}}))
})
