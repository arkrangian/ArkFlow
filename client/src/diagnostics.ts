const causes:Record<string,string>={
  ENV_CORRUPT:'분석 환경의 파일이 손상되었거나 구성이 바뀌었습니다. 분석 환경을 다시 설치해 주세요.',
  PACK_MISMATCH:'분석팩이 이 버전과 일치하지 않습니다. 설치 파일을 확인해 주세요.',
  DISK_LOW:'디스크 여유 공간이 부족합니다. 저장소에서 남은 공간을 확인해 주세요.',
  PATH_BLOCKED:'파일이나 폴더를 사용할 수 없습니다. 경로와 접근 권한을 확인해 주세요.',
  STAGE_FAILED:'실행에 필요한 파일을 준비하지 못했습니다. 입력 파일과 저장 공간을 확인해 주세요.',
  ISOLATION_FAILED:'격리 환경에서 실행할 수 없습니다. 보안 정책과 실행 권한을 확인해 주세요.',
  INVALID_OUTPUT:'결과 파일을 검증하지 못했습니다. 출력 경로와 파일 형식을 확인해 주세요.',
  RECOVERY_REQUIRED:'이전 실행의 정리가 필요합니다. 앱을 다시 시작해 주세요.',
  PROCESS_ERROR:'실행 중 오류가 발생했습니다. 실행 로그에서 원인을 확인해 주세요.',
  LIMIT:'실행 한도에 도달했습니다. 입력 크기와 실행 시간을 확인해 주세요.',
}

const stages=new Set(['InspectPack','InspectTree','Install','Probe','Stage','Run','ValidateOutput','Publish'])
const details=new Set(['tree_invalid','pack_invalid','space_low','access_denied','stage_failed','isolation_failed',
  'output_invalid','recovery_needed','process_error','limit_reached','unexpected_entry',
  'output_probe_write_failed','output_probe_read_failed','output_probe_cleanup_failed'])

export function causeFor(code:string){
  return Object.hasOwn(causes,code)?causes[code]:undefined
}

// 예외 원문이나 추가 필드는 복사하지 않는다. 호스트와 일치하는 고정 항목만 허용한다.
export function checkedDiagnostic(version:string,code:string,stage:unknown,text:unknown){
  if(!causeFor(code)||typeof stage!=='string'||!stages.has(stage)||typeof text!=='string')return
  const prefix='app='+version+' | stage='+stage+' | code='+code+' | env='
  if(!text.startsWith(prefix))return
  const parts=text.slice(prefix.length).split(' | detail=')
  if(parts.length!==2||!/^[a-f0-9]{12}$/.test(parts[0])||!details.has(parts[1]))return
  if(parts[1].startsWith('output_probe_')&&(stage!=='Probe'||code!=='PATH_BLOCKED'))return
  return text
}
