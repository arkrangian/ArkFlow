import {useState,useRef,useImperativeHandle,forwardRef} from 'react'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {toast} from 'sonner'
import {api} from './api'
import {Retry,explain} from './ui'
import {skillsQuery} from './relay'
import {exportText,importSkill} from './assistantLogic'
import type {Skill} from './schema'

export type SkillHandle={save:()=>Promise<boolean>}
type Props={changed:(id:string)=>void,status:(dirty:boolean,busy:boolean)=>void}
type Draft={name:string,body:string,id?:string,sha256?:string,is_default?:boolean}

export default forwardRef<SkillHandle,Props>(function Skills({changed,status},ref){
  const client=useQueryClient()
  const list=useQuery(skillsQuery)
  const [selected,choose]=useState<string>()
  const [draft,set]=useState<Draft>()
  const [confirm,ask]=useState(false),[error,fail]=useState('')
  const file=useRef<HTMLInputElement>(null),writing=useRef(false)
  const id=selected??list.data?.items[0]?.id
  const skill=useQuery({queryKey:['skill',id],enabled:!!id,queryFn:({signal})=>api.get<Skill>('/skills/'+id,signal)})
  const model=draft??skill.data
  const change=(text:Draft)=>{set(text);status(true,false);fail('');ask(false)}
  const clear=()=>{set(undefined);status(false,false);fail('');ask(false)}
  const operation=useMutation({retry:false,mutationFn:async(action:'save'|'remove'|'default')=>{
    if(!model)throw Error('저장할 내용을 먼저 입력하세요.')
    const remove=action==='remove'
    const {name,body,id,sha256}=model
    if(!remove&&(!name.trim()||/[\r\n]/.test(name)||new TextEncoder().encode('# '+name+'\n'+body).length>65536))
      throw Error('한 줄의 제목과 UTF-8 64 KiB 이내의 내용을 입력하세요.')
    await client.cancelQueries({queryKey:['skills']})
    if(id)await client.cancelQueries({queryKey:['skill',id]})
    if(remove){
      if(!id||!sha256)throw Error('저장된 스킬을 선택하세요.')
      await api.write('/skills/'+id,'DELETE',{expected_sha256:sha256})
      changed(id)
      client.removeQueries({queryKey:['skill',id]})
      choose('')
    }else{
      const saved=await api.write<Skill>(id?'/skills/'+id:'/skills',id?'PUT':'POST',
        {name,body,...(id?{expected_sha256:sha256}:{}),...(action==='default'?{is_default:!model.is_default}:{})})
      if(action==='default'){
        await client.cancelQueries({queryKey:['skill']})
        await client.invalidateQueries({queryKey:['skill'],refetchType:'none'})
      }
      if(id&&saved.sha256!==sha256)changed(id)
      client.setQueryData(['skill',saved.id],saved)
      choose(saved.id)
    }
    await client.invalidateQueries({queryKey:['skills']})
  }})
  async function write(action:'save'|'remove'|'default'='save'){
    if(writing.current)return false
    writing.current=true
    status(!!draft,true)
    try{
      await operation.mutateAsync(action)
      clear()
      toast.success(action==='remove'?'스킬을 삭제했습니다.':action==='default'?'새 대화의 기본 스킬을 변경했습니다.':'스킬을 저장했습니다.')
      return true
    }catch(e){fail(explain(e));ask(false);status(!!draft,false);return false}
    finally{writing.current=false}
  }
  useImperativeHandle(ref,()=>({save:()=>write()}))
  const busy=operation.isPending
  async function read(selected:File){
    if(writing.current)return
    writing.current=true
    status(false,true)
    try{
      if(selected.size>65536)throw Error('64 KiB 이하 파일을 선택하세요.')
      const next=importSkill(selected.name,await selected.arrayBuffer())
      change(next)
    }catch(e){
      fail(e instanceof TypeError?'UTF-8 파일을 확인하세요.':explain(e))
      status(false,false)
    }finally{writing.current=false}
  }
  return <>
    <h2>스킬 관리</h2>
    <div className="skill-actions">
      <button className="btn btn-outline btn-sm" data-testid="skill-new" disabled={busy||!!draft} onClick={()=>{choose('');change({name:'',body:''})}}>+ 새 스킬</button>
      <input ref={file} hidden type="file" accept=".md" data-testid="skill-import" onChange={e=>{
        const f=e.target.files?.[0]
        if(f)void read(f)
        e.target.value=''
      }}/>
      <button className="btn btn-ghost btn-sm" disabled={busy||!!draft} onClick={()=>file.current?.click()}>.md 가져오기</button>
      <button disabled={!model?.id||busy||!!draft} className="btn btn-ghost btn-sm" data-testid="skill-export"
        onClick={()=>model&&exportText(model.name+'.md','# '+model.name+'\n'+model.body)}>.md 내보내기</button>
    </div>
    {list.error&&<Retry error={list.error} retry={list.refetch}/>}
    {skill.error&&<Retry error={skill.error} retry={skill.refetch}/>}
    <div className="field"><select className="input" aria-label="편집할 스킬" data-testid="skill-list" disabled={!!draft||busy} value={id??''} onChange={e=>{clear();choose(e.target.value)}}>
      <option value="" disabled>{draft?'새 스킬':'스킬 선택'}</option>
      {list.data?.items.map(s=><option key={s.id} value={s.id}>{s.name}{s.is_default?' · 기본':''}</option>)}
    </select></div>
    {model&&<>
      <div className="field"><label htmlFor="skill-title">표시명</label>
        <input className="input" id="skill-title" data-testid="skill-title" value={model.name} disabled={busy} onChange={e=>change({...model,name:e.target.value})}/>
      </div>
      <div className="field"><label htmlFor="skill-body">분석 규칙 · UTF-8 64 KiB 이내</label>
        <textarea id="skill-body" data-testid="skill-body" className="textarea" rows={8} value={model.body} disabled={busy}
          onChange={e=>change({...model,body:e.target.value})} placeholder="용어, 데이터 처리 규칙과 확인할 사항을 작성하세요."/>
      </div>
      <div className="skill-actions">
        <button className="btn btn-primary btn-sm" data-testid="skill-save" disabled={busy||!draft} onClick={()=>void write()}>저장</button>
        {draft&&<button className="btn btn-outline btn-sm" disabled={busy} onClick={()=>{clear();if(!model.id)choose(undefined)}}>변경 취소</button>}
        {model.id&&!draft&&<button className="btn btn-outline btn-sm" data-testid="skill-default" aria-pressed={!!model.is_default}
          disabled={busy} onClick={()=>void write('default')}>{model.is_default?'기본 스킬 해제':'기본 스킬로 설정'}</button>}
        {model.id&&!draft&&<button className="btn btn-ghost btn-sm" data-testid="skill-delete" disabled={busy} onClick={()=>ask(true)}>삭제…</button>}
      </div>
    </>}
    {confirm&&<div className="notice" role="alert">
      이 스킬을 삭제하고 사용 중인 대화의 첨부 권한을 해제할까요?
      <button className="btn btn-outline" onClick={()=>ask(false)}>취소</button>
      <button className="btn btn-outline" disabled={busy} data-testid="skill-delete-confirm" onClick={()=>void write('remove')}>삭제</button>
    </div>}
    {error&&<p className="notice" role="alert">{error}</p>}
  </>
})
