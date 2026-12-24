// WebSocket preserves order. Each connection starts with a complete table.
// Only numbered entries may reuse an object from the previous view of a zone.
const updateZones=['field','command','grave','exile','deck','hand','secret','shown','top','stack']
// All references, including runs and edits, refer to the unmodified old
// array. Limit expansion before constructing the new zone.
function applySplice(old,patch){
  const [start,remove]=patch
  if(!Array.isArray(old)||!Number.isInteger(start)||start<0||!Number.isInteger(remove)||remove<0||
    start+remove>old.length||patch.length>302)return null
  const result=old.slice(0,start)
  for(let i=2;i<patch.length;i++){
    const item=patch[i]
    if(Array.isArray(item)){
      const [index,change]=item
      if(item.length!==2||!Number.isInteger(index)||!old[index])return null
      if(Number.isInteger(change)){
        if(change<1||index+change>old.length||change+result.length>300)return null
        for(let j=index;j<index+change;j++)result.push(old[j])
      }else{
        if(!change||typeof change!=='object'||Array.isArray(change))return null
        const card={...old[index]}
        for(const key of Object.keys(change)){
          if(!expandUpdate.editable.has(key))return null
          if(change[key]===null)delete card[key]
          else card[key]=change[key]
        }
        result.push(card)
      }
    }else if(Number.isInteger(item)){
      if(!old[item])return null
      result.push(old[item])
    }else if(item&&typeof item==='object')result.push(item)
    else return null
  }
  if(result.length+old.length-start-remove>300)return null
  for(let i=start+remove;i<old.length;i++)result.push(old[i])
  return result
}
function compactUpdate(previous,packet){
  const changes=packet.u
  if(!previous||!changes||typeof changes!=='object'||Array.isArray(changes)||
    packet.events!==undefined&&(!Array.isArray(packet.events)||packet.events.length>50)||
    packet.access!==undefined&&!Array.isArray(packet.access))return null
  const players=previous.players.slice()
  if(packet.waiting||previous.waiting){
    if(!previous.waiting||packet.waiting!==true||Object.keys(changes).length!==1)return null
    const key=Object.keys(changes)[0],ready=changes[key]?.ready
    if(!/^[0-5]$/.test(key)||!players[key]||typeof ready!=='boolean')return null
    players[key]={...players[key],ready}
    return {...previous,players}
  }
  for(const key of Object.keys(changes)){
    const patch=changes[key],old=players[key]
    if(!/^[0-5]$/.test(key)||!old||!patch||typeof patch!=='object'||Array.isArray(patch))return null
    const next={...old,...patch}
    for(const z of updateZones)if(Array.isArray(patch[z])){
      next[z]=applySplice(old[z],patch[z])
      if(!next[z])return null
    }
    players[key]=next
  }
  // Connection capabilities are advertised once, on a full snapshot.
  const {media,signals,studio,tools,...prior}=previous
  const next={...prior,players,update:true,cue:packet.cue}
  for(const k of ['turn','active','next','extraTurn','undo','redo','observers'])if(Object.hasOwn(packet,k))next[k]=packet[k]
  if(packet.access)next.access=packet.access.length?packet.access:undefined
  if(packet.events?.length)next.events=[...previous.events,...packet.events].slice(-50)
  return next
}
function expandUpdate(previous,packet){
  if(packet.u!==undefined)return compactUpdate(previous,packet)
  if(!previous||packet.me!==previous.me||!Array.isArray(packet.players)||
    packet.players.length!==previous.players.length||!Array.isArray(packet.events))return null
  const players=packet.players.map((patch,i)=>{
    if(!patch||typeof patch!=='object'||Array.isArray(patch))return null
    const old=previous.players[i]
    if(!Object.keys(patch).length)return old
    const next={...old,...patch}
    for(const z of updateZones){
      if(!Array.isArray(patch[z]))continue
      if(!Array.isArray(old[z])||patch[z].length>300)return null
      next[z]=patch[z].map(item=>Number.isInteger(item)?old[z][item]:item)
    }
    return next
  })
  const events=packet.events.length?[...previous.events,...packet.events].slice(-50):previous.events
  return {...packet,players,events,observers:packet.observers??previous.observers}
}
expandUpdate.editable=new Set(['x','y','tap','rotated','count','marks','loyalty','shown','handBack'])
// Tapping, moving to the front, rotating and changing counters need no
// image permission rebuild or DOM scan. Face and ownership changes do.
expandUpdate.sameFaces=(before,after)=>{
  if(before===after)return true
  if(!before||before.length!==after.length)return false
  let byId
  for(let i=0;i<after.length;i++){
    const card=after[i]
    let old=before[i]
    if(card===old)continue
    if(card.id!==old.id){
      byId??=new Map(before.map(c=>[c.id,c]))
      old=byId.get(card.id)
    }
    if(!old||card.flip!==old.flip||card.photo!==old.photo||card.back!==old.back||
      card.concealed!==old.concealed||card.owner!==old.owner)return false
  }
  return true
}
if(typeof module!=='undefined')module.exports=expandUpdate
