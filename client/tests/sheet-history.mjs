import {chrome} from './chrome.mjs'
import {trustedActions} from './cdp-actions.mjs'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {writeFileSync} from 'node:fs'

let out=''
const changes=[]
const stats=await chrome(async({wait,click,key,send,shot,evaluate,evidence,delay,fixture,load})=>{
  const trusted=await trustedActions({send,evaluate,wait})
  out=join(evidence,'sheet-history.json')
  await trusted.click('new-project')
  await trusted.click('name-confirm')
  await wait('!qa(".modal")&&by("open-data")')
  await trusted.click('new-document')
  await trusted.click('new-sheet')
  await trusted.click('name-confirm')
  await wait('by("sheet-address")&&!by("sheet-address").disabled&&qa(".univer-host canvas")')
  const field=async(id,text)=>{
    await trusted.text(id,text)
    await key('Enter')
    const current='by('+JSON.stringify(id)+')'
    const confirmed=id==='sheet-address'?text.split(':')[0]:text
    await wait('document.activeElement!=='+current+'&&'+current+'.value==='+JSON.stringify(confirmed))
  }
  for(const [addr,v] of Object.entries({B2:'시료',C2:'값',D2:'지표',B3:'1',C3:'5',D3:'10',B4:'2',C4:'6',D4:'20'})) {
    await field('sheet-address',addr)
    await field('sheet-value',v)
  }
  await field('sheet-address','B2:D4')
  await trusted.click('sheet-table-add')
  await trusted.click('table-apply')
  await wait('by("sheet-tables")&&!qa(".sh-dialog")')
  let pos=await evaluate('(()=>{const {x,y}=qa(".univer-host").getBoundingClientRect();return {x,y}})()')
  const mouse=async (x,y,button='left')=>{
    const options={x:pos.x+x,y:pos.y+y,button,clickCount:1}
    for(const type of ['mouseMoved','mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{...options,type})
    await delay(300)
  }
  const track=()=>evaluate(`window.saved=[]
    const fetchImpl=window.fetch
    window.fetch=async(...args)=>{
      const response=await fetchImpl(...args)
      if(String(args[0]).endsWith('/content')&&args[1].method==='PUT'){
        const result=await response.clone().json()
        if(result.error)console.error(result.error.message)
        else window.saved.push(result)
      }
      return response
    }`)
  await track()
  const menu=async(x,y,option)=>{
    await mouse(x,y,'right')
    const item=await evaluate(`(()=>{const el=[...document.body.querySelectorAll('*')].reverse().find(el=>el.innerText?.trim().startsWith(${JSON.stringify(option)}) && el.getBoundingClientRect().height>0); if(!el)return null;const {x,y,width,height}=el.getBoundingClientRect();return {x:x+Math.min(width/2,44),y:y+height/2}})()`)
    if(!item){await shot('sheet-menu');console.log(await evaluate('document.body.innerText.slice(-350)'))}
    assert(item,option)
    await mouse(item.x-pos.x,item.y-pos.y)
  }
  const check=async(range,review=false,layout='raw_grid')=>{
    const count=await evaluate('saved.length')
    await click('save')
    await wait('saved.length>'+count+' && qa(".view.active").dataset.state==="ready"',3000)
    const t=await evaluate('saved.at(-1).tables[0]')
    assert.equal(t.range_a1,range)
    assert.equal(!!t.spec.needs_review,review)
    assert.equal(t.layout_type,layout)
    if(!review)assert.equal(t.error_code,null)
    changes.push({range,review,layout})
    console.log(range,review)
  }
  await check('B2:D4')
  await menu(22,93,'위에 행 삽입')
  await check('B2:D5')
  await key('z',2)
  await check('B2:D4')
  await key('y',2)
  await check('B2:D5')
  await menu(22,93,'선택한 행 삭제')
  await check('B2:D4')
  await menu(300,10,'왼쪽에 열 삽입')
  await check('B2:E4')
  await menu(300,10,'선택한 열 삭제')
  await check('B2:D4')
  await menu(22,64,'선택한 행 삭제')
  await check('B2:D3')
  await key('z',2)
  await check('B2:D4')
  await menu(300,10,'왼쪽에 열 삽입')
  await check('B2:E4')
  await key('z',2)
  await check('B2:D4')

  // 구형 표의 제목 손실 검사는 자유 영역 표와 별도로 유지한다.
  const model=await evaluate('saved.at(-1)')
  const copy=await fixture('POST','projects/'+model.project_id+'/documents',{kind:'sheet',name:'이전 표'})
  const saved=await fixture('PUT','documents/'+copy.id+'/content',{expected_version:copy.version,
    body:model.body,removed_table_ids:[],tables:[{sheet_id:model.tables[0].sheet_id,name:'예전 구조',
      range_a1:'B2:D4',layout_type:'column_header',client_key:'legacy',spec:{header_depth:1}}]})
  assert.equal(saved.tables[0].error_code,null)
  await load()
  await track()
  const ui=await trustedActions({send,evaluate,wait})
  await ui.click('tree-'+copy.id)
  await wait('by("sheet-address") && qa(".univer-host canvas") && by("sheet-tables")')
  await ui.text('sheet-address','B2')
  await key('Enter')
  await wait('by("sheet-value").value==="시료"')
  pos=await evaluate('(()=>{const {x,y}=qa(".univer-host").getBoundingClientRect();return {x,y}})()')
  await menu(22,64,'선택한 행 삭제')
  await check('B2:D4',true,'column_header')
  await key('z',2)
  await check('B2:D4',false,'column_header')
  await ui.click('sheet-tables')
  const rename='[...document.querySelectorAll(".sh-tables button")].find(b=>b.textContent.includes("구조 수정"))'
  await wait(rename)
  await evaluate(rename+'.click()')
  await wait('qa(".sh-dialog summary") && by("table-convert-raw")')
  await ui.click('table-convert-raw')
  await wait('by("table-note") && !qa(".sh-dialog summary")')
  await ui.click('table-apply')
  await wait('!qa(".sh-dialog")')
  await check('B2:D4')
  assert.equal(await evaluate('saved.at(-1).tables[0].id'),saved.tables[0].id)
  assert.equal(await evaluate('Object.hasOwn(saved.at(-1).tables[0].spec,"header_depth")'),false)
})
writeFileSync(out,JSON.stringify({changes,stats},null,2))
console.log({changes,stats})
