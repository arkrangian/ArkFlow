import type {DocumentDto} from './api'
import type {Entry,Attachment,SetScope,Prompt,Scope,Answer} from './schema'
export type Target=SetScope['targets'][number]
export function source({kind,path,entry_version}:Entry):Target{return {kind,path,entry_version}}
export function targetKey(t:Target){
  switch(t.kind){
    case 'memo':return 'memo:'+t.document_id
    case 'table':return 'table:'+t.table_id
    case 'result':return 'result:'+t.reference_id
    default:return 'source:'+t.path.toLowerCase()
  }
}
// 서버의 revoke_document는 변경한 문서를 참조한 범위 전체에 적용된다.
// 변경 과정에서 제거한 표도 있으므로 저장 전후 ID의 합집합을 사용한다.
export function savedSelection(before:DocumentDto, after:DocumentDto, key:string, targets:Target[]){
  if(before.id!==after.id||before.project_id!==after.project_id||after.version<before.version)
    throw Error('현재 시트의 저장 버전을 확인해 주세요.')
  const ids=new Set([...before.tables,...after.tables].map(t=>t.id))
  const revoked=targets.some(t=>t.kind==='table'&&ids.has(t.table_id)&&t.version!==after.version)
  const table=after.tables.find(t=>t.id===key||t.client_key===key)
  const valid=table&&table.document_id===after.id&&!table.error_code&&!table.spec.needs_review&&
    table.attempted_version===after.version&&table.good_version===after.version
  return {revoked,table:valid?table:undefined}
}
export function overlap(a:Target,b:Target){
  if(!('path'in a && 'path'in b))return false
  const under=(p:string,parent:string)=>!parent||p.toLowerCase().startsWith(parent.toLowerCase()+'/')
  return (a.kind==='folder'&&under(b.path,a.path))||(b.kind==='folder'&&under(a.path,b.path))
}
export function isOutput(path:string){return /^output(?:\/|$)/i.test(path)}

// 검증을 모두 마친 뒤에만 한 세대로 전송한다. 이미 붙인 항목의 순서와 버전은 유지한다.
export function attachmentPlan(current:Target[],incoming:Target[],labels:Attachment[]=[]) {
  const next=[...current]
  const keys=new Set(current.map(targetKey))
  for(const item of incoming){
    if('path'in item && isOutput(item.path))throw Error('확정된 결과는 실행 기록에서 첨부해 주세요.')
    const key=targetKey(item)
    if(keys.has(key))continue
    if(next.length>=20)throw Error('한 번에 20개까지 첨부할 수 있습니다.')
    const conflict=next.findIndex(t=>overlap(t,item))
    if(conflict>=0){
      const label=labels[conflict]?.label
      throw Error((label?'‘'+label+'’와 범위가 겹칩니다.':'폴더와 하위 항목의 범위가 겹칩니다.')+' 한쪽만 선택하세요.')
    }
    keys.add(key)
    next.push(item)
  }
  if(next.length===current.length)throw Error('새로 첨부할 항목이 없습니다.')
  return next
}
export function canMention(text:string,index:number,reply:boolean,composing:boolean){
  return !composing&&!reply&&index>=0&&text[index]==='@'&&(index===0||/\s/.test(text[index-1]))
}
export function visibleChips(width:number,actions:number[],chips:number[],extra:number[],gap=5){
  function fits(items:number[]){
    let rows=1,line=0
    for(const item of items){
      if(line&&line+gap+item>width){rows++;line=0}
      if(rows>2||item>width)return false
      line+=line?gap+item:item
    }
    return true
  }
  for(let n=chips.length;n>=0;n--){
    if(fits([...actions,...chips.slice(0,n),...(n<chips.length?[extra[chips.length-n-1]]:[])]))return n
  }
  return 0
}
export function checkedPrompt(p:Prompt,selected:Attachment[]){
  if(p.text.length>240000||p.text.length!==p.utf16_units)throw Error('복사할 원문 길이가 잘못되었습니다.')
  if(p.attachments.length!==selected.length||p.attachments.some((a,i)=>a.id!==selected[i].id))throw Error('첨부 범위를 다시 확인하세요.')
  return p
}
export function importSkill(name:string,bytes:ArrayBuffer){
  if(bytes.byteLength>65536||!/^.+\.md$/i.test(name))throw Error('64 KiB 이하 Markdown 파일을 선택하세요.')
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  if(text.includes('\0'))throw Error('UTF-8 Markdown 본문을 확인하세요.')
  const match=/^# ([^\r\n]+)(?:\r?\n|$)/.exec(text)
  return {name:match?.[1]??name.slice(0,-3),body:match?text.slice(match[0].length):text}
}
export function exportText(name:string,content:string){
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([content],{type:'text/plain;charset=utf-8'}))
  link.download=name
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),30000)
}

// 같은 제출의 응답이 유실되어도 대화·세대·응답 원문이 같을 때만 두 식별자를 재사용한다.
export type Submission={conversation:string,key:string,body:Answer}
export function submission(scope:Scope,reply:string,turn?:string,last?:Submission):Submission{
  const {generation,conversation_id:conversation}=scope
  if(last?.conversation===conversation&&last.body.generation===generation&&
    last.body.reply===reply&&last.body.turn_id===turn)return last
  return {conversation,key:crypto.randomUUID(),body:{generation,reply,...(turn?{turn_id:turn}:{direct_id:crypto.randomUUID()})}}
}

// 표시용으로만 남긴 이전 첨부에는 재사용 가능한 결과 참조를 두지 않는다.
export type Review={selection:{target?:Exclude<Target,{kind:'result'}>,label:string}[],skill_id:string|null}
export function reviewScope(scope:Scope,targets:Target[]):Review{
  return {selection:scope.attachments.map(({label},i)=>{
    const target=targets[i]
    return target?.kind==='result'?{label}:{target,label}
  }),skill_id:scope.skill_id}
}
