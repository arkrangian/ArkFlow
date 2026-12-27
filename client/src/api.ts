import type {Node,Document,Image,Table as RemoteTable,Definition as RemoteDefinition} from './schema'
export type DocNode=Node
export type Definition=Omit<RemoteDefinition,'spec'>&{spec:Record<string,unknown>}
export type Table=Omit<RemoteTable,'spec'> & Definition
export type DocumentDto=Omit<Document,'tables'> & {tables:Table[]}
type ImageDto=Image
type Page<T>={items:T[],next_cursor:string|null,entry_version?:string}
export class ApiError extends Error {
  readonly status:number
  readonly code:string
  constructor(status:number,code:string,message:string,details?:{line?:number}){super(details?.line?details.line+'줄 · '+message:message);this.status=status;this.code=code}
}
let origin='',token=''
export function connect(port:number, session:string){
  if(origin || !Number.isInteger(port)||port<1||port>65535||!/^[-\w]{43}$/.test(session))throw Error('연결 정보가 유효하지 않습니다.')
  origin='http://127.0.0.1:'+port+'/api/v1'
  token=session
}
async function send<T>(path:string,method='GET',body?:unknown,signal?:AbortSignal,binary=false,idempotencyKey?:string):Promise<T>{
  if(!origin||!path.startsWith('/'))throw Error('연결을 확인해 주세요.')
  const headers:Record<string,string>={Authorization:'Bearer '+token}
  if(method!=='GET')headers['Idempotency-Key']=idempotencyKey??crypto.randomUUID()
  if(body!==undefined&&!(body instanceof FormData))headers['Content-Type']='application/json'
  const res=await fetch(origin+path,{method,headers,body:body instanceof FormData?body:JSON.stringify(body),credentials:'omit',redirect:'error',signal:signal??AbortSignal.timeout(60000)})
  if(!res.ok){
    const err=(await res.json().catch(()=>({}))).error
    throw new ApiError(res.status,err?.code??'',err?.message??'작업을 완료하지 못했습니다.',err?.details)
  }
  if(res.status===204)return undefined as T
  return binary?await res.blob() as T:res.json()
}
async function page<T>(path:string,signal?:AbortSignal,again=true):Promise<Page<T>>{
  const items:T[]=[]
  let cursor:string|null=null, part:Page<T>
  do{
    try{
      part=await send<Page<T>>(path+(path.includes('?')?'&':'?')+'limit=200'+(cursor?'&cursor='+encodeURIComponent(cursor):''),'GET',undefined,signal)
    } catch(err){
      if(again&&err instanceof ApiError&&err.code==='STALE_CURSOR')return page(path,signal,false)
      throw err
    }
    cursor=part.next_cursor
    items.push(...part.items)
  }while(cursor)
  return {...part,items}
}
export const api={
  get:<T>(path:string,signal?:AbortSignal)=>send<T>(path,'GET',undefined,signal),
  write:<T>(path:string,method:'PATCH'|'PUT'|'POST'|'DELETE',body?:unknown,key?:string)=>send<T>(path,method,body,undefined,false,key),
  page,
  image:(id:string,signal?:AbortSignal)=>send<Blob>('/attachments/'+id,'GET',undefined,signal,true),
  upload(docId:string,file:File){
    const form=new FormData()
    form.append('file',file)
    return send<ImageDto>('/documents/'+docId+'/attachments','POST',form)
  }
}
