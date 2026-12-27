import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'

const read=path=>readFileSync(path,'utf8')
const hash=text=>createHash('sha256').update(text).digest('hex')
const standard=new Set(['MIT','ISC','Apache-2.0','BSD-3-Clause','OFL-1.1','0BSD'])
const exceptions={
  jszip:['(MIT OR GPL-3.0-or-later)','MIT'],
  pako:['(MIT AND Zlib)','MIT AND Zlib'],
  'graceful-fs':['BlueOak-1.0.0','BlueOak-1.0.0'],
}

// 이번 고정 공급물에서 원문이 없는 항목만 허용한다. 미확인 전문을 대신 작성하지 않는다.
const declarations=new Set([
  '@radix-ui/react-compose-refs@1.1.2','@radix-ui/react-context@1.1.2','@radix-ui/react-direction@1.1.1',
  '@radix-ui/react-id@1.1.1','@radix-ui/react-use-callback-ref@1.1.1','@radix-ui/react-use-escape-keydown@1.1.1',
  '@radix-ui/react-use-layout-effect@1.1.1','@radix-ui/react-use-rect@1.1.1','@radix-ui/react-use-size@1.1.1',
  '@radix-ui/rect@1.1.1','@univerjs/protocol@1.6.2','franc-min@6.2.0','react-remove-scroll-bar@2.3.8',
  'ot-text-unicode@4.0.0','saxes@5.0.1','@esbuild/win32-x64@0.27.7',
])
const readmes=new Set(['isarray@1.0.0','ot-json1@1.0.2','unicount@1.1.0'])
const conflict='ot-text-unicode@4.0.0'

// 원문 해시 고정과 별개로 선언과 고지의 명백한 오표기를 거절한다.
function checkText(name,license,text){
  const normalized=text.replace(/\s+/g,' ')
  const signatures={
    MIT:/Permission is hereby granted,? free of charge/i,
    ISC:/Permission to use,? copy.+?provided that the above copyright notice/i,
    '0BSD':/Permission to use,? copy.+?with or without fee is hereby granted\./i,
    'Apache-2.0':/Apache License.{1,30}2\.0/i,
    'BSD-3-Clause':/Redistribution and use in source.+?neither the name/i,
    'OFL-1.1':/SIL OPEN FONT LICENSE.{0,18}1\.1/i,
    'BlueOak-1.0.0':/Blue Oak Model License Version 1\.0\.0/i,
    Zlib:/This notice may not be removed or altered from any source distribution/i,
  }
  assert(signatures[license]?.test(normalized),name+' 고지 본문과 라이선스 선언 불일치 '+license)
}

function inspect(path,entry,load){
  const name=path.split('node_modules/').pop()
  const key=name+'@'+entry.version
  assert(!/^@univerjs-pro\//.test(name)&&entry.integrity?.startsWith('sha512-'),key)
  let license=entry.license
  if(!standard.has(license)){
    assert(Object.hasOwn(exceptions,name)&&license===exceptions[name][0],key+' 라이선스 확인 필요')
    license=exceptions[name][1]
  }
  const row={path,name,version:entry.version,license,declared:entry.license,integrity:entry.integrity,
    archive:entry.resolved,dev:!!entry.dev,installed:existsSync(path)}
  if(!row.installed){
    assert(entry.optional,key+' 미설치')
    return {row:{...row,status:'NOT_INSTALLED'},text:''}
  }
  const meta=load(path+'/package.json')
  const manifest=JSON.parse(meta)
  assert.equal(manifest.name,name,key)
  assert.equal(manifest.version,entry.version,key)
  assert.equal(manifest.license,entry.license,key)
  row.manifest_sha256=hash(meta)
  row.sources=[]
  row.status='DOCUMENTED'
  const blocks=[]
  function original(kind,file,terms,select=source=>source){
    const raw=load(path+'/'+file)
    const body=select(raw)
    assert(body,key+' 고지 원문 누락')
    if(terms)checkText(key,terms,body)
    row.sources.push({kind,file,terms,sha256:hash(raw),text_sha256:hash(body)})
    blocks.push(body)
  }
  const names=readdirSync(path).sort()
  const files=name==='pretendard'?['dist/LICENSE.txt']:names.filter(f=>/^(licen[sc]e|copying|notice)([-.].*)?$/i.test(f))
  const readme=names.find(f=>/^readme/i.test(f))
  const section=text=>text.match(/^#{1,4}[ \t]+licen[sc]e[ \t]*\r?$[\s\S]*/im)?.[0]
  if(declarations.has(key)){
    assert(!files.length,key+' 공급물 변경 검토 필요')
    const repository=manifest.repository?.url??manifest.repository
    assert(repository&&/^(\w+\+)?https:\/\//.test(repository),key+' 출처 누락')
    row.status='REVIEW'
    row.reason=key===conflict?'UPSTREAM_CONFLICT':'MISSING_PACKAGE_TEXT'
    row.upstream=repository
    row.author=(manifest.author?.name??manifest.author)?.split(/\s*[<(]/)[0]||null
    row.reference='https://spdx.org/licenses/'+license+'.html'
    row.sources.push({kind:'declaration',file:'package.json',terms:license,sha256:row.manifest_sha256})
    blocks.push([
      'REVIEW · 패키지 선언 '+license+' · 해당 선언의 패키지 원문 미확인',
      '작성자 (package.json)  '+(row.author??'저자 필드 없음'),
      '상류 저장소  '+repository,
      '공급물  '+entry.resolved,
      '표준 라이선스 참조  '+row.reference,
    ].join('\n'))
    if(key===conflict){
      row.upstream_terms='MIT'
      blocks.push('상류 자료의 충돌 · 다음은 README에 별도로 수록된 MIT 고지입니다. 적용 조건은 확인이 필요합니다.')
      original('readme-conflict',readme,'MIT',section)
    }else if(name==='franc-min'||name==='react-remove-scroll-bar'){
      blocks.push('README의 라이선스 표기')
      original('readme-declaration',readme,null,section)
    }else if(license==='Apache-2.0'){
      const canonical=load('../LICENSE')
      checkText(key,license,canonical)
      row.sources.push({kind:'standard',file:'LICENSE',url:'https://www.apache.org/licenses/LICENSE-2.0.txt',
        terms:license,sha256:hash(canonical.replace(/\r\n/g,'\n'))})
      blocks.push('공통 Apache License 2.0 전문은 프로그램 정보에서 확인할 수 있습니다.')
    }
  }else if(readmes.has(key)){
    assert(readme&&!files.length,key+' 고지 위치 변경')
    original('readme-license',readme,license,section)
  }else{
    assert(files.length,key+' 라이선스 원문 누락')
    for(const file of files){
      if(name==='jszip'){
        original('dual-choice',file,'MIT',text=>text.match(/^[\s\S]+?(?=^GPL version 3\r?$)/m)?.[0])
      }else{
        const terms=/^(licen[sc]e|copying)/i.test(file)?license.split(' AND ')[0]:null
        original('package-file',file,terms)
      }
    }
    if(name==='pako')original('source-header','lib/zlib/deflate.js','Zlib',text=>text.match(/^\/\/ \(C\)[\s\S]*?any source distribution\./m)?.[0])
  }
  const text=blocks.join('\n\n')
  row.notice_sha256=hash(text)
  return {row,text}
}

// 고정 원장의 지문은 동일한 이름·버전의 각 설치 위치에서도 같아야 한다.
// 원장 갱신은 배포 검사와 분리해 공급물 변경을 독립 검토한다.
export function collect(load=read){
  const lock=JSON.parse(load('package-lock.json')).packages
  const ledger=[],notices=new Map(),fingerprints={}
  const dependencies=Object.entries(lock).filter(([path])=>path).map(([path,p])=>
    [path,p.version,p.license,p.resolved,p.integrity,!!p.dev,!!p.optional])
  const graph_sha256=hash(JSON.stringify(dependencies))
  for(const [path,entry] of Object.entries(lock)){
    if(!path)continue
    const {row,text}=inspect(path,entry,load)
    ledger.push(row)
    if(!row.installed)continue
    const {path:location,dev,...record}=row
    const key=row.name+'@'+row.version
    const pin=hash(JSON.stringify(record))
    assert(!fingerprints[key]||fingerprints[key]===pin,key+' 중복 공급물의 출처 불일치')
    fingerprints[key]=pin
    if(!dev){
      const names=notices.get(text)??new Set()
      names.add(row.name+' '+row.version+(row.status==='REVIEW'?' · REVIEW':' · '+row.license))
      notices.set(text,names)
    }
  }
  const content=Array.from(notices,([text,names])=>[...names,'',text].join('\n')).join('\n\n────────\n\n')
  return {ledger,content,graph_sha256,fingerprints}
}

export function audit(load=read){
  const {ledger,content,graph_sha256,fingerprints}=collect(load)
  const pins=JSON.parse(load('scripts/notice-sources.lock.json'))
  assert.equal(graph_sha256,pins.graph_sha256,'고지 출처 또는 원문 해시 불일치 · 잠금 의존성 변경')
  for(const [key,digest] of Object.entries(fingerprints)){
    assert.equal(digest,pins.fingerprints[key],key+' 고지 출처 또는 원문 해시 불일치')
  }
  assert.equal(Object.keys(fingerprints).length,Object.keys(pins.fingerprints).length,'공급물 집합 변경')
  const installed=ledger.filter(row=>row.installed)
  const runtime=installed.filter(row=>!row.dev)
  const pending=runtime.filter(row=>row.status==='REVIEW')
  const labels=new Map()
  for(const block of content.split('\n\n────────\n\n')){
    const boundary=block.indexOf('\n\n')
    assert(boundary>0,'고지 구획 누락')
    const bodyHash=hash(block.slice(boundary+2))
    for(const line of block.slice(0,boundary).split('\n'))labels.set(line,bodyHash)
  }
  const mismatches=runtime.filter(row=>{
    const label=row.name+' '+row.version+' · '+(row.status==='REVIEW'?'REVIEW':row.license)
    return labels.get(label)!==row.notice_sha256
  }).length
  const unknown=ledger.filter(row=>!standard.has(row.declared)&&exceptions[row.name]?.[0]!==row.declared).length
  const forbidden=ledger.filter(row=>/^@univerjs-pro\//.test(row.name)).length
  assert.equal(mismatches+unknown+forbidden,0,'런타임 고지와 공급물 원장이 일치하지 않습니다.')
  const summary={graph_sha256,locked:ledger.length,installed:installed.length,runtime:runtime.length,review:pending.length,
    upstream_conflicts:pending.filter(row=>row.reason==='UPSTREAM_CONFLICT').length,
    dev_review:installed.filter(row=>row.dev&&row.status==='REVIEW').length,
    forbidden,unknown,mismatches,notices_sha256:hash(content)}
  return {summary,ledger,content}
}

if(import.meta.main){
  const {summary,ledger,content}=audit()
  const evidence=process.env.ARKFLOW_EVIDENCE??'../sandbox/v122/evidence'
  mkdirSync('public',{recursive:true})
  mkdirSync(evidence,{recursive:true})
  writeFileSync('public/THIRD-PARTY-NOTICES.txt',content)
  writeFileSync(evidence+'/client-licenses.json',JSON.stringify({summary,ledger},null,2)+'\n')
  console.log(summary)
}
