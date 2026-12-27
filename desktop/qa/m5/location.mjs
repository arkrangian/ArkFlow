// Installer payload is verified in full before starting either UI suite.
import {createHash} from 'node:crypto'
import {existsSync, readFileSync, realpathSync} from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'

export const qa=resolve(import.meta.dirname,'../../../sandbox/v122')
const previous=process.env.ARKFLOW_LEGACY||''
assert.ok(['','v120'].includes(previous))
// 초기 자료 생성 시에만 이전 게시 원장으로 대조한다. 복사 버튼의 공용 계약은 양쪽에서 유지된다.
export const legacy=''
const receipt=previous?resolve(qa,'..',previous):qa
const lower=s=>s.toLowerCase()
export const trial=(id)=>{
  assert.match(id,/^[0-9a-f]{32}$/)
  return join(tmpdir(),'ArkFlow-M1C-'+id)
}
export const current=id=>join(tmpdir(),'ArkFlow-Install-'+basename(trial(id)),'ArkFlowApp','current')
export function installed(path){
  const folder=resolve(path)
  const dir=basename(dirname(dirname(folder)))
  assert.match(dir,/^ArkFlow-Install-ArkFlow-M1C-[a-f0-9]{32}$/)
  assert.equal(lower(folder),lower(current(dir.slice(-32))))
  assert.equal(lower(realpathSync.native(folder)),lower(folder))
  assert.ok(existsSync(join(folder,'sq.version')))
  const rows=readFileSync(join(receipt,'evidence/SHA256SUMS.txt'),'utf8').trim().split(/\r?\n/)
  assert.equal(rows.length,JSON.parse(readFileSync(join(receipt,'evidence/bundle.json'),'utf8')).files)
  for(const row of rows){
    const [,digest,file]=row.match(/^([a-f0-9]{64})  (.+)$/)
    const target=resolve(folder,file)
    assert.ok(lower(realpathSync.native(target)).startsWith(lower(folder)+'\\'))
    assert.equal(createHash('sha256').update(readFileSync(target)).digest('hex'),digest,file)
  }
  return folder
}
