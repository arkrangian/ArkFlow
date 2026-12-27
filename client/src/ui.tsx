import {forwardRef,useRef,useState,type ReactNode,type ComponentPropsWithoutRef,type ReactElement} from 'react'
import * as Tooltip from '@radix-ui/react-tooltip'
import * as Dialog from '@radix-ui/react-dialog'
import * as Popover from '@radix-ui/react-popover'
import {X} from 'lucide-react'
import {toast} from 'sonner'
import {HostError} from './bridge'
import {ApiError} from './api'

export const explain=(e:unknown)=>e instanceof TypeError?'연결을 확인하고 다시 시도해 주세요.':e instanceof ApiError&&e.code==='VERSION_CONFLICT'?'다른 변경 사항이 있습니다. 현재 상태를 확인해 주세요.':e instanceof Error?e.message:'작업을 완료하지 못했습니다.'
export function report(e:unknown){
  if(e instanceof HostError&&e.code==='CANCELLED')return
  toast.error(explain(e))
}
export function DiagnosticCopy({text}:{text:string}){
  const [manual,show]=useState(false)
  async function copy(){
    try{
      await navigator.clipboard.writeText(text)
      toast.success('진단 정보를 복사했습니다.')
    }catch{show(true)}
  }
  return manual?<label className="flex-1">Ctrl+C로 진단 정보를 복사해 주세요.
    <input className="input" readOnly value={text} onFocus={e=>e.currentTarget.select()} autoFocus data-testid="diagnostic-text"/>
  </label>:<button className="btn btn-outline btn-sm" data-testid="diagnostic-copy" onClick={copy}>진단 정보 복사</button>
}
export const Icon=forwardRef<HTMLButtonElement,ComponentPropsWithoutRef<'button'>&{label:string}>(
  ({label,className='icon-btn',...props},ref)=><Tooltip.Root>
    <Tooltip.Trigger asChild><button type="button" {...props} aria-label={label} className={className} ref={ref}/></Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content className="af-tip" sideOffset={5}>{label}</Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>)
export function Menu({trigger,children,align='start'}:{trigger:ReactElement,children:ReactNode,align?:'start'|'end'}){
  return <Popover.Root><Popover.Trigger asChild>{trigger}</Popover.Trigger>
    <Popover.Portal><Popover.Content className="af menu" sideOffset={4} align={align} collisionPadding={5}>{children}</Popover.Content></Popover.Portal>
  </Popover.Root>
}
export function Item({children,...props}:ComponentPropsWithoutRef<'button'>){
  return <Popover.Close asChild><button className="menu-row" type="button" {...props}>{children}</button></Popover.Close>
}
export function Modal({title,close,children,custom=false,settings=false,focus}:{title:string,close:()=>void,children:ReactNode,custom?:boolean,settings?:boolean,focus?:HTMLElement|null}){
  const before=useRef(focus??document.activeElement)
  return <Dialog.Root open onOpenChange={open=>{if(!open)close()}}><Dialog.Portal>
    <Dialog.Overlay className="af-shade"/>
    <Dialog.Content className={'af modal'+(settings?' settings-dialog':'')} aria-describedby={undefined}
      onEscapeKeyDown={e=>{if(e.isComposing)e.preventDefault()}}
      onCloseAutoFocus={e=>{
        e.preventDefault()
        const prev=before.current
        const next=prev instanceof HTMLElement&&prev.isConnected&&prev!==document.body?prev:document.querySelector<HTMLElement>('.tab.active button')??document.querySelector<HTMLElement>('.cmd-pill')
        next?.focus({preventScroll:true})
      }}>
      {custom?<Dialog.Title hidden>{title}</Dialog.Title>:<header className="dialog-head"><Dialog.Title className="modal-title">{title}</Dialog.Title><Icon label="닫기" onClick={close}><X/></Icon></header>}
      {children}
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>
}
export type Action={title:string,initial?:string,detail?:string,confirm?:string,apply:(value:string)=>Promise<unknown>}
export function ActionDialog({action,close}:{action:Action,close:()=>void}){
  const [value,set]=useState(action.initial??''),[pending,wait]=useState(false),[error,fail]=useState('')
  return <Modal title={action.title} close={()=>{if(!pending)close()}}>
    <form data-action-busy={pending} onSubmit={e=>{
      e.preventDefault()
      if(pending)return
      wait(true)
      action.apply(value.trim()).then(close).catch(e=>{wait(false);fail(explain(e))})
    }}>
      <div className="dialog-body">{action.detail}{action.initial!==undefined&&<input aria-label="이름" maxLength={120} required className="input" data-testid="name-input" value={value} onFocus={e=>e.target.select()} onChange={e=>set(e.target.value)}/>}
      {error&&<div role="alert" className="notice">{error}</div>}</div>
      <footer className="dialog-foot"><button type="button" disabled={pending} className="btn btn-outline" onClick={close}>취소</button><button className="btn btn-primary" data-testid="name-confirm" disabled={pending||action.initial!==undefined&&!value.trim()}>{action.confirm??'확인'}</button></footer>
    </form>
  </Modal>
}
export function Retry({retry,error}:{retry:()=>unknown,error:unknown}){
  return <div role="alert" className="notice">{explain(error)}
    {error instanceof HostError&&error.diagnostic&&<DiagnosticCopy text={error.diagnostic}/>}
    <button className="btn btn-outline btn-sm" onClick={retry}>다시 시도</button></div>
}
