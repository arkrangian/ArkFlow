import {execFileSync} from 'node:child_process'
import {join, resolve} from 'node:path'
import {readFileSync, writeFileSync} from 'node:fs'
import {installed, qa} from './location.mjs'

const current=installed(process.argv[2])
const runs=[]
for (const [stage,receipt] of [['m3','assistant'],['m4','batch']]){
  const entry=resolve(import.meta.dirname,'..',stage,'accept.mjs')
  execFileSync(process.execPath,[entry,'--installed',current],{stdio:'inherit',windowsHide:true})
  runs.push({stage,report:JSON.parse(readFileSync(join(qa,'evidence',receipt+'-accept.json'),'utf8'))})
}
writeFileSync(join(qa,'evidence','installed-core.json'),JSON.stringify(runs,null,2)+'\n')
