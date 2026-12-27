import test from 'node:test'
import assert from 'node:assert/strict'
import {assistantOnEntry} from '../src/assistantPanel.ts'

const empty={messages:[],attachments:[],draft:'',reply:'',busy:false,reviewing:false,error:''}
test('UI-01 · 빈 대화는 시트 진입 때만 접힌다',()=>{
  for(const kind of [undefined,'data','memo'])assert.equal(assistantOnEntry(undefined,kind,empty),true)
  assert.equal(assistantOnEntry(undefined,'sheet',empty),false)
})
test('UI-01 · 대화, 첨부, 양쪽 초안, 승인·실행·확인 대기를 각각 보존한다',()=>{
  for(const [key,value] of Object.entries({
    messages:[{}],attachments:[{}],draft:' ',reply:'응답',review:{},waiting:{},preview:{},
    pending:{},reviewing:true,busy:true,error:'첨부 확인 필요'
  })){
    assert.equal(assistantOnEntry(undefined,'sheet',{...empty,[key]:value}),true,key)
  }
})
test('UI-01 · 직접 열기와 닫기 선택이 시트·메모·데이터 자동 상태보다 우선한다',()=>{
  for(const kind of [undefined,'data','memo','sheet']){
    assert.equal(assistantOnEntry(true,kind,empty),true)
    assert.equal(assistantOnEntry(false,kind,{...empty,draft:'질문'}),false)
  }
})
