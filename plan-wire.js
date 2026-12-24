// Only the explicitly shared layer crosses the wire. Coordinates are fractions
// of the full board (0..4096), independent of the sender's camera.
const planWire=(()=>{
  const maxItems=80,maxPoints=1600,perLine=256
  const coord=n=>Number.isInteger(n)&&n>=0&&n<=4096
  const anchor=(value,ids)=>typeof value==='string'?ids.has(value):
    Array.isArray(value)&&value.length===2&&value.every(coord)
  function visible(item,ids){
    if(item.tool==='line')return true
    if(item.tool==='arrow')return anchor(item.to,ids)&&(item.from===null||anchor(item.from,ids))
    return ids.has(item.card)
  }
  function clean(items,field){
    if(!Array.isArray(items)||items.length>maxItems)return null
    const ids=new Set(field.map(c=>c.id)),result=[]
    let remaining=maxPoints
    for(const item of items){
      if(!item||item.hand||!Number.isInteger(item.color)||item.color<0||item.color>4)return null
      const {tool,color,card,from,to,points}=item
      if(tool==='line'){
        if(!Array.isArray(points)||points.length<4||points.length%2||points.length>2*perLine||
          points.length>2*remaining||!points.every(coord))return null
        remaining-=points.length/2
        result.push({tool,color,points})
      }else if(tool==='arrow'&&visible(item,ids))result.push({tool,color,from,to})
      else if((tool==='light'||tool==='dim')&&ids.has(card))result.push({tool,color,card})
      else return null
    }
    return result
  }
  return {maxItems,maxPoints,perLine,clean,anchor,visible}
})()
if(typeof module!=='undefined')module.exports=planWire
