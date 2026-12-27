import type {Thread} from './relay'

type Conversation = Pick<Thread,'messages'|'attachments'|'draft'|'reply'|'review'|'preview'|
  'waiting'|'pending'|'reviewing'|'busy'|'error'>

// 별도 사용자 선택이 없을 때만 시트 진입 시점의 대화 상태로 결정한다.
export function assistantOnEntry(choice:boolean|undefined,kind:string|undefined,t:Conversation){
  return choice??(kind!=='sheet'||Boolean(t.messages.length||t.attachments.length||t.draft||t.reply||
    t.review||t.preview||t.waiting||t.pending||t.reviewing||t.busy||t.error))
}
