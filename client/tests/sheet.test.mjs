import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
import {adjust,adjustImage,defaultPairs,parseRange,preview,propose,reference,validateRange} from '../src/sheet/tables.ts'
import {readXlsx,writeXlsx} from '../src/sheet/xlsx.ts'
import {inspectPackage} from '../src/sheet/zip.ts'

const grid=(rows,merges=[])=>({cellData:rows.map(row=>row.map(v=>({v}))),mergeData:merges.map(parseRange)})
const table={sheet_id:'s1',client_key:'t',name:'비교',layout_type:'column_header',range_a1:'B2:D7',spec:{header_depth:1,fields:[{key:'x'},{key:'y'},{key:'z'}]}}
const edit=(axis,start,count=1,remove=false)=>({axis,start,count,remove,sheet:'s1'})

test('TBL-01 / UI-04: 명확한 위쪽 제목과 왼쪽 제목, 모호한 두 방향 구별',()=>{
  const data=grid([['시간','값','평균'],[0,2,12],[3,4,13]])
  const a=parseRange('A1:C3')
  assert.deepEqual(propose(data,a),{layout:'column_header',spec:{header_depth:1},confirm:false})
  assert.equal(propose(grid([['시간',1,2],['값',0,3]]),parseRange('A1:C2')).layout,'row_header')
  assert.equal(propose(grid([['a','b'],['d','e']]),parseRange('A1:B2')).confirm,true)
  assert.equal(propose(grid([['수치',''],['가','나'],[0,2]],['A1:B1']),parseRange('A1:B3')).confirm,true)
})
test('TBL-01: 범위, 병합 경계, 중첩 거절 및 재검토 표 제외',()=>{
  for(const bad of ['A:A','$A$1','A1:B2 D2','A1:B0','B1:A1','XFE1','A1048577']) assert.throws(()=>parseRange(bad))
  assert.equal(reference(parseRange('XFD1:XFD1048576')),'XFD1:XFD1048576')
  assert.throws(()=>validateRange(grid([],['A2:B3']),table,[]),/병합/)
  const other={...table,client_key:'k'}
  assert.throws(()=>validateRange({},table,[other]),/겹/)
  assert.doesNotThrow(()=>validateRange({},table,[{...other,spec:{needs_review:true}}]))
})
test('TBL-02: 병합 제목·0·false·공백·실제 앵커와 첫 세 건',()=>{
  const a=grid([['상태','', '시간'],['값','입력',''],[0,false,null],['','',''],[1,true,3],[2,true,4],[3,false,8]],['A1:B1','C1:C2','A5:A6'])
  const {fields,records}=preview(a,parseRange('A1:C7'),'column_header',{header_depth:2})
  assert.deepEqual(fields.map(f=>f.label),['상태 / 값','상태 / 입력','시간'])
  assert.equal(records.length,3)
  assert.deepEqual(records[0].values.map(x=>x.raw),[0,false,null])
  assert.equal(records[2].values[0].addr,'A5')
  const b=preview(grid([['값',0,1],['시간',false,4]]),parseRange('A1:C2'),'row_header',{})
  assert.deepEqual(b.records[0].values.map(x=>x.raw),[0,false])
})
test('TBL-01: 항목·값 쌍, 그룹, 반복 항목, 상속',()=>{
  const a=grid([['가','길이 (mm)',1,'각도',0],['','무게 (g)',false,'각도',10],['나','각도',1]])
  const box=parseRange('A1:E3')
  const {layout,spec,confirm}=propose(a,box)
  assert.equal(layout,'key_value')
  assert.equal(confirm,true)
  assert.deepEqual(spec.pairs,defaultPairs(5,0))
  assert.throws(()=>preview(a,box,layout,spec))
  const {records,fields}=preview(a,box,layout,{...spec,fill_down:true})
  assert.equal(records.length,2)
  assert.equal(fields.filter(x=>x.label==='각도').length,2)
  assert.equal(records[0].values[2].raw,false)
  assert.equal(records[0].values[2].addr,'C2')
  assert.throws(()=>preview(a,box,layout,{...spec,group_col:1}))
})
test('TBL-04: 앞 삽입·내부 확장·끝 유지, 삭제·고유 필드·실행 취소',()=>{
  assert.equal(adjust(table,edit('row',1,2)).range_a1,'B4:D9')
  const after=adjust(table,edit('row',4,2))
  assert.equal(after.range_a1,'B2:D9')
  assert.equal(adjust(table,edit('row',7)),table)
  assert.deepEqual(adjust(after,edit('row',4,2,true)),table)
  assert.equal(adjust(table,edit('col',0,2,true)).range_a1,'A2:B7')
  const fields=adjust(table,edit('col',2)).spec.fields
  assert.equal(fields[2].key,'y')
  assert.equal(fields[3].key,'z')
  assert.deepEqual(table.spec.fields.map(f=>f.key),['x','y','z'])
  assert.deepEqual(adjust(table,edit('row',1,1,true)).spec.needs_review,true)
  assert.deepEqual(adjust(table,edit('sheet')).spec.needs_review,true)
  const card={...table,layout_type:'key_value',spec:{group_col:0,pairs:defaultPairs(3,0)}}
  assert.equal(adjust(card,edit('col',2,1,true)).spec.needs_review,true)
  assert.equal(adjust(card,edit('col',2)).spec.pairs[0].value_col,3)
  assert.equal(adjustImage({sheet_id:'s1',anchor:{row:3.25,col:2}},edit('row',2))[0].anchor.row,4.25)
})

const tiny = new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')],{type:'image/png'})
const book={sheetOrder:['s1','s2'],date1904:true,sheets:{
  s1:{name:'Sheet1',cellData:{0:{0:{v:'항목',s:{bl:1,bg:{rgb:'#FFFFFF'},cl:{rgb:'#334455'},bd:{l:{s:1,cl:{rgb:'#222222'}}}}}},
    1:{0:{v:0,t:2},1:{v:0,t:3},2:{v:'=2+2',t:1}},2:{0:{v:3,t:2,f:"=SUM(A2,'Sheet 2'!A1)"},1:{v:1.25,t:2,s:{n:{pattern:'0.00 "mm"'}}}}},
    mergeData:[parseRange('A1:B1')],columnData:{0:{w:105}},rowData:{1:{h:32}}},
  s2:{name:'Sheet 2',cellData:{0:{0:{v:3,t:2}}}}
},images:[{attachment_id:'private-attachment',sheet_id:'s1',anchor:{row:4.25,col:1.5,width:115,height:57}}]}

const workbook=()=>writeXlsx(book,async()=>tiny)
test('XLS-01 / DOC-03: 순수 패키지 XML 전수 검사와 재가져오기',async()=>{
  const xlsx=await workbook()
  const zip=await JSZip.loadAsync(await xlsx.arrayBuffer())
  let count=0
  for(const [key,item] of Object.entries(zip.files)) {
    assert.doesNotMatch(key,/customXml|vbaProject|externalLinks/i)
    if(!/\.(xml|rels)$/i.test(key)) continue
    count++
    assert.doesNotMatch(await item.async('string'),/private-attachment|arkflow|veryHidden|state="hidden"|targetmode="external"|[a-z]:\\|<definedName\b/i)
  }
  assert.ok(count>=8)
  const bytes=await xlsx.arrayBuffer()
  const copy=await readXlsx(new File([bytes],'sheet.xlsx'),async file=>{
    assert.deepEqual(await file.arrayBuffer(),await tiny.arrayBuffer())
    return 'image-copy'
  },()=>false)
  assert.equal(copy.date1904,true)
  assert.deepEqual(copy.sheetOrder.map(id=>copy.sheets[id].name),['Sheet1','Sheet 2'])
  const s=copy.sheets.s1
  assert.equal(s.cellData[1][0].v,0)
  assert.equal(s.cellData[1][1].t,3)
  assert.equal(s.cellData[1][1].v,0)
  assert.equal(s.cellData[1][2].v,'=2+2')
  assert.equal(s.cellData[1][2].f,undefined)
  assert.equal(s.cellData[2][0].v,3)
  assert.equal(s.cellData[2][0].f,"=SUM(A2,'Sheet 2'!A1)")
  assert.equal(copy.styles[s.cellData[0][0].s].cl.rgb,'#334455')
  assert.equal(copy.styles[s.cellData[2][1].s].n.pattern,'0.00 "mm"')
  assert.deepEqual(s.mergeData,book.sheets.s1.mergeData)
  assert.equal(s.columnData[0].w,105)
  assert.equal(s.rowData[1].h,32)
  assert.deepEqual(copy.images[0].anchor,book.images[0].anchor)
  const path=process.env.ARKFLOW_EVIDENCE??join(dirname(fileURLToPath(import.meta.url)),'../../sandbox/v122/evidence')
  mkdirSync(path,{recursive:true})
  writeFileSync(join(path,'sheet-roundtrip.xlsx'),new Uint8Array(bytes))
  writeFileSync(join(path,'xlsx.json'),JSON.stringify({xmlAndRelationships:count,verified:true}))
})
test('XLS-01: 숨김, 매크로, 외부 연결, 잘못된 ZIP, 암호화 거절',async()=>{
  const bytes=await (await workbook()).arrayBuffer()
  for(const mode of ['hidden','veryHidden','macro','external','upper']) {
    const zip=await JSZip.loadAsync(bytes)
    if(mode==='macro')zip.file('xl/vbaProject.bin',new Uint8Array(8))
    else if(mode==='external')zip.file('xl/_rels/custom.rels','<Relationship TargetMode="External"/>')
    else if(mode==='upper')zip.file('xl/../test.bin','')
    else zip.file('xl/workbook.xml','<workbook><sheet state="'+mode+'"/></workbook>')
    await assert.rejects(inspectPackage(await zip.generateAsync({type:'arraybuffer'})))
  }
  const copy=bytes.slice(0)
  new Uint8Array(copy)[6]|=1
  await assert.rejects(inspectPackage(copy))
  await assert.rejects(inspectPackage(new ArrayBuffer(2)))
})
test('XLS-01: 미지원 수식과 확인하지 않은 장식 손실 거절',async()=>{
  const excel=new ExcelJS.Workbook()
  const sheet=excel.addWorksheet('테스트')
  const read=async()=>readXlsx(new File([await excel.xlsx.writeBuffer()],'test.xlsx'),async()=>'',()=>false)
  sheet.getCell('A1').value={formula:'UNKNOWN(1)',result:1}
  await assert.rejects(read(),/수식/)
  sheet.getCell('A1').value='문자열'
  sheet.getCell('A1').note='메모'
  await assert.rejects(read(),/취소/)
})
