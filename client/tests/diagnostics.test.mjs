import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {causeFor,checkedDiagnostic} from '../src/diagnostics.ts'

const {version}=JSON.parse(readFileSync(new URL('../../version.json',import.meta.url),'utf8'))
const line=(stage,code,detail)=>'app='+version+' | stage='+stage+' | code='+code+' | env=012345abcdef | detail='+detail

test('ENV-01 ISO-01 실행 단계별 한국어 안내와 제한된 진단 문자열',()=>{
  const messages=new Set()
  for(const [stage,code,detail] of [
    ['InspectPack','PACK_MISMATCH','pack_invalid'],['InspectTree','ENV_CORRUPT','tree_invalid'],
    ['Install','DISK_LOW','space_low'],['Probe','PATH_BLOCKED','output_probe_write_failed'],
    ['Stage','STAGE_FAILED','stage_failed'],['Run','ISOLATION_FAILED','isolation_failed'],
    ['ValidateOutput','INVALID_OUTPUT','output_invalid'],['Publish','RECOVERY_REQUIRED','recovery_needed'],
    ['Run','PROCESS_ERROR','process_error'],['Run','LIMIT','limit_reached']
  ]){
    const message=causeFor(code)
    assert.match(message,/[가-힣]/)
    assert(!messages.has(message))
    messages.add(message)
    const expected=line(stage,code,detail)
    assert.equal(checkedDiagnostic(version,code,stage,expected),expected)
  }
})

test('ENV-01 LOG-01 격리 출력 진단은 쓰기·검증·정리만 지정된 단계에서 경로 없이 복사',()=>{
  const inspect=text=>checkedDiagnostic(version,'PATH_BLOCKED','Probe',text)
  for(const detail of ['output_probe_write_failed','output_probe_read_failed','output_probe_cleanup_failed']){
    const safe=line('Probe','PATH_BLOCKED',detail)
    assert.equal(inspect(safe),safe)
    for(const extra of [' | path=folder/probe.csv',' | session_token=private','\n','\0']) {
      assert.equal(inspect(safe+extra),undefined)
    }
    assert.equal(checkedDiagnostic(version,'PATH_BLOCKED','Run',line('Run','PATH_BLOCKED',detail)),undefined)
    assert.equal(checkedDiagnostic(version,'DISK_LOW','Probe',line('Probe','DISK_LOW',detail)),undefined)
  }
  assert.equal(inspect(line('Probe','PATH_BLOCKED','output_probe_failed')),undefined)
  assert.equal(inspect(line('Probe','PATH_BLOCKED','output_probe_unknown_failed')),undefined)
  assert.equal(inspect(line('Probe','PATH_BLOCKED','access_denied')),line('Probe','PATH_BLOCKED','access_denied'))
})

test('LOG-01 구조 불일치 · 경로 · 추가 필드 · 임의 상태 요약의 클립보드 유입 방지',()=>{
  const sample=line('InspectTree','ENV_CORRUPT','unexpected_entry')
  const inspect=text=>checkedDiagnostic(version,'ENV_CORRUPT','InspectTree',text)
  assert.equal(inspect(sample),sample)
  for(const bad of [null,{},sample+' | nonce=private',sample+'\n',sample.replace('unexpected_entry','session_token'),
    sample.replace('unexpected_entry','folder/private.csv'),sample.replace('012345abcdef','0'.repeat(64)),
    sample.replace(version,'0'),sample.replace('InspectTree','Install'),sample.replace('ENV_CORRUPT','DISK_LOW')]){
    assert.equal(inspect(bad),undefined)
  }
  assert.equal(checkedDiagnostic(version,'ENV_CORRUPT','unknown',line('unknown','ENV_CORRUPT','tree_invalid')),undefined)
  assert.equal(causeFor('toString'),undefined)
})
