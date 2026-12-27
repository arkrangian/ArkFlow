import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {base,profile,evidence,report,launch,ready,click,name,create,send,evaluate as run,wait,shot,shutdown,cleanup,key,text,limit,frames,center,mouse,pid,selectionPoint} from './sheet_cdp.mjs'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
const out=join(base,report.candidate?'candidate':'publish')
function checkDatabase(){
  const python=join(out,'runtime','python.exe')
  const db=join(profile,'Workspace','arkflow.sqlite3')
  return JSON.parse(execFileSync(python,['-I','-B','-c',`
import json,sqlite3,sys
from pathlib import Path
conn=sqlite3.connect(Path(sys.argv[1]).as_uri()+"?mode=ro",uri=True)
assert conn.execute("pragma integrity_check").fetchone()==("ok",)
assert not conn.execute("pragma foreign_key_check").fetchall()
rows={name:dict(id=key,version=ver,body=json.loads(data)) for key,name,ver,data in conn.execute("select id,name,version,body_json from documents where deleted_at is null")}
print(json.dumps(rows))
`,db],{encoding:'utf8',windowsHide:true}))
}

const js=async expr=>run('(()=>{'+expr+'})()')
const point=async(x,y,button='left')=>{
 const host=await js('const {x,y}=document.querySelector(".view.active .univer-host").getBoundingClientRect();return {x,y}')
 await mouse({x:host.x+x,y:host.y+y},button)
}
const typed=async chars=>{
 for(const k of chars){
  const code=k==='='?'Equal':k==='*'?'Digit8':/^\d$/.test(k)?'Digit'+k:'Key'+k.toUpperCase()
  const vk=k==='='?187:k==='*'?56:k.toUpperCase().charCodeAt(0)
  await key(k,code,vk,k,k==='*'||/[A-Z]/.test(k)?8:0)
  await frames(2)
 }
}
const ctrl=k=>key(k,'Key'+k.toUpperCase(),k.toUpperCase().charCodeAt(0),'',2)
const find=addr=>'visible("sheet-address")?.value==='+JSON.stringify(addr)
const select=async addr=>{
 await text('sheet-address',addr)
 await key('Enter')
 await wait(find(addr))
 await frames(4)
}
const mount=async()=>{
 await wait('[...document.querySelectorAll(".view.active .univer-host canvas")].some(c=>c.offsetHeight>100)')
 await frames(6)
}
const start=async()=>{
 await launch();await wait('!!visible("ai-input")');await click('new-project');await name('Sample')
 await create('sheet','Grid');await mount()
}

// 실제 캔버스 픽셀을 헤더·격자·A1 본문·선택색으로 나누어 센다. 셀 포커스나 편집 신호에 의존하지 않는다.
const pixels=async()=>run(`(()=>{
 const c=[...document.querySelectorAll('.view.active .univer-host canvas')].find(c=>c.clientWidth>300&&c.clientHeight>200)
 if(!c)return null
 const scale=c.width/c.clientWidth
 const w=Math.floor(320*scale),h=Math.floor(160*scale)
 const data=c.getContext('2d').getImageData(0,0,w,h).data
 let headers=0,grid=0,value=0,blue=0,edge=[]
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
   const off=(y*w+x)*4,r=data[off],g=data[off+1],b=data[off+2],a=data[off+3]
   const i=x/scale,j=y/scale
   if(a<120)continue
   if(r<135&&g<145&&b<160){
     if((j<21&&i>47)||(j>24&&i<42))headers++
     if(i>51&&i<148&&j>27&&j<51)value++
   }
   if(i>55&&j>60&&r>160&&r<241&&b-r<20)grid++
   if(r<90&&g<140&&b>180){
     blue++
     if(Math.floor(j)===36)edge.push(Math.round(i))
   }
 }
 return {width:c.width,height:c.height,headers,grid,value,blue,left:edge[0]??null,right:edge.at(-1)??null}
})()`)
const cell=async(a,value)=>{
 const col=a.charCodeAt(0)-65,row=Number(a.slice(1))-1
 await point(85+104*col,40+30*row)
 await wait(find(a))
 if(value!==undefined)await wait('visible("sheet-value")?.value==='+JSON.stringify(value),2200)
}
const border=async()=>{
 await cell('A1')
 await frames(4)
 const initial=await limit(async()=>{const p=await pixels();return p?.left>40&&p.left<54&&p.right<155&&p},'A1 테두리')
 await run(`window.framesSeen=[];window.stopTrace=false;requestAnimationFrame(function f(){
 const c=[...document.querySelectorAll('.view.active .univer-host canvas')].find(c=>c.clientWidth>300)
 const s=c.width/c.clientWidth,scan=c.getContext('2d').getImageData(0,Math.round(36*s),Math.floor(315*s),1).data
 let i=scan.length-4
 for(;i>=0;i-=4)if(scan[i]<90&&scan[i+1]<140&&scan[i+2]>180&&scan[i+3]>120)break
 if(i>=0)framesSeen.push(Math.round(i/4/s))
 if(!stopTrace&&framesSeen.length<60)requestAnimationFrame(f)
});true`)
 await key('ArrowRight','ArrowRight',39)
 await wait(find('B1'))
 await frames(12)
 assert.ok(await run('framesSeen.some(i=>i>245)'))
 const edges=await run('stopTrace=true;Array.from(new Set(framesSeen))')
 assert.ok(edges.every(x=>Math.abs(x-initial.right)<2||Math.abs(x-initial.right-104)<2),JSON.stringify(edges))
 report.checks.immediate={from:initial.right,to:edges.at(-1),intermediate:0}
}
const cancel=()=>key('Escape','Escape',27)
const commit=async()=>{
 await key('Enter');await frames(4)
}
const checkTyping=async(label)=>{
 const pre=await limit(async()=>{const p=await pixels();return p?.headers>8&&p.grid>200&&p.blue>60&&p},'초기 캔버스')
 assert.equal(pre.value,0)
 await shot(label+'-initial')
 await cell('A1')
 await typed('7')
 await frames(4)
 await shot(label+'-typing')
 await commit()
 await cell('A1','7')
 const after=await pixels()
 assert.ok(after.value>0)
 await cell('B1')
 await typed('=A1*2')
 await commit()
 await cell('B1','=A1*2')
 await cell('C1')
 await typed('abc')
 await commit()
 await cell('C1','abc')
 await typed('d')
 await commit()
 await cell('C1','d')
 await typed('x')
 await cancel()
 await frames(4)
 await cell('C1','d')
 await cell('D1')
 await key('Process','KeyG',229)
 for(const piece of ['ㅎ','하','한','한ㄱ','한그','한글']){
  await send('Input.imeSetComposition',{text:piece,selectionStart:piece.length,selectionEnd:piece.length})
  await frames(2)
 }
 await send('Input.insertText',{text:'한글'})
 await frames(3)
 await commit()
 await cell('D1','한글')
 report.checks[label]={pre,painted:after.value,direct:true,ime:true,overwrite:true,escape:true}
 await shot(label+'-typed')
}
const checkOutside=async()=>{
 await cell('A1','7')
 for(const id of ['sheet-address','sheet-value']){
   await click(id)
   await ctrl('a')
   await typed('xyz')
   assert.equal(await run('document.activeElement.dataset.testid'),id)
   assert.equal(await run('visible("'+id+'").value'),'xyz')
   await cancel();await frames()
   await cell('A1','7')
 }
 await ctrl('k')
 await ready('search-input')
 await typed('abc')
 assert.equal(await run('visible("search-input").value'),'abc')
 await cancel();await wait('!visible("search-input")')
 await cell('A1','7')
 await click('new-document');await click('new-memo')
 await click('name-input')
 await ctrl('a')
 await typed('abc')
 assert.equal(await run('visible("name-input").value'),'abc')
 await cancel();await wait('!visible("name-input")')
 await cell('A1','7')
 if(await run('!!visible("ai-open")'))await click('ai-open')
 await click('ai-input');await typed('abc')
 assert.equal(await run('visible("ai-input").value'),'abc')
 await cell('A1','7')
 report.checks.externalInputs=['sheet-address','sheet-value','search-input','name-input','ai-input']
}
const at=async a=>{
 await select(a)
 const {x,y}=await selectionPoint()
 await point(x,y)
 await frames(3);await wait(find(a),2500)
 return {x,y}
}
const measure=()=>run('[visible("sheet-address")?.value,visible("sheet-value")?.value,visible("sheet-size")?.textContent]')
const choose=option=>mouseAt(`[...document.body.querySelectorAll('*')].reverse().find(el=>el.innerText?.trim().startsWith(${JSON.stringify(option)}) && el.getBoundingClientRect().height>0)`)
const mouseAt=async expression=>{
 const {x,y}=await center(expression)
 const width=await run("("+expression+").getBoundingClientRect().width")
 await mouse({x:x-width/2+Math.min(width/2,36),y})
}
const edge=async col=>{
 const a=col?'CV1':'F1000',added=col?'CW1':'A1001'
 const {x,y}=await at(a)
 if(col)await key('ArrowRight','ArrowRight',39)
 else await key('ArrowDown','ArrowDown',40)
 await frames(8)
 assert.equal((await measure())[0],a)
 await point(col?x:22,col?12:y,'right')
 await choose(col?'오른쪽에 열 삽입':'아래에 행 삽입')
 await wait(find(added),3000)
 await frames(4)
 for(let i=0;i<2;i++){
  await ctrl('z');await frames(7);const undo=await measure()
  await ctrl('y');await frames(7);const redo=await measure()
  assert.equal(undo[0],col?'CV1':'A1000')
  assert.equal(redo[0],added)
 }
 await shot('insert-' + (col?'col':'row'))
 await at(added)
 await typed('9')
 await commit()
 await at(added)
 assert.deepEqual((await measure()).slice(0,2),[added,'9'])
 for(let i=0;i<2;i++){
  const states=[]
  for(const k of ['z','z','y','y']){
   await ctrl(k);await frames(7);states.push(await measure())
  }
  assert.deepEqual(states[0].slice(0,2),[added,''])
  assert.equal(states[1][0],col?'CV1':'A1000')
  assert.deepEqual(states[2].slice(0,2),[added,''])
  assert.deepEqual(states[3].slice(0,2),[added,'9'])
 }
 report.checks[a]={arrow:a,added,emptyUndoRedo:2,filledUndoRedo:2,value:9}
}
const initialUI=async()=>{
 await ready('ai-open')
 await ready('format-merge')
 assert.ok(!await run('!!visible("ai-input")'))
 const tools=['undo','redo','size','bold','italic','fontColor','fill','borders','horizontal-left','horizontal-center','horizontal-right',
  'vertical-top','vertical-middle','vertical-bottom','merge','unmerge','number','moreDecimals','lessDecimals']
 const details=await run(`(()=>{
   const bar=document.querySelector('.view.active .format-bar')
   const area=bar.getBoundingClientRect()
   const items=${JSON.stringify(tools)}.map(t=>{
    const e=visible('format-'+t)
    const r=e?.getBoundingClientRect()
    if(!r)return null
    const x=r.x+r.width/2,y=r.y+r.height/2
    return {t,w:r.width,h:r.height,y,label:e.innerText,hit:e.contains(document.elementFromPoint(x,y))&&r.x>=area.x&&r.right<=area.right+1}
   })
   return {width:area.width,height:area.height,items,more:!!visible('format-more')}
 })()`)
 assert.ok(!details.more)
 assert.ok(details.items.every(d=>d&&d.hit&&d.h>=28&&d.w>=28),JSON.stringify(details))
 assert.ok(details.items.every(d=>Math.abs(d.y-details.items[0].y)<=1))
 assert.equal(details.items.find(d=>d.t==='merge').label,'병합')
 assert.equal(details.items.find(d=>d.t==='unmerge').label,'해제')
 report.checks.format={width:details.width,height:details.height,visible:details.items.length,minHeight:Math.min(...details.items.map(d=>d.h))}
 await shot('toolbar')
}
const size=(rows,cols)=>wait('visible("sheet-size")?.textContent?.replace(/[,\\s]/g,"").includes("'+rows+'행×'+cols+'열")',4000)
const expandedCells=[['DK1200','21'],['DL1200','=DK1200*2'],['DP1200','=DL1200*2']]
const checkExpanded=async(edit)=>{
 await size(1500,126)
 const cells=expandedCells
 for(const [a,value] of cells){
   await at(a)
   if(edit){
    await typed(value)
    await commit()
    await at(a)
   }
   assert.deepEqual((await measure()).slice(0,2),[a,value])
 }
}
const expand=async()=>{
 await create('sheet','Expanded')
 await mount();await size(1000,100)
 const add=async id=>{
   if(!await run('!!visible("'+id+'")'))await click('sheet-size')
   await click(id)
   await wait('!document.querySelector(".sh-size-menu")')
 }
 const guide=await run('visible("sheet-size").title')
 assert.ok(['1,048,576','16,384','100만'].every(text=>guide.includes(text)))
 await add('sheet-add-rows');await size(1500,100)
 await add('sheet-add-columns');await size(1500,126)
 await at('A1')
 for(const [k,r,c] of [['z',1500,100],['z',1000,100],['y',1500,100],['y',1500,126]]){
   await ctrl(k);await size(r,c)
 }
 await checkExpanded(true)
 await wait('document.querySelector(".view.active").dataset.state==="dirty"')
 await click('save')
 await wait('document.querySelector(".view.active").dataset.state==="ready"&&!document.querySelector(".af-busy")')
 await shot('expanded')
}
async function exportExpanded(){
 await click('more')
 await click('export-xlsx')
 const exported=execFileSync('powershell.exe',['-NoProfile','-File',join(import.meta.dirname,'..','m2','export.ps1'),
   String(pid()),report.candidate?'candidate':'v122'],{encoding:'utf8',windowsHide:true,timeout:105000}).trim()
 assert.match(exported,/^export-[0-9a-f]{32}\.xlsx$/)
 const file=join(evidence,exported)
 const parser=createRequire(join(import.meta.dirname,'../../../client/package.json'))('exceljs')
 const exportedBook=new parser.Workbook()
 await exportedBook.xlsx.readFile(file)
 const sheet=exportedBook.worksheets[0]
 assert.equal(sheet.getCell('DK1200').value,21)
 for(const [address,source] of expandedCells.slice(1)){
  const cell=sheet.getCell(address)
  assert.equal(cell.formula,source.slice(1))
  assert.equal(cell.result,address==='DL1200'?42:84)
 }
 const bytes=readFileSync(file)
 report.checks.expansion={undoRedo:true,rows:1500,columns:126,reopened:true,verified:{DK1200:21,DL1200:42,DP1200:84},
    file:exported,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
}
async function reopen(db){
 const book=db.Expanded.body.workbook
 const sheet=book.sheets[book.sheetOrder[0]]
 assert.equal(sheet.rowCount,1500)
 assert.equal(sheet.columnCount,126)
 assert.equal(sheet.cellData[1199][114].v,21)
 assert.equal(sheet.cellData[1199][115].f,'=DK1200*2')
 await launch()
 await ready('ai-input');await click('open-data');await ready('ai-input')
 await create('memo','Note');await ready('ai-input')
 await click('ai-attach');await click('ai-pick-memo-Note')
 await wait('visible("ai-feed")?.dataset.attachments==="1"')
 await click('tree-'+db.Expanded.id);await mount()
 await wait('visible("ai-feed")?.dataset.attachments==="1"')
 await shot('with-attachment')
 await checkExpanded(false)
 await shot('reopened')
 await exportExpanded()
 await click('ai-reply')
 await text('ai-input','Synthetic answer')
 await click('ai-send')
 await wait('visible("ai-answer")?.innerText.includes("Synthetic answer")')
 await click('tree-'+db.Grid.id)
 await mount()
 const pre=await limit(async()=>{const p=await pixels();return p?.value>0&&p.headers>8&&p.grid>200&&p},'저장본 초기 값 표시')
 await wait('visible("ai-answer")?.innerText.includes("Synthetic answer")')
 report.checks.reopen=pre
 report.checks.assistant={initiallyOpen:true,collapsedOnSheet:true,manualKept:true,dataAndMemo:true,attachment:true,answer:true}
 await shot('with-answer')
 await shutdown()
}
try{
 await start();await initialUI()
 await checkTyping('first')
 await border()
 await checkOutside()
 await click('ai-input')
 await ctrl('a')
 await key('Backspace','Backspace',8)
 await wait('visible("ai-input")?.value===""')
 await create('sheet','Second');await mount()
 await ready('ai-input');await checkTyping('second')
 await edge(false)
 await edge(true)
 await expand()

 await shutdown()
 const db=checkDatabase()
 for(const name of ['Grid','Second']){
  const book=db[name].body.workbook
  const {cellData}=book.sheets[book.sheetOrder[0]]
  assert.equal(Number(cellData[0][0].v),7)
  assert.equal(cellData[0][1].f,'=A1*2')
  assert.equal(cellData[0][2].v,'d')
  assert.equal(cellData[0][3].v,'한글')
  if(name==='Second'){
   assert.equal(Number(cellData[1000][0].v),9)
   assert.equal(Number(cellData[0][100].v),9)
  }
 }
 report.checks.persisted=true
 await reopen(db)
 assert.deepEqual(report.network,{external:0,ws:0,errors:0,exceptions:0})
 writeFileSync(join(evidence,'sheet-ux.json'),JSON.stringify(report,null,2)+'\n')
 console.log(report)
}catch(error){
 await shot('ux-diagnosis').catch(()=>{})
 console.error('위치',await run('[visible("sheet-address")?.value,visible("sheet-value")?.value,document.activeElement?.outerHTML?.slice(0,125),document.body.innerText.slice(-200)]').catch(()=>null))
 throw error
}finally{await cleanup()}
