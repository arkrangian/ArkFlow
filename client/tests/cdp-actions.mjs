// 두 프레임 연속 위치와 실제 클릭 대상이 일치할 때만 입력한다.
export async function trustedActions({send,evaluate,wait}){
  await evaluate(`window.qaShown=id=>[...document.querySelectorAll('[data-testid="'+id+'"]')].find(node=>node.getClientRects().length);true`)
  const element=id=>'qaShown('+JSON.stringify(id)+')'
  const ready=id=>wait('!!'+element(id)+'&&!'+element(id)+'.disabled')
  async function click(id){
    await ready(id)
    const end=Date.now()+10000
    while(Date.now()<end){
      const point=await evaluate(`(async()=>{
        const el=${element(id)}
        if(!el||el.disabled)return
        const rect=el.getBoundingClientRect()
        for(let i=0;i<2;i++){
          await new Promise(requestAnimationFrame)
          const next=el.getBoundingClientRect()
          if(!el.isConnected||['width','height','x','y'].some(k=>rect[k]!==next[k]))return
        }
        const x=rect.x+rect.width/2,y=rect.y+rect.height/2
        if(el.contains(document.elementFromPoint(x,y)))return {x,y}
      })()`)
      if(!point)continue
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point})
      for(const type of ['mousePressed','mouseReleased'])
        await send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1})
      return
    }
    throw Error('화면 클릭 위치 확인 실패 '+id)
  }
  async function text(id,value){
    await click(id)
    await evaluate(element(id)+'.select()')
    await send('Input.insertText',{text:value})
    await wait(element(id)+'?.value==='+JSON.stringify(value))
  }
  async function name(value){
    await text('name-input',value)
    await click('name-confirm')
    await wait("!qaShown('name-input')")
  }
  return {ready,click,text,name}
}
