export type Environment={installed:boolean,legacy:boolean}
export type Maintenance='analysis_repair'|'analysis_cleanup'

export function checkedEnvironment(result:unknown):Environment{
  if(!result||typeof result!=='object'||!('installed' in result)||!('legacy' in result)||
    typeof result.installed!=='boolean'||typeof result.legacy!=='boolean')
    throw Error('분석 환경 상태를 확인할 수 없습니다. 새로고침해 주세요.')
  return {installed:result.installed,legacy:result.legacy}
}

// 이전 조회가 정상이었어도 새 검사나 작업이 실패하면 정리를 다시 허용하지 않는다.
export function environmentActions(info:Environment|undefined,busy:boolean,error?:string){
  return {
    canRepair:!busy&&error!=='BUSY'&&(!!info||error==='ENV_CORRUPT'||error==='NOT_READY'),
    canCleanup:!busy&&!error&&info?.installed===true&&info.legacy===true
  }
}
