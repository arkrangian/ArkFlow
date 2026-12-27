export function layout(width:number,open:boolean,wide:boolean,sidebar:boolean,manual:boolean|null,sizes:{left:number,right:number}){
  const overlay=open&&width<621
  const showRight=open&&!overlay
  const showLeft=(wide?manual??(width>=1280&&sidebar):sidebar)&&width>=(showRight?807:466)
  const available=Math.max(1,width-Number(showLeft)-Number(showRight))
  const l=showLeft?Math.min(340,Math.max(185,sizes.left),available-280-(showRight?340:0)):0
  const r=showRight?Math.min(.72*width,Math.max(340,wide?.58*width:sizes.right),available-l-280):0
  const panes=[l,available-l-r,r].filter(Boolean).map(px=>100*px/available)
  return {showLeft,showRight,overlay,available,panes,leftPx:l,rightPx:r}
}
