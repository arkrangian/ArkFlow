import { readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const doc=JSON.parse(readFileSync(process.env.ARKFLOW_OPENAPI ?? '../sandbox/v122/openapi.json','utf8'))
const ops=Object.entries(doc.paths).flatMap(([path,methods])=>Object.entries(methods).map(([method,s])=>[s.operationId,method,path,s]))
const {version}=JSON.parse(readFileSync('../version.json','utf8'))
assert.equal(doc.info.version,version)
assert.equal(JSON.parse(readFileSync('package.json','utf8')).version,version)
const lock=JSON.parse(readFileSync('package-lock.json','utf8'))
assert.equal(lock.version,version)
assert.equal(lock.packages[''].version,version)
assert.ok(readFileSync('src/version.ts','utf8').includes("productVersion = '"+version+"'"))
assert.equal(ops.length,52)
assert.equal(Object.keys(doc.components.schemas).length,97)
const readLog=ops.find(([id])=>id==='readLog')[3]
assert.deepEqual(readLog.parameters.filter(p=>p.name==='stream'),[
  {name:'stream',in:'query',required:false,schema:{type:'string',enum:['stdout','stderr'],default:'stdout',title:'Stream'}}
])
assert.equal(new Set(ops.map(([id])=>id)).size,52)
for(const [kind,count] of Object.entries({W:36,B:9,N:7}))
  assert.equal(ops.filter(([,,,s])=>s['x-boundary']===kind).length,count)
for(const [id,method,path,s] of ops){
  const b=s['x-boundary']
  assert.deepEqual(s.security,b==='W'?[{web:[]}]:b==='N'?[{native:[]}]:[{web:[]},{native:[]}],id)
  if(method!=='get')assert(s.parameters.some(p=>p.name==='Idempotency-Key'&&p.required&&p.in==='header'),id)
  for(const [,name] of path.matchAll(/\{(\w+)\}/g))assert(s.parameters.some(p=>p.name===name&&p.in==='path'&&p.required),id)
}
for (const [name,method,path,boundary,status,required] of [
  ['syncToolHeads','put','/tools/catalog','N','200',['tools']],
  ['proposeToolTest','post','/projects/{p}/tools/test-proposals','N','201',['fixture_id','tool']],
  ['proposeResume','post','/batches/{b}/resume','W','201',['conversation_id','generation']]
]){
  const [,verb,route,s]=ops.find(([id])=>id===name)
  assert.deepEqual([verb,route,s['x-boundary'],Object.keys(s.responses).filter(n=>n.startsWith('2'))],
                   [method,'/api/v1'+path,boundary,[status]],name)
  assert.equal(s.requestBody.required,true,name)
  const dtoName=s.requestBody.content['application/json'].schema.$ref.split('/').pop()
  assert.deepEqual([...doc.components.schemas[dtoName].required].sort(),required,name)
}
for (const name of ['saveDocument','listRevisions','restoreRevision','listTables','getTable','putImage','getImage','readLog','applyReply','buildPrompt','relayResult','inventory','listSkills']) {
  assert(ops.some(([id,,,s])=>id===name && s['x-boundary']==='W'))
}
function dto(s){
  if(!s)return 'unknown'
  if(s.$ref)return s.$ref.split('/').pop()
  if(s.enum)return s.enum.map(x=>JSON.stringify(x)).join(' | ')
  if(s.const!==undefined)return JSON.stringify(s.const)
  if(s.oneOf)return s.oneOf.map(dto).join(' | ')
  if(s.anyOf)return s.anyOf.map(dto).join(' | ')
  if(s.type==='array')return 'Array<'+dto(s.items)+'>'
  if(s.type==='object'){
    if(!s.properties)return 'Record<string, '+dto(s.additionalProperties)+'>'
    return '{ '+Object.entries(s.properties).map(([key,val])=>JSON.stringify(key)+(s.required?.includes(key)?'':'?')+': '+dto(val)).join(', ')+' }'
  }
  return ({integer:'number',number:'number',string:'string',null:'null',boolean:'boolean'})[s.type]??'unknown'
}
const lines=['// API-03 · 계약 생성물. server.tools.openapi 실행 후 npm run check:contract -- --write 로 갱신.',
  '// SHA-256 '+createHash('sha256').update(JSON.stringify(doc)).digest('hex')]
for(const [name,s] of Object.entries(doc.components.schemas)) lines.push('export type '+name+' = '+dto(s))
lines.push('export type Reply = Final | ReadResult | Approval')
lines.push('export interface Operations {')
for(const [id,method,path,s] of ops){
  const input=Object.values(s.requestBody?.content??{})[0]?.schema
  const [status,res]=Object.entries(s.responses).find(([n])=>n.startsWith('2'))
  const output=res.content?.['application/json']?.schema
  lines.push('  '+id+': { method: "'+method+'", path: "'+path+'", request: '+(input?dto(input):'void')+', status: '+status+', result: '+(output?dto(output):id==='getImage'?'Blob':'void')+' }')
}
const file='src/schema.ts', content=lines.join('\n')+'\n}\n'
if(process.argv.includes('--write'))writeFileSync(file,content)
assert(readFileSync(file,'utf8').replaceAll('\r\n','\n')===content,'API-03 계약이 변경되었습니다.')
console.log('OpenAPI '+version+' · 52 operations (W 36 / B 9 / N 7) · '+Object.keys(doc.components.schemas).length+' schemas')
