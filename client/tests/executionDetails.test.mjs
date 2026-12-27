import test from 'node:test'
import assert from 'node:assert/strict'
import {defaultLogStream,logPagePath,logRange,outputTargets} from '../src/executionParts.ts'

test('UI-05 실패 후 오류가 수집된 경우에만 stderr 탭부터 표시',()=>{
  const report=(state,total)=>({state,log_stats:{stderr:{total_bytes:total}}})
  assert.equal(defaultLogStream(report('failed',3)),'stderr')
  assert.equal(defaultLogStream(report('failed',0)),'stdout')
  assert.equal(defaultLogStream(report('success',50)),'stdout')
  assert.equal(defaultLogStream(report('stopped',19)),'stdout')
})

test('LOG-02 스트림 분리 · UTF-8 경계의 서버 오프셋 · 보관량과 수집량 구분',()=>{
  assert.equal(logPagePath('sample','stderr',65534),'/executions/sample/log?stream=stderr&offset=65534&limit_bytes=65536')
  assert.equal(logPagePath('sample','stdout',0),'/executions/sample/log?stream=stdout&offset=0&limit_bytes=65536')
  const page={stored_bytes:4<<20,total_bytes:5<<20,next_offset:65534,eof:false}
  assert.equal(logRange(page,0),'앞부분 보관 4,194,304 B / 총 5,242,880 B · 1–65,534 B')
  assert.equal(logRange({...page,stored_bytes:0,eof:true},0),'보관된 로그 없음 / 총 5,242,880 B')
})

test('UI-05 현재 프로젝트의 확정된 일반 실행 출력만 파일 바로가기로 노출',()=>{
  const report={state:'success',outputs:[{path:'결과/요약.csv',size_bytes:304},{path:'../other.csv'},{path:'외부\\test.csv'}]}
  const item={project_id:'p1',execution_id:'e1',state:'success',report}
  assert.deepEqual(outputTargets(item,'p1'),[{label:'결과/요약.csv',path:'output/e1/결과/요약.csv',bytes:304}])
  assert.deepEqual(outputTargets(item,'p2'),[])
  for(const patch of [{report:null},{state:'failed'},{execution_id:'../e1'},{report:{...report,state:'failed'}},
    {report:{...report,batch_id:'b1'}}])assert.deepEqual(outputTargets({...item,...patch},'p1'),[])
})
