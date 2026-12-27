import JSZip from 'jszip'

const LIMIT = 256 * 1024 * 1024
const fail = (reason='올바른 통합 문서 패키지가 아닙니다.'):never=>{throw new Error(reason)}

// ZIP64, 분할 디스크, 중복 경로, 암호화, 링크는 압축을 풀기 전에 제외한다.
function directory(data:ArrayBuffer) {
  const bytes=new DataView(data)
  const u16=(i:number)=>bytes.getUint16(i,true), u32=(i:number)=>bytes.getUint32(i,true)
  let end=data.byteLength-22
  while(end>=Math.max(0,data.byteLength-65557) && u32(end)!==0x06054b50) end--
  if(end<0 || u32(end)!==0x06054b50 || end+22+u16(end+20)!==bytes.byteLength ||
     u16(end+4) || u16(end+6) || u16(end+8)!==u16(end+10)) fail()
  const entries=u16(end+10)
  let at=u32(end+16), expanded=0
  if (at+u32(end+12)!==end || entries>10000 || !entries) fail('압축 항목 수 또는 패키지 크기를 확인하세요.')
  const names=new Set<string>()
  for (let i=0;i<entries;i++) {
    if (at+46>end || u32(at)!==0x02014b50) fail()
    const len=u16(at+28), local=u32(at+42)
    if (u16(at+8)&0x41 || ![0,8].includes(u16(at+10)) || local+30>end ||
        u32(local)!==0x04034b50 || (u16(local+6)&0x41) || (u32(at+38)>>>28)===10) fail('암호화 또는 지원하지 않는 압축 형식입니다.')
    const name=new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(data,at+46,len)).normalize('NFC').toLowerCase()
    if (!name || /^\/|\\|:|\/\/|(?:^|\/)\.{1,2}(?:\/|$)|[\u0000-\u001f]/.test(name) ||
        names.has(name) || name.includes('%') || len!==u16(local+26) ||
        new Uint8Array(data,at+46,len).some((b,k)=>b!==bytes.getUint8(local+30+k))) fail('패키지 경로 중복이나 손상이 있습니다.')
    names.add(name)
    if (/vba(project|data)|^xl\/(externallinks|connections|querytables|embeddings|activex|macrosheets|dialogsheets)|\.(exe|dll|vba)$/i.test(name))
      fail('매크로, 실행 객체, 외부 연결은 가져올 수 없습니다.')
    expanded+=u32(at+24)
    if (expanded>LIMIT) fail('압축 해제 크기가 256 MiB를 초과합니다.')
    at+=46+len+u16(at+30)+u16(at+32)
  }
  if (at!==end || !names.has('xl/workbook.xml') || !names.has('[content_types].xml')) fail()
}

// ZIP 헤더의 전개 크기를 그대로 신뢰하지 않고 스트림에서도 상한을 검사한다.
function unpack(member:JSZip.JSZipObject, count:(n:number)=>boolean):Promise<string> {
  return new Promise((resolve,reject)=>{
    const decoder = new TextDecoder('utf-8',{fatal:true})
    const xml = /\.(xml|rels)$/i.test(member.name)
    let result=''
    const stream = (member as JSZip.JSZipObject & {internalStream:(type:'uint8array')=>JSZip.JSZipStreamHelper<Uint8Array>}).internalStream('uint8array')
    stream.on('data',part=>{
      try {
        if (!count(part.byteLength)) fail('압축 해제 크기가 256 MiB를 초과합니다.')
        if (xml) result+=decoder.decode(part,{stream:true})
      } catch (error) {stream.pause();reject(error)}
    })
    stream.on('error',reject)
    stream.on('end',()=>{
      try {resolve(result+decoder.decode())} catch(error) {reject(error)}
    })
    stream.resume()
  })
}

export async function inspectPackage(data:ArrayBuffer, exporting=false) {
  directory(data)
  const zip=await JSZip.loadAsync(data)
  const losses=new Set<string>()
  let total=0
  for (const item of Object.values(zip.files)) {
    if (item.dir) continue
    const xml=await unpack(item,count=>(total+=count)<=LIMIT)
    if (!xml) continue
    if (/<!DOCTYPE|<!ENTITY|macroenabled|vbaProject|<(?:\w+:)?(?:oleObject|externalReference|externalLink|control)\b/i.test(xml))
      fail('매크로 및 실행 객체는 허용되지 않습니다.')
    if (item.name.endsWith('.rels') && (/\bTargetMode\s*=\s*["']External|\bTarget\s*=\s*["'](?:\w+:|\/\/|\\\\)|&#/i.test(xml))) fail('외부 연결은 허용되지 않습니다.')
    if (item.name==='xl/workbook.xml' && /<(\w+:)?sheet\b[^>]*\bstate\s*=\s*["'](?!visible["'])/i.test(xml)) fail('숨김 시트가 있습니다.')
    if (exporting && (/^customXml\//i.test(item.name) || /<(\w+:)?definedName\b|(?:file:\/\/\/|[a-z]:\\)/i.test(xml)))
      fail('내보내기 허용 범위를 벗어난 정보가 있습니다.')
    if (/<(\w+:)?conditionalFormatting\b/.test(xml)) losses.add('조건부 서식')
    if (/<(\w+:)?(?:sp|cxnSp|graphicFrame)\b/.test(xml)) losses.add('도형 또는 차트')
    if (/<(\w+:)?(?:gradientFill|patternFill patternType="(?:dark|light))\b/.test(xml)) losses.add('배경 무늬')
    if (/<(\w+:)?rPr\b/.test(xml)) losses.add('셀 안의 부분 서식')
    if (/^xl\/comments/i.test(item.name)) losses.add('셀 메모')
    if (/^xl\/tables\//i.test(item.name)) losses.add('표 서식')
  }
  return [...losses]
}
