import {Component,useLayoutEffect,useRef,useState,type ReactNode} from 'react'
import {api,type DocumentDto} from './api'
import {host,listen} from './bridge'
import type {Session} from './session'
import {DiagnosticCopy} from './ui'
import {productVersion} from './version'

// 문서명, 예외 메시지, 스택, 경로는 수집하지 않는다.
function Diagnostic({code}:{code:'APP_RENDER_FAILED'|'SHEET_RENDER_FAILED'|'MEMO_RENDER_FAILED'}){
  return <DiagnosticCopy text={'app='+productVersion+' | stage=Render | code='+code}/>
}

function EditorRecovery({session:s}:{session:Session}){
  const sheet=s.doc.kind==='sheet'
  const [state,set]=useState<'idle'|'confirm'|'loading'|'error'>('idle')
  const request=useRef<AbortController>()
  useLayoutEffect(()=>()=>request.current?.abort(),[])
  async function reopen(){
    if(request.current)return
    if(state!=='confirm'&&(s.dirty||s.pending||s.importing||s.importError||s.conflict)){
      set('confirm')
      return
    }
    set('loading')
    const controller=request.current=new AbortController()
    const epoch=s.epoch
    try{
      // 진행 중인 저장과 경합하지 않도록 완료 후 마지막 확정본을 읽는다.
      await s.pending?.catch(()=>{})
      const doc=await api.get<DocumentDto>('/documents/'+s.doc.id,AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]))
      if(controller.signal.aborted||s.epoch!==epoch)return
      s.importing=null
      s.importError=false
      s.reset(doc)
    }catch{
      if(!controller.signal.aborted)set('error')
    }finally{request.current=undefined}
  }
  return <div className="empty recovery" data-testid="editor-recovery">
    <div className="recovery-card">
      <h2 role="alert">{sheet?'시트':'메모'}를 표시할 수 없습니다.</h2>
      <p aria-live="polite">{state==='confirm'?'저장하지 않은 변경 사항을 버리고 마지막 저장본을 여시겠어요?':
        state==='error'?'저장본을 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.':
        '마지막 저장본을 다시 열 수 있습니다. 다른 탭은 계속 사용할 수 있습니다.'}</p>
      <div className="recovery-actions">
        {state==='confirm'?<>
          <button className="btn btn-outline" data-testid="reopen-cancel" onClick={()=>set('idle')}>취소</button>
          <button className="btn btn-primary" data-testid="reopen-confirm" onClick={reopen}>변경 버리고 열기</button>
        </>:<>
          <button className="btn btn-primary" data-testid="editor-reopen" disabled={state==='loading'} onClick={reopen}>
            {state==='loading'?'저장본 여는 중…':sheet?'시트 다시 열기':'메모 다시 열기'}
          </button>
          <Diagnostic code={sheet?'SHEET_RENDER_FAILED':'MEMO_RENDER_FAILED'}/>
        </>}
      </div>
    </div>
  </div>
}

function AppRecovery({retry}:{retry:()=>void}){
  // 작업공간이 해제된 동안에도 창 닫기 요청에 응답한다.
  useLayoutEffect(()=>listen<{request_id:string}>('prepare_close',({request_id})=>{
    void host('close_result',{request_id,canClose:true}).catch(()=>{})
  }),[])
  return <main className="af app" data-testid="app-recovery">
    <header className="titlebar"><span className="brand">ArkFlow</span>
      <button className="win-btn close" aria-label="닫기" onClick={()=>void host('window_close').catch(()=>{})}>×</button>
    </header>
    <div className="empty recovery">
      <div className="recovery-card">
        <h2 role="alert">작업공간을 표시할 수 없습니다.</h2>
        <p>작업공간을 다시 엽니다. 저장하지 않은 변경 사항은 복구되지 않을 수 있습니다.</p>
        <div className="recovery-actions">
          <button className="btn btn-primary" data-testid="app-retry" onClick={retry}>다시 시도</button>
          <Diagnostic code="APP_RENDER_FAILED"/>
        </div>
      </div>
    </div>
  </main>
}

export default class ErrorBoundary extends Component<{children:ReactNode;session?:Session}>{
  state={failed:false}
  static getDerivedStateFromError(){return {failed:true}}
  render(){
    if(!this.state.failed)return this.props.children
    return this.props.session?<EditorRecovery session={this.props.session}/>:<AppRecovery retry={()=>this.setState({failed:false})}/>
  }
}
