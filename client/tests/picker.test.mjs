import test from 'node:test'
import assert from 'node:assert/strict'
import {emptyHint,pickerNotice,searchFiles} from '../src/pickerLogic.ts'

const ready={isError:false,isPending:false,isFetching:false}

test('UI-05 첨부 검색 전 빈 표와 메모를 구별하고 검색 시 빈 섹션 안내를 숨긴다',()=>{
  assert.equal(emptyHint('table','',0,ready),'지정된 AI 표가 없습니다')
  assert.equal(emptyHint('memo','',0,ready),'작성된 메모가 없습니다')
  assert.equal(emptyHint('memo','없음',0,ready),'')
  assert.equal(emptyHint('table','',1,ready),'')
  for(const key of ['isPending','isFetching','isError'])assert.equal(emptyHint('table','',0,{...ready,[key]:true}),'')
})
test('UI-05 모든 조회 완료 전과 부분 오류·한도 초과 시 0건으로 확정하지 않는다',()=>{
  const notice=(status,count=0,limited=false)=>pickerNotice('내용',count,[ready,status,ready],limited)
  assert.equal(notice(ready),'일치하는 항목이 없습니다')
  assert.equal(notice(ready,1),'')
  assert.match(notice({...ready,isFetching:true}),/검색 중/)
  assert.match(notice({...ready,isPending:true}),/검색 중/)
  assert.match(notice({...ready,isError:true}),/불러오지 못/)
  assert.match(notice(ready,0,true),/한도/)
})
test('UI-05 검색은 미확정 출력 제외, 결과와 폴더 한도 200 경계 구별',async()=>{
  const entries=(kind,n)=>Array.from({length:n},(_,i)=>({kind,name:'item'+i,path:'item'+i}))
  for(const n of [200,201]){
    const result=await searchFiles('item',async()=>({items:entries('file',n)}))
    assert.equal(result.items.length,200)
    assert.equal(result.truncated,n>200)
  }
  let visited=0
  const result=await searchFiles('x',async path=>{
    visited++
    assert.notEqual(path,'output')
    return {items:path?[]:[{kind:'folder',path:'output',name:'x'},...entries('folder',200)]}
  })
  assert.equal(visited,200)
  assert.deepEqual(result,{items:[],truncated:true})
})
