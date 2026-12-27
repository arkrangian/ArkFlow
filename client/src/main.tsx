import {createRoot} from 'react-dom/client'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {Provider} from '@radix-ui/react-tooltip'
import {Toaster} from 'sonner'
import {flushSync} from 'react-dom'
import {start} from './bridge'
import Workbench from './Workbench'
import ErrorBoundary from './ErrorBoundary'
import './utilities.css'
import './workbench.css'
import './recovery.css'

const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false,refetchOnReconnect:false},mutations:{retry:false}}})
const root=createRoot(document.getElementById('root')!)
for(const name of ['dragover','drop'])window.addEventListener(name,event=>event.preventDefault())
start(()=>{
  document.body.dataset.state='ready'
  flushSync(()=>root.render(<ErrorBoundary><QueryClientProvider client={client}><Provider delayDuration={450}>
    <Workbench/><Toaster position="bottom-right" duration={2300}/>
  </Provider></QueryClientProvider></ErrorBoundary>))
},()=>{
  document.body.dataset.state='unavailable'
  root.render(<main className="af app"><div className="empty"><h2>작업공간을 열 수 없습니다.</h2>ArkFlow를 다시 실행해 주세요.</div></main>)
})
