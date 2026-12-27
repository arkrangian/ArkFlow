import {forwardRef,useImperativeHandle,useEffect,useState,useRef} from 'react'
import {useQuery} from '@tanstack/react-query'
import {ImagePlus} from 'lucide-react'
import {api} from './api'
import type {EditorHandle,EditorProps} from './editor'
import {Icon,explain} from './ui'

function Picture({id,alt,documentId}:{id:string,alt:string,documentId:string}){
  const {data,isError}=useQuery({queryKey:['image',documentId,id],queryFn:({signal})=>api.image(id,signal)})
  const [url,setUrl]=useState('')
  useEffect(()=>{
    if(!data)return
    const src=URL.createObjectURL(data)
    setUrl(src)
    return ()=>URL.revokeObjectURL(src)
  },[data])
  return url?<img src={url} alt={alt}/>:<span>{isError?'이미지를 확인할 수 없습니다.':'이미지 로드 중…'}</span>
}
function Preview({text,doc,allowed}:{text:string,doc:string,allowed:Set<string>}){
  return <article className="memo-wrap">{text.split('\n').map((line,i)=>{
    const Tag=line.startsWith('# ')?'h1':line.startsWith('## ')?'h2':line.startsWith('- ')?'li':'p'
    const body=line.replace(/^(?:#{1,2}|-) /,'')
    return <Tag key={i}>{body.split(/(!\[[^\]]{0,200}\]\(attachment:[a-f\d-]{36}\)|\*\*[^*]+\*\*|`[^`]+`)/g).map((s,j)=>{
      const img=/^!\[([^\]]*)\]\(attachment:([a-f\d-]{36})\)$/.exec(s)
      if(img&&allowed.has(img[2]))return <Picture key={img[2]+j} documentId={doc} id={img[2]} alt={img[1]}/>
      if(j%2&&s.startsWith('**'))return <strong key={j}>{s.slice(2,-2)}</strong>
      if(j%2&&s.startsWith('`'))return <code key={j}>{s.slice(1,-1)}</code>
      return s
    })}</Tag>
  })}</article>
}

export default forwardRef<EditorHandle,EditorProps>(function Memo({doc,onChange,onError},ref){
  const text=useRef(String(doc.body.text??'')),field=useRef<HTMLTextAreaElement>(null),file=useRef<HTMLInputElement>(null)
  const allowed=useRef(new Set(doc.attachment_ids))
  const [preview,show]=useState(false),[busy,setBusy]=useState(false),[,refresh]=useState(0)
  const upload=useRef<Promise<void>|null>(null),failed=useRef<File|null>(null)
  function put(image:File){
    const start=field.current?.selectionStart??text.current.length
    setBusy(true)
    failed.current=null
    onChange()
    upload.current=api.upload(doc.id,image).then(({id})=>{
      allowed.current.add(id)
      text.current=text.current.slice(0,start)+'![이미지](attachment:'+id+')'+text.current.slice(start)
      onChange()
    }).catch(e=>{failed.current=image;onError(explain(e))}).finally(()=>setBusy(false))
  }
  useImperativeHandle(ref,()=>({
    async commit(){await upload.current;if(failed.current)throw Error('이미지 업로드를 다시 시도하거나 취소해 주세요.')},
    async snapshot(){return {body:{text:text.current},tables:[],removed_table_ids:[]}},
    saved(){}
  }))
  return <>
    <div className="folder-bar">
      <div className="seg">{['편집','미리보기'].map((l,i)=><button key={l} aria-pressed={preview===!!i} className={preview===!!i?'active':''} onClick={()=>show(!!i)}>{l}</button>)}</div>
      {failed.current&&<><button onClick={()=>put(failed.current!)}>다시 업로드</button><button onClick={()=>{failed.current=null;onChange()}}>삽입 취소</button></>}
      <Icon label="이미지 삽입" disabled={busy||preview} onClick={()=>file.current?.click()}><ImagePlus/></Icon>
      <input ref={file} hidden type="file" accept=".png,.jpg,.jpeg" onChange={e=>{const image=e.target.files?.[0];if(image)put(image);e.target.value=''}}/>
    </div>
    {preview?<Preview text={text.current} allowed={allowed.current} doc={doc.id}/>:<textarea data-testid="memo-input" aria-label="메모 본문" ref={field} className="memo-input" placeholder="마크다운으로 작성하세요…" readOnly={busy}
      value={text.current} onChange={e=>{text.current=e.target.value;refresh(x=>x+1);onChange()}}
      onPaste={e=>{const image=e.clipboardData.files[0];if(!busy&&image?.type.startsWith('image/')){e.preventDefault();put(image)}}}/>}
  </>
})
