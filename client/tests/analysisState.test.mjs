import test from 'node:test'
import assert from 'node:assert/strict'
import {checkedEnvironment,environmentActions} from '../src/analysisState.ts'

test('ENV-01 호스트 설치 상태와 구버전 존재 여부는 명확한 불리언만 허용한다',()=>{
  const valid={installed:true,legacy:false}
  assert.deepEqual(checkedEnvironment({...valid,extra:123}),valid)
  for(const invalid of [null,{},false,{installed:true},{legacy:true,installed:'false'},{installed:true,legacy:1}])
    assert.throws(()=>checkedEnvironment(invalid))
})

test('ENV-01 구버전 정리는 현재 환경 준비와 명시적인 구버전 확인을 모두 요구한다',()=>{
  assert.deepEqual(environmentActions(undefined,true),{canRepair:false,canCleanup:false})
  assert.deepEqual(environmentActions(undefined,false,'ENV_CORRUPT'),{canRepair:true,canCleanup:false})
  for(const installed of [false,true])for(const legacy of [false,true]){
    const status={installed,legacy}
    assert.deepEqual(environmentActions(status,false),{canRepair:true,canCleanup:installed&&legacy})
    assert.equal(environmentActions(status,true).canCleanup,false)
    assert.equal(environmentActions(status,true).canRepair,false)
    for(const error of ['BUSY','ENV_CORRUPT','DISK_LOW','UNKNOWN'])
      assert.equal(environmentActions(status,false,error).canCleanup,false)
    assert.equal(environmentActions(status,false,'BUSY').canRepair,false)
  }
})
