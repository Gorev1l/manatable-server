// The source of a card, never its requested destination, determines who can
// move it. Both endpoints derive the source from their own current snapshot.
const controlWire=(()=>{
  const zones=['field','hand','deck','grave','exile','secret','command']
  const personal=['access','name','look','boardInit','watch','photo','signal','sketch','surrender','vote','resolve','clearStack']
  function scope(p,m){
    if(personal.includes(m.op))return null
    if(['move','stack','transfer','flip','rotate','tap','counter','loyalty','preview','write','group'].includes(m.op)){
      const id=m.op==='group'?m.ids?.[0]:m.id
      return zones.find(z=>Array.isArray(p[z])&&p[z].some(c=>c.id===id))||'missing'
    }
    if(m.op==='bulk')return zones.includes(m.source)?m.source:'missing'
    if(['draw','mill','openTop','shuffle','browse','topDown'].includes(m.op))return 'deck'
    if(['showHand','discardRandom'].includes(m.op))return 'hand'
    if(['untap','token'].includes(m.op))return 'field'
    if(m.op==='casts')return 'command'
    return 'all'
  }
  const grant=(access,seat,zone)=>access?.find(g=>g.active&&g.owner===seat&&(g.zone==='all'||g.zone===zone))
  const partial=(access,seat)=>access?.some(g=>g.active&&g.owner===seat&&g.zone!=='all')
  // Undo snapshots and mulligans span zones. A partial grant must not let
  // either party replace the other party's zones with an older snapshot.
  const whole=op=>['undo','redo','mulligan'].includes(op)
  return {zones,scope,grant,partial,whole}
})()
if(typeof module!=='undefined')module.exports=controlWire
