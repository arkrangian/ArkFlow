const phases:Record<string,string>={
  env_check:'분석 환경 확인 중…',env_install:'최초 분석 환경 설치 중…',
  staging:'입력 파일 준비 중…',awaiting_approval:'승인 창 확인 대기 중…'
}
export function phaseLabel(phase?:string){
  return phase&&Object.hasOwn(phases,phase)?phases[phase]:'실행 준비 중…'
}
export function isFollowing({scrollHeight,clientHeight,scrollTop}:Pick<HTMLElement,'scrollHeight'|'clientHeight'|'scrollTop'>){
  return scrollHeight-clientHeight-scrollTop<=48
}
export function progressText(current?:number,total?:number){
  if(current==null||total==null||!Number.isFinite(total)||!Number.isFinite(current)||total<=0||current<0||current>total)return ''
  return current.toLocaleString('ko')+' / '+total.toLocaleString('ko')+' ('+Math.floor(current/total*100)+'%)'
}
export function completedTitle(source:{title:string,prompt:{utf16_units:number},summary?:string,copied?:boolean,expired?:boolean}){
  const title=source.title.replace(/ 복사$/,'')
  if(source.expired)return title+' · 만료됨'
  if(source.summary)return source.summary
  return title+(source.copied?' 전달됨':' · 이전 단계')+' · '+source.prompt.utf16_units.toLocaleString('ko')+'자'
}
