import test from 'node:test'
import assert from 'node:assert/strict'
import {attachmentPlan,isOutput,savedSelection,canMention,visibleChips,overlap,source,targetKey,importSkill,checkedPrompt,submission,reviewScope} from '../src/assistantLogic.ts'

test('UI-05 직접 입력한 @ · 메일 내부 · 응답 · 조합 중 구분',()=>{
  assert(canMention('@',0,false,false))
  assert(canMention('대상 @',3,false,false))
  assert(!canMention('a@',1,false,false))
  assert(!canMention('@',0,true,false))
  assert(!canMention('@',0,false,true))
  assert(!canMention('가',0,false,false))
})

test('UI-05 두 줄 칩에서 +N 버튼까지 포함한 마지막 표시 개수',()=>{
  const chips=[70,70,70,70,70,70],extra=[40,40,40,40,40,40]
  assert.equal(visibleChips(300,[45,95],chips,extra),6)
  assert.equal(visibleChips(220,[45,95],chips,extra),3)
  assert.equal(visibleChips(144,[45,95],chips,extra),0)
  assert.equal(visibleChips(150,[45,95],chips,extra),1)
})
test('INP-01 폴더 트리 중복과 독립 폴더 동명 파일',()=>{
  const a={kind:'folder',path:'Group_A',entry_version:'1'}
  const f=source({kind:'file',path:'group_a/sub/a.csv',entry_version:'2',size_bytes:120})
  assert(overlap(a,f))
  assert(overlap(f,a))
  assert(overlap({...a,path:''},f))
  assert(!overlap({...a,path:'Group_B'},f))
  assert(!overlap({...a,path:'Group'},f))
  assert.equal(targetKey(a),targetKey({...a,path:'group_a'}))
  assert.notEqual(targetKey({kind:'table',table_id:'X'}),targetKey({kind:'memo',document_id:'X'}))
  assert.deepEqual(Object.keys(f),['kind','path','entry_version'])
})
test('INP-01 여러 첨부의 선택 순서와 원본 버전 보존 · 중복 제거 후 20개 상한',()=>{
  const file=(value,version='2')=>({kind:'file',path:'a/'+value,entry_version:version})
  const current=[file('A','1'),{kind:'memo',document_id:'m',version:5}]
  const incoming=[file('a'),file('first'),file('FIRST'),file('b')]
  assert.deepEqual(attachmentPlan(current,incoming),[...current,file('first'),file('b')])
  assert.equal(current.length,2)
  assert.throws(()=>attachmentPlan(current,[file('a')]),/이미|새로/)
  const many=Array.from({length:18},(_,i)=>file(String(i)))
  assert.equal(attachmentPlan(current,[...many,...many]).length,20)
  assert.throws(()=>attachmentPlan(current,[...many,file('z')]),/20개/)
})
test('INP-01 신규·기존 부모와 자식 양방향 겹침 및 결과 경로 차단',()=>{
  const folder={kind:'folder',path:'Group',entry_version:'1'}
  const child={kind:'file',path:'group/sub/a.csv',entry_version:'2'}
  for(const [a,b] of [[folder,child],[child,folder]]){
    assert.throws(()=>attachmentPlan([],[a,b]),/겹칩니다/)
    assert.throws(()=>attachmentPlan([a],[b]),/겹칩니다/)
  }
  for(const path of ['output','Output/folder','OUTPUT/r/test.csv']){
    assert(isOutput(path))
    assert.throws(()=>attachmentPlan([],[{...child,path}]),/확정/)
  }
  assert(!isOutput('output-new'))
  assert(!isOutput('source/output/item.csv'))
})
test('SKL-01 UTF-8 스킬 왕복 · 제목 없음 · 64 KiB · 비정상 자료',()=>{
  const encode=text=>new TextEncoder().encode(text).buffer
  assert.deepEqual(importSkill('note.md',encode('# 표준\n첫 줄\n끝\n')),{name:'표준',body:'첫 줄\n끝\n'})
  assert.deepEqual(importSkill('note.md',encode('메모')),{name:'note',body:'메모'})
  assert.equal(importSkill('note.md',encode('a'.repeat(65536))).body.length,65536)
  assert.throws(()=>importSkill('note.md',encode('a'.repeat(65537))))
  assert.throws(()=>importSkill('note.md',new Uint8Array([255]).buffer))
  assert.throws(()=>importSkill('note.txt',encode('body')))
})
test('BUD-01 UTF-16 전달 직전 239999/240000/240001 및 범위 대조',()=>{
  const targets=[{id:'memo_01'}]
  for(const n of [239999,240000,240001]){
    const prompt={text:'📝'.repeat(119999)+'a'.repeat(n-239998),utf16_units:n,attachments:targets}
    if(n>240000)assert.throws(()=>checkedPrompt(prompt,targets))
    else assert.equal(checkedPrompt(prompt,targets).text.length,n)
    assert.throws(()=>checkedPrompt(prompt,[{id:'memo_02'}]))
    assert.throws(()=>checkedPrompt({...prompt,utf16_units:n-1},targets))
  }
})

test('INP-01 같은 직접 입력의 재시도만 직접 ID와 멱등성 키를 함께 유지',()=>{
  const scope={conversation_id:'a',generation:1}
  const first=submission(scope,'원문')
  assert.ok(first.body.direct_id)
  assert.notEqual(first.key,first.body.direct_id)
  assert(!('turn_id' in first.body))
  assert.strictEqual(submission(scope,'원문',undefined,first),first)
  for(const changed of [submission(scope,'교정',undefined,first),submission({...scope,generation:2},'원문',undefined,first),
    submission({...scope,conversation_id:'b'},'원문',undefined,first)]){
    assert.notEqual(changed.key,first.key)
    assert.notEqual(changed.body.direct_id,first.body.direct_id)
  }
  const turn=submission(scope,'원문','turn',first)
  assert(!('direct_id' in turn.body))
  assert.equal(turn.body.turn_id,'turn')
  assert.notEqual(first.key,turn.key)
})

test('INP-01 원본 재확인 대기 중에는 이전 첨부 표시명만 남기고 결과 권한은 제거',()=>{
  const target={kind:'file',path:'a',entry_version:'old'}
  const review=reviewScope({attachments:[{label:'원본'},{label:'결과'}],skill_id:null},
    [target,{kind:'result',reference_id:'expired'}])
  assert.deepEqual(review.selection,[{target,label:'원본'},{label:'결과'}])
  assert.equal(review.skill_id,null)
})

test('TBL-01 · 저장 전 선택 키를 실제 ID로 해석하고 같은 시트에서 사라진 표도 권한 폐기로 판정',()=>{
  const before={id:'doc',project_id:'p',version:1,tables:[{id:'removed'}]}
  const table={id:'server',client_key:'new',document_id:'doc',good_version:2,attempted_version:2,spec:{}}
  const saved={...before,version:2,tables:[table]}
  const attached={kind:'table',version:1,table_id:'removed'}
  assert.deepEqual(savedSelection(before,saved,'new',[attached]),{table,revoked:true})
  assert.deepEqual(savedSelection(before,saved,'server',[{...attached,table_id:'other'}]),{table,revoked:false})
  assert.deepEqual(savedSelection(saved,saved,'server',[{...attached,table_id:'server',version:2}]),{table,revoked:false})
  for(const patch of [{good_version:1},{attempted_version:1},{spec:{needs_review:true}},{error_code:'CALC_PENDING'},{document_id:'other'}])
    assert.equal(savedSelection(before,{...saved,tables:[{...table,...patch}]},'new',[]).table,undefined)
  assert.throws(()=>savedSelection(saved,before,'new',[]))
  assert.throws(()=>savedSelection(before,{...saved,project_id:'other'},'new',[]))
})
