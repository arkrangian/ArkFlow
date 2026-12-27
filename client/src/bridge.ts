import {api,connect} from './api'
import {productVersion} from './version'
import {causeFor,checkedDiagnostic} from './diagnostics'

interface Channel {
  addEventListener(name:'message',listener:(event:MessageEvent)=>void):void
  postMessage(value:unknown):void
  postMessageWithAdditionalObjects(value:unknown,objects:File[]):void
}
const channel=(window as Window & {chrome?:{webview?:Channel}}).chrome?.webview
let generation='',seq=0
const events=new EventTarget()
const pending=new Map<string,{ok:(v:unknown)=>void,fail:(err:Error)=>void}>()
export class HostError extends Error {
  readonly diagnostic?:string
  constructor(readonly code:string,stage?:unknown,diagnostic?:unknown){
    super(causeFor(code)??({
      TOO_LARGE:'파일 크기 또는 셀 수가 한도를 넘었습니다. 범위를 줄여 다시 시도해 주세요.',
      INVALID_CSV:'CSV 또는 TSV를 읽지 못했습니다. 문자 인코딩과 구분자를 확인해 주세요.',
      FILE_EXISTS:'같은 이름의 파일이 있습니다. 다른 이름을 선택해 주세요.',
      PICK_REQUIRED:'파일이나 폴더를 직접 선택해 주세요.',VERSION_CONFLICT:'폴더가 변경되었습니다. 새로고침 후 다시 시도해 주세요.',BUSY:'진행 중인 작업을 기다려 주세요.',EXPIRED:'제안이 만료되었습니다. 다시 요청해 주세요.',STALE_SCOPE:'첨부 범위가 바뀌었습니다. 자료를 다시 선택하세요.',NOT_READY:'분석 환경을 확인해 주세요.',CANCELLED:'취소했습니다.',QUOTA_EXCEEDED:'저장 공간을 확인해 주세요.'} as Record<string,string>)[code]??'데스크톱에서 요청을 처리하지 못했습니다.')
    this.diagnostic=checkedDiagnostic(productVersion,code,stage,diagnostic)
  }
}
export function listen<T>(name:string,listener:(detail:T)=>void){
  const receive=(e:Event)=>listener((e as CustomEvent).detail)
  events.addEventListener(name,receive)
  return ()=>events.removeEventListener(name,receive)
}
export function host<T=void>(command:string,payload:object={},files?:File[],started?:(id:string)=>void){
  return new Promise<T>((resolve,reject)=>{
    if(!channel||!generation)return reject(new HostError('OFFLINE'))
    const request_id=generation+'.'+crypto.randomUUID()
    const message={v:1,request_id,command,payload}
    pending.set(request_id,{ok:v=>resolve(v as T),fail:reject})
    started?.(request_id)
    try{
      if(files)channel.postMessageWithAdditionalObjects(message,files)
      else channel.postMessage(message)
    }catch{
      pending.delete(request_id)
      reject(new HostError(files?'PICK_REQUIRED':'OFFLINE'))
    }
  })
}
export function start(ready:()=>void,unavailable:()=>void){
  if(!channel || location.origin!=='https://arkflow.example'||window!==top)return unavailable()
  channel.addEventListener('message',async ({data})=>{
    if(!generation){
      if(!/^[a-f0-9]{32}$/.test(data?.generation))return
      generation=data.generation
      try{
        connect(data.port,data.session_token)
        const status=await api.get<{ready:boolean,version:string,schema_version:number}>('/health',AbortSignal.timeout(10000))
        if(!status.ready||status.version!==productVersion||status.schema_version!==2)throw Error()
        ready()
        channel.postMessage('ready.'+generation)
      }catch{
        unavailable()
        channel.postMessage('unavailable.'+generation)
      }
      return
    }
    if(data.event){
      if(!Number.isSafeInteger(data.seq)||data.seq<=seq)return
      seq=data.seq
      events.dispatchEvent(new CustomEvent(data.event,{detail:data.payload}))
    }else{
      const item=pending.get(data.request_id)
      pending.delete(data.request_id)
      if(data.ok)item?.ok(data.result)
      else item?.fail(new HostError(data.error?.code,data.error?.stage,data.error?.diagnostic))
    }
  })
}
