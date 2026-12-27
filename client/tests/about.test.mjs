import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {repository,copyRepository,readNotice} from '../src/about.ts'
import {productVersion} from '../src/version.ts'

test('UI-01 정보 · 버전과 GitHub 주소는 표시와 복사만 허용한다',async t=>{
  assert.equal(productVersion,JSON.parse(readFileSync('../version.json')).version)
  assert.equal(repository,'https://github.com/arkrangian/ArkFlow')
  const clipboard={writeText:t.mock.fn(async()=>{})}
  const old=Object.getOwnPropertyDescriptor(navigator,'clipboard')
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:clipboard})
  t.after(()=>old?Object.defineProperty(navigator,'clipboard',old):delete navigator.clipboard)
  assert.equal(await copyRepository(),true)
  assert.deepEqual(clipboard.writeText.mock.calls[0].arguments,[repository])
  clipboard.writeText=async()=>{throw Error('denied')}
  assert.equal(await copyRepository(),false)
  delete navigator.clipboard
  assert.equal(await copyRepository(),false)
  const source=readFileSync('src/Settings.tsx','utf8')
  assert.doesNotMatch(source,/<a\b|\bhref=|window\.open\(|dangerouslySetInnerHTML/)
  assert.match(source,/data-testid="about-manual" readOnly/)
  assert.match(source,/저장소 주소를 복사했습니다\./)
})

test('AUD-01 정보 · 프로그램 원문 2종과 계층별 고지 4종은 같은 출처의 파일로만 읽는다',async t=>{
  const files={license:'LICENSE.txt',notice:'NOTICE.txt',web:'THIRD-PARTY-NOTICES.txt',server:'SERVER-NOTICES.txt',
    analysis:'ANALYSIS-NOTICES.txt',desktop:'DESKTOP-NOTICES.txt'}
  const {signal}=new AbortController()
  const original='  첫 줄\r\n<code>원문</code>\n'+('전체'.repeat(120000))+'\n'
  const request=t.mock.method(globalThis,'fetch',async()=>new Response(original))
  for(const [id,name] of Object.entries(files)){
    assert.equal(await readNotice(id,signal),original)
    assert.deepEqual(request.mock.calls.at(-1).arguments,
      ['./'+name,{signal,mode:'same-origin',credentials:'omit',redirect:'error'}])
  }
  for(const id of ['constructor','../path','https://invalid.example'])await assert.rejects(readNotice(id,signal))
  assert.equal(request.mock.calls.length,6)
})

test('UI-01 정보 · 누락된 개발 고지와 초기 화면 HTML은 원문으로 취급하지 않는다',async t=>{
  const {signal}=new AbortController()
  const responses=[new Response('',{status:404}),new Response('  '),new Response('<!DOCTYPE html>'),
    new Response('<body>app</body>',{headers:{'Content-Type':'text/html'}})]
  t.mock.method(globalThis,'fetch',async()=>responses.shift())
  while(responses.length)await assert.rejects(readNotice('server',signal),/개발 빌드/)
})

test('UI-01 정보 · 계층별 행은 이름과 화살표로 표시하고 NOTICE의 면책 두 문장을 제공한다',()=>{
  const source=readFileSync('src/Settings.tsx','utf8')
  for(const label of ['React · Univer · npm','Python · FastAPI · SQLite','NumPy · pandas · openpyxl','.NET · WebView2 · Velopack'])
    assert.ok(!source.includes(label),label)
  assert.doesNotMatch(source,/action="고지"|고지 (보기|닫기)/)
  assert.match(source,/<NoticeRow key=\{id\} id=\{id\} icon=\{icon\} title=\{title\}\/>/)
  const terms=readFileSync('../NOTICE','utf8').trimEnd().split(/\r?\n/).slice(-2)
  assert.match(terms[0],/Apache License 2\.0에 따라 보증 없이 "있는 그대로\(AS IS\)"/)
  assert.match(terms[1],/기밀성 검토.*검증과 승인.*부주의.*외부 AI 오류.*책임은 사용자/)
  for(const line of terms)assert.ok(source.includes('<p>'+line+'</p>'),line)
  assert.ok(source.includes('Microsoft Visual C++ Runtime에는 별도의 재배포 약관'))
})
