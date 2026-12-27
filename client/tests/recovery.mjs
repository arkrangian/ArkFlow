import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {chrome} from './chrome.mjs'
import {checkBoundaries,recoveryProbe} from './recovery-flow.mjs'

const probe=recoveryProbe()
let output
const result=await chrome(async context=>{
  output=join(context.evidence,'recovery-chrome.json')
  context.stats.checks=await checkBoundaries(context)
},probe.expectError)
result.injected=probe.check()
writeFileSync(output,JSON.stringify(result,null,2))
console.log(result)
