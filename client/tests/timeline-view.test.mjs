import test from 'node:test'
import assert from 'node:assert/strict'
import {phaseLabel,isFollowing,progressText,completedTitle} from '../src/timelineView.ts'

test('UI-05 이전 로그 열람 중에는 자동 스크롤 중지',()=>{
  const page={scrollHeight:2000,clientHeight:430,scrollTop:1522}
  assert.equal(isFollowing(page),true)
  assert.equal(isFollowing({...page,scrollTop:1100}),false)
  assert.equal(isFollowing({...page,scrollHeight:180}),true)
})
test('UI-05 준비 상태와 표시 가능한 진행률 구분',()=>{
  assert.deepEqual(['env_check','env_install','staging','awaiting_approval'].map(phaseLabel),
    ['분석 환경 확인 중…','최초 분석 환경 설치 중…','입력 파일 준비 중…','승인 창 확인 대기 중…'])
  assert.equal(progressText(12,200),'12 / 200 (6%)')
  assert.equal(progressText(1999,2000),'1,999 / 2,000 (99%)')
  assert.equal(progressText(200,200),'200 / 200 (100%)')
  for(const n of [undefined,NaN,0,Infinity,2])assert.equal(progressText(3,n),'')
})
test('UI-05 완료·조회·만료 단계는 원문과 별도 요약',()=>{
  const preview={title:'프롬프트 복사',prompt:{utf16_units:3842},copied:true}
  assert.equal(completedTitle(preview),'프롬프트 전달됨 · 3,842자')
  assert.equal(completedTitle({...preview,summary:'조회 완료 · list_files 16건'}),'조회 완료 · list_files 16건')
  assert.match(completedTitle({...preview,expired:true}),/만료/)
})
