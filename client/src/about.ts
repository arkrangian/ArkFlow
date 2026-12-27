export const repository='https://github.com/arkrangian/ArkFlow'

const notices={
  license:'LICENSE.txt',
  notice:'NOTICE.txt',
  web:'THIRD-PARTY-NOTICES.txt',
  server:'SERVER-NOTICES.txt',
  analysis:'ANALYSIS-NOTICES.txt',
  desktop:'DESKTOP-NOTICES.txt',
} as const
export type NoticeId=keyof typeof notices

export async function readNotice(id:NoticeId,signal:AbortSignal){
  if(!Object.hasOwn(notices,id))throw Error('알 수 없는 고지입니다.')
  const res=await fetch('./'+notices[id],{signal,mode:'same-origin',credentials:'omit',redirect:'error'})
  const text=res.ok?await res.text():''
  // 개발용 정적 서버가 없는 자산을 첫 화면 HTML로 응답할 수도 있다.
  if(!text.trim()||res.headers.get('content-type')?.includes('text/html')||/^\s*<(?:!doctype|html)\b/i.test(text)){
    throw Error('이 빌드에서 고지 파일을 찾을 수 없습니다. 개발 빌드에는 일부 고지가 포함되지 않을 수 있습니다.')
  }
  return text
}

export async function copyRepository(){
  try{
    await navigator.clipboard.writeText(repository)
    return true
  }catch{
    return false
  }
}
