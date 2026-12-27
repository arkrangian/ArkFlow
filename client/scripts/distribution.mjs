import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {gzipSync} from 'node:zlib'
import assert from 'node:assert/strict'
const manifest=JSON.parse(readFileSync('dist/.vite/manifest.json'))
const files=readdirSync('dist',{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>(f.parentPath+'/'+f.name).replaceAll('\\','/').replace(/^dist\//,'')).sort()
const assets=files.map(path=>{
  assert(!/\.(map|ts|tsx|py|sqlite3|md)$/i.test(path))
  const bytes=readFileSync('dist/'+path)
  if(path.endsWith('.css'))assert(!/url\(\s*['"]?https?:|@import\s+['"]https?:/.test(String(bytes)))
  return {path,bytes:bytes.length,gzip:gzipSync(bytes).length,sha256:createHash('sha256').update(bytes).digest('hex')}
})
const entry=manifest['index.html']
assert(entry.isEntry&&files.includes('THIRD-PARTY-NOTICES.txt'))
const evidence=process.env.ARKFLOW_EVIDENCE??'../sandbox/v122/evidence'
const notices=JSON.parse(readFileSync(evidence+'/web-notices.json'))
const npm=JSON.parse(readFileSync(evidence+'/client-licenses.json'))
assert.equal(notices.version,JSON.parse(readFileSync('../version.json')).version)
assert.deepEqual(Object.keys(notices.files).sort(),['ANALYSIS-NOTICES.txt','DESKTOP-NOTICES.txt','LICENSE.txt','NOTICE.txt','SERVER-NOTICES.txt'])
for(const [path,expected] of Object.entries({...notices.files,'THIRD-PARTY-NOTICES.txt':npm.summary.notices_sha256})){
  assert.equal(assets.find(f=>f.path===path)?.sha256,expected,path)
  assert.equal(createHash('sha256').update(readFileSync('public/'+path)).digest('hex'),expected,path)
  if(path==='LICENSE.txt'||path==='NOTICE.txt')assert.deepEqual(readFileSync('dist/'+path),readFileSync('../'+path.slice(0,-4)))
}
const initial=new Set()
function trace(chunk){
  if(initial.has(chunk.file))return
  initial.add(chunk.file)
  for(const key of chunk.imports??[])trace(manifest[key])
}
trace(entry)
for(const name of ['SheetEditor','xlsx']){
  const chunk=Object.values(manifest).find(c=>c.name===name&&c.isDynamicEntry)
  assert(chunk&&!initial.has(chunk.file),name)
}
assert(files.filter(p=>p.endsWith('.woff2')).length===2)
const css=readFileSync('src/utilities.css','utf8')
assert(!/preflight|@import "tailwindcss"/i.test(css)&&css.includes('theme.css')&&css.includes('utilities.css'))
const list=assets.filter(a=>initial.has(a.path))
const summary={files:files.length,initialJS:list.reduce((n,a)=>n+a.bytes,0),gzip:list.reduce((n,a)=>n+a.gzip,0),lazy:['SheetEditor','xlsx']}
console.log(summary)
writeFileSync((process.env.ARKFLOW_EVIDENCE??'../sandbox/v122/evidence')+'/client-dist.json',JSON.stringify({summary,assets},null,2)+'\n')
