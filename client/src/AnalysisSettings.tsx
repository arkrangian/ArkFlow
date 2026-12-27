import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {CircleCheck,RefreshCw} from 'lucide-react'
import {toast} from 'sonner'
import {host,HostError} from './bridge'
import {checkedEnvironment,environmentActions,type Maintenance} from './analysisState'
import {causeFor} from './diagnostics'
import {DiagnosticCopy,Icon,explain} from './ui'

export const environmentKey=['analysis-environment']

export default function AnalysisSettings(){
  const client=useQueryClient()
  const status=useQuery({queryKey:environmentKey,retry:false,staleTime:0,gcTime:0,networkMode:'always',
    queryFn:async()=>checkedEnvironment(await host('analysis_status'))})
  const write=useMutation({mutationKey:environmentKey,retry:false,networkMode:'always',
    mutationFn:async(command:Maintenance)=>{
      const result=checkedEnvironment(await host(command))
      if(!result.installed||command==='analysis_cleanup'&&result.legacy)
        throw Error('작업이 완료되지 않았습니다. 상태를 다시 확인해 주세요.')
      return result
    },
    onSuccess:(next,command)=>{
      client.setQueryData(environmentKey,next)
      void client.invalidateQueries({queryKey:['storage']})
      toast.success(command==='analysis_cleanup'?'구버전을 정리했습니다.':'분석 환경을 준비했습니다.')
    }
  })
  const busy=status.isFetching||write.isPending
  const error=write.error??status.error
  const failure=error instanceof HostError?error:null
  const code=error?(failure&&(causeFor(failure.code)||['BUSY','NOT_READY'].includes(failure.code))?failure.code:'UNKNOWN'):undefined
  const {canRepair,canCleanup}=environmentActions(status.data,busy,code)
  const info=error?undefined:status.data
  const install=status.data?.installed===false&&code!=='ENV_CORRUPT'
  const cleaning=write.isPending&&write.variables==='analysis_cleanup'
  const message=write.isPending?(cleaning?'구버전 정리 중…':'설치 및 실행 확인 중…'):
    status.isFetching?'확인 중…':code==='BUSY'?'사용 중':error?'확인 필요':info?.installed?'사용 가능':'미설치'
  const refresh=()=>{write.reset();void status.refetch()}
  return <>
    <div className="flex items-center gap-2"><h2>분석 환경</h2>
      <Icon label="상태 새로고침" data-testid="analysis-refresh" style={{marginBottom:16}}
        disabled={busy} onClick={refresh}><RefreshCw/></Icon>
    </div>
    <p className="muted">Python 분석에 필요한 환경을 앱에 포함된 파일로 설치하고 실행을 확인합니다.</p>
    <section className="storage-card" style={{marginTop:16}} data-testid="analysis-status" aria-busy={busy}
      data-installed={info?.installed??'unknown'} data-legacy={info?.legacy??'unknown'}>
      <div className="flex items-center gap-2">
        <div className="flex-1">
          <strong>Python 분석 환경</strong>
          <div className="flex items-center gap-2 muted" role="status" style={{marginTop:6}}>
            {info?.installed&&!busy&&<CircleCheck size={15} color="var(--green)"/>}{message}
          </div>
        </div>
        <button className={'btn '+(info?.installed?'btn-outline':'btn-primary')} data-testid="analysis-repair"
          disabled={!canRepair} onClick={()=>write.mutate('analysis_repair')}>
          {install?'분석 환경 설치':'분석 환경 재설치'}
        </button>
      </div>
      {error&&<div className="notice" role="alert" style={{marginTop:12}} data-testid="analysis-error" data-code={code}>
        <span>{code==='BUSY'?'다른 작업이 끝나면 상태를 새로고침해 주세요.':explain(error)}</span>
        {failure?.diagnostic&&<DiagnosticCopy key={failure.diagnostic} text={failure.diagnostic}/>}
      </div>}
    </section>
    <section className="storage-card flex items-center gap-2">
      <div className="flex-1">
        <strong>이전 버전</strong>
        <p className="muted" style={{marginTop:6}}>{info?.legacy===false?'정리할 구버전이 없습니다.':
          info?.installed?'이전 분석 환경만 삭제합니다. 프로젝트와 결과 파일은 유지됩니다.':
          '현재 버전의 설치와 실행 확인이 끝난 뒤 정리할 수 있습니다.'}</p>
      </div>
      <button className="btn btn-outline" data-testid="analysis-cleanup" disabled={!canCleanup}
        onClick={()=>write.mutate('analysis_cleanup')}>구버전 정리</button>
    </section>
  </>
}
