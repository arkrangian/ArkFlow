// M5 · 설치본의 사용자 소유 분석 환경 전환과 승인된 SDK 작업의 실제 경로.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync,readdirSync,realpathSync,renameSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {legacy,qa} from './location.mjs'
import {copyPrompt,nativeClipboard} from './relay-check.mjs'

if(import.meta.main){
  const args=process.argv.slice(2)
  if(args[0]==='--probe')args.splice(0,args.length,'none','none','probe')
  assert.equal(args.length,3)
  assert.ok(!legacy)
  execFileSync(process.execPath,[join(import.meta.dirname,'..','m3','accept.mjs'),'--v111',...args],
    {stdio:'inherit',windowsHide:true})
}

const sha=data=>createHash('sha256').update(data).digest('hex')
const bytes=file=>readFileSync(file)
const hash=file=>sha(bytes(file))
const read=file=>JSON.parse(bytes(file))
const safe=file=>{
  assert.equal(realpathSync.native(file).toLowerCase(),file.toLowerCase())
  assert.equal(statSync(file).nlink,1)
}
const proofCode=String.raw`import arkflow
import openpyxl
import pandas as pd
source, group, table = arkflow.inputs()
assert [x["id"] for x in arkflow.input_meta()]==["src_01","src_02","tbl_01"]
assert (group / "sample.csv").read_text().splitlines()[-1]=="29"
rows = subtotal = chunks = 0
for part in arkflow.read_csv_chunks(source, stage="Wide CSV"):
    assert part.shape[1] == 2001 and part.c2000.eq(12).all()
    subtotal += int(part.c0.sum())
    rows += len(part)
    chunks += 1
assert rows==512 and chunks>1 and subtotal==sum(range(512))
arkflow.save_output("summary.json",dict(rows=rows,chunks=chunks,subtotal=subtotal))
arkflow.save_output("rows.csv",pd.DataFrame(dict(rows=[rows])))
arkflow.save_output("variable.csv",b"Field,Value\n3\n4,5,6\n")
book = openpyxl.Workbook()
book.active["A1"] = subtotal
path = arkflow.save_output("result.xlsx",book)
assert openpyxl.load_workbook(path).active["A1"].value==subtotal
arkflow.save_output("large.csv",b"left,right,value\n"+b"100000000,200000000,3\n"*800000)
print("Validated",rows,chunks,subtotal)
`

export async function verifyUpgrade(ctx){
  const {stage,id,scenario,phase,root,records,dataPath,report,click,run,wait,ready,send,screen,enter,out,app}=ctx
  const probing=phase==='probe'
  const approvedInput=join(root,'Data_Folder','wide.csv')
  const pack=join(out,'analysis-pack'), expected=hash(join(pack,'manifest.json'))
  const environments=join(dataPath,'Analysis','environments')
  const home=join(environments,expected), marker=join(home,'.complete')
  const sdk=join(home,'Lib','site-packages','arkflow.py')
  const versions=()=>existsSync(environments)?readdirSync(environments).filter(n=>/^[a-f0-9]{64}$/.test(n)).sort():[]
  const stamp=()=>[sdk,marker,join(home,'python.exe')].map(file=>[hash(file),statSync(file).mtimeMs])
  const idle=()=>wait('visible("analysis-status")?.getAttribute("aria-busy")==="false"&&!visible("analysis-refresh").disabled',180000)
  const escape=async()=>{
    for(const type of ['rawKeyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
  }
  const check=async(installed,legacy)=>{
    await idle()
    const state=await run('({...visible("analysis-status").dataset})')
    assert.equal(state.installed,String(installed))
    assert.equal(state.legacy,String(legacy))
    assert.equal(await run('visible("analysis-cleanup").disabled'),!(installed&&legacy))
  }
  const error=async code=>{
    await wait('visible("analysis-error")?.dataset.code==='+JSON.stringify(code),180000)
    await idle()
    const diagnostic=await run('nativeEvents.filter(n=>n.code==='+JSON.stringify(code)+').at(-1)?.diagnostic')
    assert.match(diagnostic,/^app=1\.2\.2 \| stage=Inspect(Pack|Tree) \| code=(ENV_CORRUPT|PACK_MISMATCH) \| env=[0-9a-f]{12} \| detail=(tree_invalid|pack_invalid)$/)
    assert.ok(diagnostic.includes('env='+expected.slice(0,12)))
    assert.equal(await run('visible("analysis-cleanup").disabled'),true)
    report.diagnostic=diagnostic
    await screen('diagnostic')
    return diagnostic
  }
  console.log("v111: settings",phase)
  report.phase=phase
  if(probing){
    // 화면이 준비된 뒤 설정과 실행을 건드리지 않고 사전 설치의 완료 표식만 기다린다.
    assert.equal(report.pre_launch_absent,true)
    const start=Date.now()
    while(!existsSync(marker)){
      assert.equal(app.exitCode,null)
      assert.ok(Date.now()-start<180000,'사전 설치 완료 시간 초과')
      await pause(75)
    }
    safe(marker)
    assert.ok(bytes(marker).toString('ascii').endsWith(':'+expected))
    assert.ok(!existsSync(join(home,'.installing'))&&!existsSync(home+'.rollback'))
    assert.deepEqual(readdirSync(join(dataPath,'Analysis','checks')),[])
    assert.equal(hash(sdk),hash(join(pack,'arkflow.py')))
    report.prewarmed=true
    report.waited_ms=Date.now()-start
  }
  report.before=versions()
  await click('settings')
  await ready('settings-analysis')
  await click('settings-analysis')
  await idle()
  if(phase==='fail'){
    assert.equal(stage,'m5')
    assert.ok(report.before.includes(expected))
    await check(true,report.before.length===2)
    // 설치 전체 해시 대조 이후에만 임시 설치 위치의 팩 한 파일을 감춘다. 모든 종료 경로에서 복구.
    const file=join(pack,'arkflow.py'), hidden=file+'.qa-withheld'
    safe(file)
    assert.ok(!existsSync(hidden))
    const original=hash(file)
    renameSync(file,hidden)
    try{
      await click('analysis-repair')
      await error('PACK_MISMATCH')
    }finally{renameSync(hidden,file)}
    assert.equal(hash(file),original)
    assert.deepEqual(versions(),report.before)
    report.pack_restored=true
    return
  }
  if(phase==='cleanup'){
    // 두 버전의 환경 지문이 동일하면 이전 환경 정리 동작이 제공되면 안 된다.
    assert.equal(report.pre_launch_present,true)
    const original=stamp()
    await check(true,false)
    assert.deepEqual(report.before,[expected])
    await screen('clean')
    assert.deepEqual(stamp(),original)
    report.after=versions()
    assert.deepEqual(report.after,[expected])
    report.cleanup_disabled=true
    report.reused=true
    return
  }
  const repair=async()=>{
    await check(true,false)
    assert.deepEqual(versions(),[expected])
    // 격리 프로필의 SDK 진입점과 비진입 라이브러리에만 결함을 주입한다.
    const samples=['Lib/site-packages/arkflow.py','Lib/site-packages/six.py'].map(key=>{
      const file=join(home,key)
      safe(file)
      const good=bytes(file)
      assert.equal(sha(good),read(join(pack,'manifest.json')).files[key])
      return {file,good}
    })
    const damaged='# synthetic fault\n'
    try{
      for(const {file} of samples)writeFileSync(file,damaged)
      await click('analysis-refresh')
      const diagnostic=await error('ENV_CORRUPT')
      report.native_diagnostic=await nativeClipboard(ctx,'diagnostic-copy',diagnostic)
      await click('analysis-repair')
      await wait('visible("analysis-status")?.dataset.installed==="true"&&!visible("analysis-error")',180000)
      await check(true,false)
      for(const {file,good} of samples)assert.equal(hash(file),sha(good))
      assert.equal(hash(sdk),hash(join(pack,'arkflow.py')))
      await screen('repaired')
      report.repaired=true
    }finally{
      for(const {file,good} of samples){
        if(existsSync(file)&&hash(file)===sha(damaged)){safe(file);writeFileSync(file,good)}
      }
    }
  }
  if(phase==='repair')await repair()
  const prior=stamp()
  await check(true,false)
  assert.deepEqual(report.before,[expected])
  await escape()
  await wait('!visible("analysis-status")')
  const row=',0'.repeat(1999)+',12\n'
  const wide=Array.from({length:2001},(_,i)=>'c'+i).join(',')+'\n'+Array.from({length:512},(_,i)=>i+row).join('')
  if((probing||phase==='first'||phase==='repeat')&&!existsSync(approvedInput))writeFileSync(approvedInput,wide,{flag:'wx'})
  safe(approvedInput)
  assert.equal(hash(approvedInput),sha(wide))
  const attach=async(key,count)=>{
    await click('ai-attach')
    await ready('ai-attach-search')
    await click('ai-pick-'+key)
    await wait('!visible("ai-attach-search")&&visible("ai-feed").dataset.attachments==="'+count+'"')
  }
  console.log("v111: wide attachment")
  await attach('file-wide.csv',1)
  await attach('folder-Group_B',2)
  await attach('table-표 1',3)
  await enter('넓은 표를 청크로 읽고 집계 결과를 저장하세요.')
  if(probing){
    await ready('ai-copy-now')
    assert.equal(await run('!!visible("ai-preview")'),false)
    await click('ai-preview-again')
    await ready('ai-copy')
    const text=await run('visible("ai-prompt-text").value')
    assert.ok(text.includes('read_csv_chunks')&&text.includes('save_output')&&text.includes('arkflow.track'))
    await click('qa-dialog-close')
    await wait('!visible("ai-preview")')
    console.log('v111: clipboard guard')
    report.native_copy=await nativeClipboard(ctx,'ai-copy-now',text)
    console.log('v111: clipboard restored')
    await wait('visible("ai-reply").getAttribute("aria-pressed")==="true"&&!visible("ai-preview")')
  }else await copyPrompt(ctx,'full',{manual:true})
  await enter('<arkflow_tool name="run_python">\n<meta>{"inputs":["src_01","src_02","tbl_01"],"explanation":"승인한 원본을 청크별로 집계합니다."}</meta>\n<code>\n'+proofCode+'</code>\n</arkflow_tool>')
  await ready('ai-approve')
  assert.equal(await run('visible("ai-proposal").querySelector("pre").textContent'),proofCode)
  console.log('v111: approval')
  const before=new Set(readdirSync(records))
  await click('ai-approve')
  const receipt=execFileSync('powershell.exe',['-NoProfile','-File',join(import.meta.dirname,'..','m3','approve.ps1'),
    '-OwnerId',String(app.pid),'-ProfileId',id,'-CodeHash',sha(proofCode),'-Stage',stage,'-Scenario',scenario,'-Sdk',phase],
    {windowsHide:true,encoding:'utf8',timeout:185000})
  report.approval=JSON.parse(receipt)
  assert.equal(report.approval.script_sha256,sha(proofCode))
  await wait('["success","failed","stopped"].includes(visible("ai-execution")?.dataset.state)',155000)
  assert.equal(await run('visible("ai-execution").dataset.state'),'success')
  const added=readdirSync(records).filter(eid=>!before.has(eid))
  assert.equal(added.length,1)
  const [eid]=added
  const events=await run('nativeEvents.filter(n=>n.name==="execution_progress"&&n.id==='+JSON.stringify(eid)+')')
  assert.ok(events.some(n=>n.current===100&&n.total===100))
  const peak=Math.max(...events.map(n=>n.peak))
  assert.ok(peak>0&&peak<=2147483648)
  const result=join(root,'Data_Folder','output',eid)
  const summary=read(join(result,'summary.json'))
  assert.ok(summary.rows===512&&summary.chunks>1&&summary.subtotal===130816)
  assert.equal(hash(join(result,'variable.csv')),sha('Field,Value\n3\n4,5,6\n'))
  const outputs=read(join(records,eid,'outputs.json'))
  assert.equal(outputs.length,5)
  for(const item of outputs)assert.equal(hash(join(result,item.path)),item.sha256)
  const large=statSync(join(result,'large.csv')).size
  assert.ok(large>16*1024*1024)
  report.sdk={...summary,peak,columns:2001,progress:100,large,outputs:outputs.length}
  await ready('ai-copy-now')
  assert.equal(await run('visible("ai-copy-now").textContent.trim()'),'실행 결과 복사')
  await screen('sdk')
  await attach('result-결과 '+eid.slice(0,8),4)
  await click('ai-reply')
  const query=async(tool,meta)=>{
    await enter('<arkflow_tool name="'+tool+'">\n<meta>'+JSON.stringify({input_id:'src_03',...meta})+'</meta>\n</arkflow_tool>')
    const reply=await copyPrompt(ctx,'delta',{newInput:tool==='list_files'?'src_03':null})
    return JSON.parse(reply.match(/<read_result>(.*?)<\/read_result>/s)[1])
  }
  console.log('v111: large result')
  const fileList=await query('list_files',{pattern:'*large.csv',offset:0,limit:20})
  assert.equal(fileList.files.length,1)
  const [{file_ref,size_bytes}]=fileList.files
  assert.equal(size_bytes,large)
  const columns=await query('read_columns',{file_ref,offset:0,limit:10})
  assert.deepEqual(columns.columns,['left','right','value'])
  assert.ok(columns.scan_limit_reached)
  const sample=await query('read_csv_slice',{file_ref,columns:['value',1],row_offset:1,row_limit:2})
  assert.deepEqual(sample.rows,[['3','200000000'],['3','200000000']])
  report.large_result={columns:columns.columns,scan_limit:columns.scan_limit_reached,rows:sample.rows.length}
  report.after=versions()
  assert.deepEqual(report.after,[...new Set([...report.before,expected])].sort())
  assert.deepEqual(stamp(),prior);report.reused=true
  if(probing){
    assert.equal(stage,'m3')
    assert.equal(scenario,'none')
    assert.equal(dataPath,join(qa,'profiles',id))
    assert.deepEqual(report.before,[expected])
    const checks=join(dataPath,'Analysis','checks')
    const completion=()=>{
      safe(marker)
      assert.deepEqual(readdirSync(checks),[])
      assert.deepEqual(versions(),[expected])
      assert.ok(!existsSync(home+'.rollback')&&!existsSync(join(home,'.installing')))
      return statSync(marker,{bigint:true})
    }
    const initial=completion(), original=hash(marker)
    await click('settings')
    await ready('settings-analysis')
    await click('settings-analysis')
    await repair()
    const replaced=completion()
    assert.equal(hash(marker),original)
    assert.ok(initial.ino!==replaced.ino||initial.birthtimeNs!==replaced.birthtimeNs)
    report.probe={installed:true,repaired:true,checks_empty:true,marker_replaced:true}
    await escape()
    await wait('!visible("analysis-status")')
  }
}
