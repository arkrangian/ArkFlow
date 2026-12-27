import type {DocumentDto} from './api'
import {api,ApiError} from './api.ts'
import type {EditorHandle} from './editor'
export type State='loading'|'ready'|'dirty'|'saving'|'save_error'

// 화면의 마운트 여부와 별개로 각 탭이 버전과 미확정 작업을 소유한다.
export class Session {
  editor:EditorHandle|null=null
  state:State='loading'
  error=''
  conflict=false
  changed=0
  accepted=0
  epoch=0
  importing:File|null=null
  importError=false
  pending?:Promise<void>
  doc:DocumentDto
  readonly notify:()=>void
  constructor(doc:DocumentDto,notify:()=>void){this.doc=doc;this.notify=notify}
  get dirty(){return this.changed!==this.accepted}
  touch=()=>{
    this.changed++
    if(!this.pending&&!this.conflict)this.state='dirty'
    this.notify()
  }
  failed=(message:string)=>{
    this.state='save_error'
    this.error=message
    this.notify()
  }
  reset(doc:DocumentDto){
    this.doc=doc
    this.conflict=false
    this.error=''
    this.state='ready'
    this.accepted=this.changed
    this.epoch++
    this.notify()
  }
  async save(live=()=>true):Promise<boolean>{
    while(this.pending)await this.pending
    if(!live())return false
    if(this.importing||this.importError)throw Error('가져오기를 먼저 완료하거나 취소해 주세요.')
    if(this.conflict)throw Error(this.error)
    if(!this.editor){
      if(this.dirty||this.error)throw Error(this.error||'문서 준비 중입니다.')
      return false
    }
    let sent=false
    const flush=async()=>{
      await this.editor!.commit()
      if(!live())return
      if(!this.dirty){this.state='ready';this.error='';return}
      this.state='saving'
      this.notify()
      const sequence=this.changed
      const draft=await this.editor!.snapshot()
      if(!live())return
      const doc=await api.write<DocumentDto>('/documents/'+this.doc.id+'/content','PUT',{expected_version:this.doc.version,...draft})
      sent=true
      this.doc=doc
      this.accepted=sequence
      this.editor?.saved(doc)
      this.error=''
      this.state=this.dirty?'dirty':'ready'
    }
    this.pending=flush().catch(error=>{
      this.conflict=error instanceof ApiError&&error.code==='VERSION_CONFLICT'
      this.failed(this.conflict?'현재 저장본과 버전이 다릅니다.':error instanceof Error?error.message:'저장 실패')
      throw error
    }).finally(()=>{this.pending=undefined;this.notify()})
    await this.pending
    return sent
  }
}
export class CloseGate {
  id=''
  timer?:ReturnType<typeof setTimeout>
  readonly lock:(busy:boolean)=>void
  readonly finish:(id:string,allowed:boolean)=>void
  constructor(lock:CloseGate['lock'],finish:CloseGate['finish']){this.lock=lock;this.finish=finish}
  cancel(id:string){
    if(!id||this.id!==id)return
    this.id=''
    clearTimeout(this.timer)
    this.lock(false)
  }
  async run(id:string,flush:(live:()=>boolean)=>Promise<boolean>,timeout=14500){
    if(!id||this.id)return
    this.id=id
    const live=()=>this.id===id
    this.lock(true)
    this.timer=setTimeout(()=>{if(live()){this.cancel(id);this.finish(id,false)}},timeout)
    const result=await flush(live).catch(()=>false)
    if(!live())return
    clearTimeout(this.timer)
    if(!result)this.cancel(id)
    this.finish(id,result)
  }
}
