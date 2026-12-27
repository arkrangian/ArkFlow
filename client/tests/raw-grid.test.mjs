import test from 'node:test'
import assert from 'node:assert/strict'
import {adjust,parseRange,rawSpec,reference,sourceAddress,validateRange} from '../src/sheet/tables.ts'

const table = {
  id:'table', sheet_id:'sheet', layout_type:'raw_grid', name:'표 1',
  range_a1:'D4:H8', spec:{note:'자유 영역'}
}
const edit = (axis,start,count,remove=false)=>({axis,start,count,remove,sheet:table.sheet_id})

test('TBL-01: 자유 영역 한 셀, 한 행, 병합 포함, 중첩 및 상한',()=>{
  const range = (range_a1,grid={},others=[])=>reference(validateRange(grid,{...table,range_a1},others))
  assert.equal(range('A1'),'A1:A1')
  assert.equal(range('A1:J1'),'A1:J1')
  assert.equal(range('A1:A250000'),'A1:A250000')
  assert.throws(()=>range('A1:A250001'),/범위/)
  const merged = {mergeData:[parseRange('C2:F4')]}
  assert.equal(range('A1:G4',merged),'A1:G4')
  assert.throws(()=>range('C2:D4',merged),/병합/)
  assert.throws(()=>range('D4',{},[{...table,id:'other'}]),/겹/)
})

test('TBL-01: 자유 영역 한 줄 메모만 보존하고 빈 메모는 생략',()=>{
  for (const note of [undefined,null,'','   ']) assert.deepEqual(rawSpec(note),{})
  assert.deepEqual(rawSpec('  한 줄  '),{note:'한 줄'})
  const limit = '표'.repeat(500)
  assert.deepEqual(rawSpec(limit),{note:limit})
  for(const note of [limit+'1','앞\n뒤','탭\t문자','x\u0000','\u2028','\u2029','\ud800']) assert.throws(()=>rawSpec(note),/메모/)
})

test('TBL-04: 자유 영역 행·열 삽입과 삭제 시 남은 셀과 메모를 정확히 추적',()=>{
  for (const axis of ['row','col']) {
    for (let start=0;start<=9;start++) for (let count=1;count<=10;count++) for (const remove of [true,false]) {
      const after=adjust(table,edit(axis,start,count,remove))
      const survivors=[3,4,5,6,7]
        .filter(i=>!remove || i<start || i>=start+count)
        .map(i=>i<start ? i : i+(remove ? -count : count))
      if (!survivors.length) {
        assert.deepEqual(after,{...table,spec:{...table.spec,needs_review:true}})
        continue
      }
      const expected=parseRange(table.range_a1)
      const side=axis==='row'?'Row':'Column'
      expected['start'+side]=survivors[0]
      expected['end'+side]=survivors.at(-1)
      assert.deepEqual(after,{...table,range_a1:reference(expected)})
    }
    const single=adjust(table,edit(axis,3,4,true))
    assert.equal(single.spec.needs_review,undefined)
    assert.equal(adjust(single,edit(axis,3,1,true)).spec.needs_review,true)
  }
  assert.equal(adjust(table,edit('sheet',0,1,true)).spec.needs_review,true)
  assert.equal(adjust(table,{...edit('sheet',0,1,true),sheet:'other'}),table)
})

test('INP-02: 출처에는 실제 행 번호와 이스케이프된 시트명을 사용',()=>{
  assert.equal(sourceAddress('Sheet1','E4'),'Sheet1!E4')
  assert.equal(sourceAddress('표_1','AA100'),'표_1!AA100')
  assert.equal(sourceAddress("팀 A's","E4"),"'팀 A''s'!E4")
  assert.equal(sourceAddress('표!결과','G8'),"'표!결과'!G8")
})
