import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {checkBoundaries,recoveryProbe} from '../../../client/tests/recovery-flow.mjs'
import {evidence,launch,send,evaluate,wait,shot,shutdown,cleanup,report} from './sheet_cdp.mjs'

const probe=recoveryProbe()
try{
  await launch(probe.expectError)
  report.checks=await checkBoundaries({send,evaluate,wait,shot})
  await shutdown(true)
  report.injected=probe.check()
  for(const [name,value] of Object.entries(report.network))assert.equal(value,0,name)
  writeFileSync(join(evidence,'recovery-exe.json'),JSON.stringify(report,null,2))
  console.log(report)
}finally{await cleanup()}
