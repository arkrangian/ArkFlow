import test from 'node:test'
import assert from 'node:assert/strict'
import {bounded, checkWorkbook, dimensionError, MAX_ROWS, MAX_COLUMNS} from '../src/sheet/bounds.ts'
import {parseRange} from '../src/sheet/tables.ts'

test('마지막 행·열 실행 취소 시 원래 선택 이력을 유지하고 경계를 보정한다', () => {
  for (const [before, after] of [['A1001:CV1001','A1000:CV1000'],['CW1:CW1000','CV1:CV1000'],['CU999:CW1001','CU999:CV1000']]) {
    const range = Object.freeze(parseRange(before))
    assert.deepEqual(bounded(range, 1000, 100), parseRange(after))
    assert.equal(bounded(range, 1001, 101), range)
  }
})

test('시트 크기의 행·열 한도는 끝 주소를 포함하며 한 칸 초과 시 원인을 안내한다', () => {
  assert.equal(dimensionError(MAX_ROWS, MAX_COLUMNS), undefined)
  assert.match(dimensionError(MAX_ROWS+1, 1), /1,048,576행/)
  assert.match(dimensionError(1, MAX_COLUMNS+1), /16,384열/)
})

test('빈 격자는 제외하고 시트 전체에서 데이터·서식 셀 100만 개까지 허용한다', () => {
  const row = Array(1000).fill({v:0})
  const full = {cellData:Array(1000).fill(row)}
  assert.doesNotThrow(()=>checkWorkbook({full,other:{cellData:{1:{2:null}}}}))
  assert.throws(()=>checkWorkbook({full,other:{cellData:{1:{2:{s:'color'}}}}}),/100만/)
})
