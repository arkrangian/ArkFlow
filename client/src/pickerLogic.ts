import type {Entry} from './schema'

// 실제 확인한 항목과 탐색 한도에 걸려 생략한 항목을 구분한다.
const limit=200
export async function searchFiles(query:string,read:(path:string)=>Promise<{items:Entry[]}>){
  const parents=[''],items:Entry[]=[]
  for(let i=0;i<parents.length;i++){
    if(i===limit)return {items,truncated:true}
    for(const row of (await read(parents[i])).items){
      if(row.path.split('/')[0].toLowerCase()==='output')continue
      if(row.kind==='folder'&&parents.length<=limit)parents.push(row.path)
      if(!row.name.toLowerCase().includes(query))continue
      if(items.length===limit)return {items,truncated:true}
      items.push(row)
    }
  }
  return {items,truncated:false}
}

type Source={isFetching:boolean,isError:boolean,isPending:boolean}
export function pickerNotice(query:string,count:number,sources:Source[],limited:boolean){
  if(sources.some(x=>x.isError))return '일부 항목을 불러오지 못했습니다.'
  if(sources.some(x=>x.isPending||x.isFetching))return query?'검색 중…':'목록을 불러오는 중…'
  if(!query)return ''
  if(limited)return '폴더 또는 결과 200개 검색 한도에 도달했습니다. 폴더를 직접 펼쳐 확인해 주세요.'
  return count?'':'일치하는 항목이 없습니다'
}

export function emptyHint(section:'table'|'memo',query:string,count:number,status:Source){
  if(query||count||status.isPending||status.isFetching||status.isError)return ''
  return section==='table'?'지정된 AI 표가 없습니다':'작성된 메모가 없습니다'
}
