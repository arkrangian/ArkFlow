import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {readFileSync} from 'node:fs'
import {Session,CloseGate} from '../src/session.ts'
import {ApiError,api} from '../src/api.ts'
import {layout} from '../src/layoutMath.ts'
const noop=()=>{}
function fixture(){
  const s=new Session({version:1,id:'x'},noop)
  s.state='ready'
  s.editor={commit:async()=>{},snapshot:async()=>({body:{text:'내용'},tables:[],removed_table_ids:[]}),saved:noop}
  return s
}
test('UI-01 1279와 1280 경계·수동 선택·좁은 폭',()=>{
  const model=(w,wide=true,sidebar=true,manual=null)=>layout(w,true,wide,sidebar,manual,{left:238,right:440})
  assert.equal(model(1279).showLeft,false)
  assert.equal(model(1280).showLeft,true)
  assert.equal(model(1279,false).showLeft,true)
  assert.equal(model(1280,false,false).showLeft,false)
  assert.equal(model(1279,true,true,true).showLeft,true)
  assert.equal(model(620).overlay,true)
  for(let w=621;w<=1600;w++){
    const {available,panes,showLeft}=model(w)
    assert(panes[+showLeft]*available/100>=279.99)
  }
})
test('UI-01 첫 표시와 복원에서 같은 픽셀 폭을 유지하고 넓게 보기만 현재 폭을 따른다',()=>{
  for(const sizes of [{left:238,right:440},{left:266,right:482}]){
    for(const width of [1281,1440,1279,1280,1440]){
      const {leftPx,rightPx}=layout(width,true,false,true,null,sizes)
      assert.equal(leftPx,sizes.left)
      assert.equal(rightPx,sizes.right)
      const wide=layout(width,true,true,true,null,sizes)
      const space=width-(width>=1280?sizes.left+2:1)
      assert.equal(wide.rightPx,Math.min(.58*width,space-280))
    }
    assert.equal(layout(621,true,false,true,null,sizes).rightPx,340)
  }
})
test('UI-02 UI-03 로컬 폰트와 시트 스타일 격리',()=>{
  const css=readFileSync('src/workbench.css','utf8')
  assert.match(css,/@scope \(\.af\) to \(\.univer-host\)/)
  assert.match(css,/:focus-visible/)
  assert.equal(css.match(/\.woff2/g).length,2)
  assert.doesNotMatch(css,/https?:/)
  assert.doesNotMatch(readFileSync('src/utilities.css','utf8'),/preflight/)
})
test('EDT-01 저장 중 추가 변경 보존과 동일 탭 쓰기 직렬화',async t=>{
  const s=fixture(),requests=[]
  let resume
  t.mock.method(api,'write',async(p,m,draft)=>{
    requests.push(draft.expected_version)
    if(requests.length===1)await new Promise(resolve=>resume=resolve)
    return {id:'x',version:draft.expected_version+1}
  })
  assert.equal(await s.save(),false)
  s.touch()
  const first=s.save()
  await delay(5)
  s.touch()
  resume()
  await first
  assert(s.dirty)
  await Promise.all([s.save(),s.save(),s.save()])
  assert.deepEqual(requests,[1,2])
  assert.equal(s.state,'ready')
})
test('EDT-01 409 자동 덮어쓰기 차단',async t=>{
  const s=fixture()
  const write=t.mock.method(api,'write',async()=>{throw new ApiError(409,'VERSION_CONFLICT','버전')})
  s.touch()
  await assert.rejects(s.save())
  await assert.rejects(s.save())
  assert.equal(write.mock.calls.length,1)
  assert(s.dirty&&s.conflict)
  assert.equal(s.doc.version,1)
  assert.equal(s.state,'save_error')
})
test('EDT-02 숨은 탭의 지연 입력 확정과 이미지 실패 후 복구',async t=>{
  const a=fixture(),b=fixture()
  t.mock.method(api,'write',async()=>({version:2}))
  a.editor.commit=async()=>{await delay(2);a.touch()}
  b.editor.commit=async()=>{throw Error('이미지')}
  await a.save()
  await assert.rejects(b.save(),/이미지/)
  assert.equal(b.doc.version,1)
  assert.equal(a.doc.version,2)
  assert.equal(b.state,'save_error')
  b.editor.commit=async()=>b.touch()
  await b.save()
  assert.equal(b.state,'ready')
})
test('HST-02 시간 초과 이후 뒤늦은 완료가 새 종료 요청을 수락하지 않는다',async()=>{
  const replies=[],locks=[]
  const g=new CloseGate(b=>locks.push(b),(id,result)=>replies.push([id,result]))
  let release
  const old=g.run('one',()=>new Promise(resolve=>release=resolve),5)
  await delay(12)
  await g.run('two',async()=>false)
  release(true)
  await old
  assert.deepEqual(replies,[['one',false],['two',false]])
  assert.deepEqual(locks,[true,false,true,false])
})
test('HST-02 종료 취소 후 늦은 저장은 버전만 조정하며 새 변경을 잃지 않는다',async t=>{
  const s=fixture(),out=[]
  const g=new CloseGate(noop,(id,r)=>out.push(r))
  let resume
  t.mock.method(api,'write',()=>new Promise(resolve=>resume=resolve))
  s.touch()
  const save=g.run('a',live=>s.save(live))
  await delay(5)
  g.cancel('a')
  s.touch()
  resume({version:2})
  await save
  assert(s.dirty)
  assert.equal(s.doc.version,2)
  assert.deepEqual(out,[])
})
