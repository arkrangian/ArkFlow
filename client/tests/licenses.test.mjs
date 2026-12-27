import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {audit} from '../scripts/licenses.mjs'

const read=file=>readFileSync(file,'utf8')
const digest=value=>createHash('sha256').update(value).digest('hex')
const {summary,ledger,content}=audit()
const find=name=>ledger.find(entry=>entry.name===name&&entry.installed)
const substitute=(file,body)=>audit(path=>path===file?body:read(path))

test('AUD-01 · 설치 공급물별 출처와 해시 및 런타임 고지의 결정성',()=>{
  assert.equal(summary.locked,ledger.length)
  assert.equal(summary.runtime,ledger.filter(row=>row.installed&&!row.dev).length)
  assert.equal(summary.review,15)
  assert.equal(summary.upstream_conflicts,1)
  assert.equal(summary.dev_review,1)
  assert.equal(digest(content),summary.notices_sha256)
  assert.equal(audit().content,content)
  for(const row of ledger){
    if(!row.installed){assert.equal(row.status,'NOT_INSTALLED');continue}
    assert.equal(row.manifest_sha256,digest(read(row.path+'/package.json')))
    assert.match(row.notice_sha256,/^[a-f0-9]{64}$/)
    assert(row.sources.length)
    for(const source of row.sources){
      const own=source.kind==='standard'?read('../LICENSE').replace(/\r\n/g,'\n'):read(row.path+'/'+source.file)
      assert.equal(source.sha256,digest(own))
    }
    const label=row.name+' '+row.version+' · '
    if(!row.dev)assert(content.includes(label),row.name)
  }
  assert(!content.includes('@esbuild/win32-x64 '))
  assert.equal(find('jszip').license,'MIT')
  assert.deepEqual(find('pako').sources.map(s=>s.terms),['MIT','Zlib'])
})

test('AUD-01 · 상류 선언과 README의 충돌 및 원문 미확인은 별도 표시',()=>{
  const row=find('ot-text-unicode')
  assert.equal(row.declared,'ISC')
  assert.equal(row.upstream_terms,'MIT')
  assert.equal(row.reason,'UPSTREAM_CONFLICT')
  const notice=content.split('\n\n────────\n\n').find(text=>text.startsWith('ot-text-unicode '))
  assert.match(notice,/REVIEW/)
  assert.match(notice,/spdx\.org\/licenses\/ISC\.html/)
  assert(notice.includes(read(row.path+'/README.md').split('# License').at(-1)))
  assert(!notice.includes('4.0.0 · ISC'))
  const saxes=find('saxes')
  assert.equal(saxes.reason,'MISSING_PACKAGE_TEXT')
  assert.equal(saxes.status,'REVIEW')
  assert.equal(saxes.sources[0].kind,'declaration')
  const saxesNotice=content.split('\n\n────────\n\n').find(text=>text.startsWith('saxes '))
  assert(saxes.author&&saxesNotice.includes(saxes.author)&&saxesNotice.includes(saxes.upstream))
  assert(!saxesNotice.includes('Permission to use, copy'))
  assert.equal(find('@univerjs/protocol').sources.at(-1).kind,'standard')
})

test('AUD-01 · 라이선스 교체와 본문·저자·무결성 지문 변조 거절',()=>{
  const license='node_modules/react/LICENSE'
  assert.throws(()=>substitute(license,'notice missing'),/고지 본문/)
  assert.throws(()=>substitute(license,read(license)+'\nchanged'),/원문 해시/)
  const saxes='node_modules/saxes/package.json'
  const meta=JSON.parse(read(saxes))
  assert.throws(()=>substitute(saxes,JSON.stringify({...meta,author:'changed'})),/원문 해시/)
  const lock=JSON.parse(read('package-lock.json'))
  lock.packages['node_modules/saxes'].integrity='sha512-invalid'
  assert.throws(()=>substitute('package-lock.json',JSON.stringify(lock)),/원문 해시/)
})
