import {randomBytes,randomInt} from 'node:crypto'
import {WebSocketServer} from 'ws'
import expandUpdate from './updates.js'
import pictureWire from './picture-wire.js'
import planWire from './plan-wire.js'
import controlWire from './control-wire.js'
import companionRules from './companion.js'
import {announcement,publicPath,gamePort} from './discovery.mjs'

const {zones}=controlWire
const counters = ['life','poison','energy','experience','radiation','tickets']
const uid = ()=>randomBytes(16).toString('hex')
// Only people who started the round have indexed boards. People who arrive
// later receive public views, even if a seated player is temporarily offline.
const participants=room=>room.observers.length?[...room.players,...room.observers]:room.players
function shuffle(cards){
  for(let i=cards.length-1;i>0;i--){
    const j=randomInt(i+1)
    ;[cards[i],cards[j]]=[cards[j],cards[i]]
  }
}
const visibleZones=['command','field','exile','grave']
const metadata=['set','num','setName','year','artist','type','cost','power','hp','keywords','color','rarity','note','oracle','loyalty','manual']
function cardMeta(row){
  const meta={}
  for(const k of metadata)if(typeof row[k]==='string'&&row[k])meta[k]=row[k].slice(0,k==='oracle'?3000:k==='note'?700:240)
  return meta
}
function validList(rows){
  if(!Array.isArray(rows)||!rows.length||rows.length>151)return false
  let total=0,leaders=0
  for(const row of rows){
    if(typeof row?.name!=='string'||!row.name.trim()||row.name.length>150||
      !Number.isInteger(row.qty)||row.qty<1)return false
    if(row.companion){
      if(row.companion!==true||row.qty!==1||row.commander)return false
    }else total+=row.qty
    if(row.commander)leaders++
  }
  if(total>150||leaders<1||leaders>2||total<=leaders)return false
  if(!rows.some(r=>r.companion))return true
  // Only strings are valid metadata. Never trust a client's validation result.
  const clean=rows.map(r=>Object.fromEntries(Object.entries(r).filter(([k,v])=>
    typeof v==='string'||['commander','companion','qty'].includes(k))))
  return !companionRules.check(clean).errors.length
}
function deal(rows,seat){
  const command=[],deck=[]
  let companion=null
  for(const row of rows){
    const meta=cardMeta(row)
    const photo=typeof row.photo==='string'&&/^[a-f0-9]{32}$/.test(row.photo)?`${seat}:${row.photo}`:undefined
    const back=typeof row.backPhoto==='string'&&/^[a-f0-9]{32}$/.test(row.backPhoto)?`${seat}:${row.backPhoto}`:undefined
    for(let i=0;i<row.qty;i++){
      const card={id:uid(),name:row.name,art:0,meta,photo}
      if(back)card.back=back
      if(row.companion)companion=card
      else if(i===0&&row.commander)command.push(card)
      else deck.push(card)
    }
  }
  shuffle(deck)
  return {...emptyBoard(command),command,deck,hand:deck.splice(0,7),...(companion?{companion}:{})}
}
function emptyBoard(command){
  const commanders=command.map((c,i)=>{
    c.commanderIndex=i
    return {name:c.name||'Командир',casts:0}
  })
  return {field:[],grave:[],exile:[],secret:[],stack:[],mana:[0,0,0,0,0,0],
    life:40,poison:0,energy:0,experience:0,radiation:0,tickets:0,casts:0,commanders,damage:[]}
}
function demo(){
  const cards=Array.from({length:100},(_,i)=>({id:uid(),art:i===0?8:i<=7?[0,1,5,4,2,3,10][i-1]:randomInt(12)}))
  const command=[cards.shift()]
  const hand=cards.splice(0,7)
  shuffle(cards)
  return {...emptyBoard(command),command,hand,deck:cards}
}
function practiceField(state){
  state.field=state.deck.splice(0,3).map((card,i)=>({...card,art:[1,7,5][i],x:.385+i*.115,y:.485}))
}
function castCommander(s,c,amount=1){
  const commander=s.commanders[c.commanderIndex??0]
  if(!commander)return
  commander.casts=Math.max(0,commander.casts+amount)
  s.casts=s.commanders[0].casts
}
function log(room,p,text,kind='deck'){
  room.events.push({id:uid(),kind,name:p.name,text})
  if(room.events.length>50)room.events.shift()
}
const visiblePhoto=c=>c.flip?(c.concealed?undefined:c.back):c.photo
function visiblePhotos(room){
  const photos=new Set()
  function add(c){
    if(c.flip&&!c.bothFaces){if(!c.concealed&&c.back)photos.add(c.back);return}
    if(c.photo)photos.add(c.photo)
    if(c.back)photos.add(c.back)
  }
  for(const [seat,{state:s,look}] of room.players.entries()){
    if(look?.mat)photos.add(`${seat}m${look.mat}`)
    if(look?.sleeve)photos.add(`${seat}s${look.sleeve}`)
    if(s.companion)add(s.companion)
    for(const c of s.hand)if(c.shown)add(c)
    const top=s.deck.at(-1)
    if(s.openTop&&top)add(top)
    for(const {card,ability} of s.stack){
      add(card)
      // A spell cast on its reverse is a revealed double-faced card. An
      // ability copied from a hidden permanent must keep its front private.
      if(!ability&&card.flip&&card.back&&card.photo)photos.add(card.photo)
    }
    for(const z of visibleZones)s[z].forEach(add)
  }
  // Private artwork is never added to the public set, including while cached.
  for(const p of room.players)p.privatePhotos=new Set()
  for(const {owner,guest,zone,active} of room.access)if(active){
    const keys=room.players[guest].privatePhotos
    for(const z of ['hand','deck','secret','field'])if(zone==='all'||z===zone)
      for(const c of room.players[owner].state[z]){
        if(c.photo)keys.add(c.photo)
        if(c.back)keys.add(c.back)
      }
  }
  return photos
}
const permitted=(room,p,key)=>room.visible.has(key)||p.privatePhotos.has(key)
const inUse=(room,key)=>room.visible.has(key)||room.players.some(p=>p.privatePhotos.has(key))
// Only serve authorized artwork. Clients ask for the pictures on the board
// they are viewing. One upload from the owner can serve all five observers.
function requestPictures(room,viewer,keys){
  const missing=new Map()
  for(const key of keys){
    if(!pictureWire.valid(key)||!permitted(room,viewer,key)||viewer.received.has(key))continue
    const owner=room.players[Number(key[0])]
    if(!owner||owner===viewer)continue
    if(viewer.link){
      if(key[1]==='m'&&viewer.watch!==owner.playerId)continue
      viewer.wants.add(key)
    }else if(key[1]!==':')continue
    if(owner.images.has(key))deliver(room,viewer,key)
    else if(owner.ws&&owner.link&&!owner.asked.has(key)){
      owner.asked.add(key)
      if(!missing.has(owner))missing.set(owner,[])
      missing.get(owner).push(key)
    }
  }
  for(const [owner,need] of missing)owner.ws.send(JSON.stringify({need}))
}
function cancelUnused(room){
  for(const owner of room.players){
    if(!owner.ws||!owner.asked.size)continue
    const cancelPictures=[]
    for(const key of owner.asked){
      if(participants(room).some(q=>q!==owner&&q.ws&&permitted(room,q,key)&&
        (q.link?q.wants.has(key):key[1]===':')))continue
      owner.asked.delete(key)
      cancelPictures.push(key)
    }
    if(cancelPictures.length)owner.ws.send(JSON.stringify({cancelPictures}))
  }
}
function watch(room,p,{playerId,need,replace}){
  if(!p.link||!Array.isArray(need)||need.length>600||!room.players.some(q=>q.playerId===playerId))return
  const switched=p.watch!==playerId
  if(switched)clearSketch(room,p)
  if(p.watch!==playerId||replace){
    p.watch=playerId
    const keep=new Set(need)
    for(const key of p.wants)if(!keep.has(key))p.wants.delete(key)
    p.link.keep(key=>keep.has(key))
    cancelUnused(room)
  }
  if(switched)showSketches(room,p)
  requestPictures(room,p,need)
}
function deliver(room,p,photo){
  if(!p.ws||p.received.has(photo)||!permitted(room,p,photo))return
  if(p.link){
    if(p.wants.has(photo))p.link.add(photo,room.players[Number(photo[0])].images.get(photo))
    return
  }
  if(photo[1]!==':')return
  p.pictures.add(photo)
  if(!p.sending)sendPicture(room,p)
}
function sendPicture(room,p){
  const ws=p.ws
  if(!ws||ws.readyState!==1)return
  for(const photo of p.pictures){
    p.pictures.delete(photo)
    const bytes=room.players[Number(photo[0])]?.images.get(photo)
    if(!bytes||!permitted(room,p,photo))continue
    const packet=JSON.stringify({photo,data:'data:image/jpeg;base64,'+Buffer.from(bytes).toString('base64')})
    p.sending=true
    p.received.add(photo)
    ws.send(packet,error=>{
      if(ws!==p.ws)return
      p.sending=false
      if(!error&&p.pictures.size)sendPicture(room,p)
    })
    return
  }
}
function receivePhoto(room,owner,{photo,data}){
  if(owner.link||typeof data!=='string'||data.length>360000||!/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/=]+$/.test(data)||
    typeof photo!=='string'||!photo.startsWith(room.players.indexOf(owner)+':')||
    !room.visible.has(photo)||owner.images.has(photo))return
  cachePicture(room,owner,photo,Buffer.from(data.slice(23),'base64'))
}
function cachePicture(room,owner,photo,bytes){
  owner.asked.delete(photo)
  owner.images.set(photo,bytes)
  for(const guest of participants(room))if(guest!==owner)deliver(room,guest,photo)
}
// Redact before calculating changes. A hidden face always replaces the entire
// public card; it must never inherit fields from the owner's previous view.
const concealedCards=new WeakMap()
function publicCard(c){
  if(!c.flip||c.bothFaces)return c
  if(!concealedCards.has(c))concealedCards.set(c,{
    id:c.id,art:0,flip:true,back:visiblePhoto(c),x:c.x,y:c.y,tap:c.tap,rotated:c.rotated,
    count:c.count,marks:c.marks,owner:c.owner
  })
  return concealedCards.get(c)
}
function views(room,p,i,old){
  const s=p.state,prior=old?.self,extra=room.extras.filter(seat=>seat===i).length
  // Board state is copy-on-write. Presence, turn planning and appearance
  // can change independently of the cards and must also invalidate the view.
  if(old?.source===s&&prior.name===p.name&&prior.online===!!p.ws&&prior.playerId===p.playerId&&
    prior.board===p.board&&prior.look===p.look&&prior.control===p.control&&prior.spectator===p.spectator&&
    prior.voted===p.voted&&prior.skip===p.skip&&prior.extra===extra&&prior.turns===p.turns)return old
  const self={...s,openTop:!!s.openTop,name:p.name,online:!!p.ws,playerId:p.playerId,board:p.board,look:p.look,control:p.control,
    spectator:p.spectator,voted:p.voted,skip:p.skip,extra,turns:p.turns,
    damage:s.damage===old?.source.damage?prior.damage:room.players.map((_,j)=>s.damage[j]??0)}
  const other={...self,deck:s.deck.length,hand:s.hand.length,secret:s.secret.length,
    shown:prior?.hand===s.hand?old.other.shown:s.hand.filter(c=>c.shown),
    top:prior&&prior.openTop===self.openTop&&(!s.openTop||prior.deck===s.deck)?old.other.top:s.openTop?s.deck.slice(-1):[],
    field:prior?.field===s.field?old.other.field:s.field.map(publicCard)}
  return {self,other,source:s}
}
const cardLists=new Set([...zones,'shown','top','stack'])
// Operate only on a single, already redacted zone. Never merge across a
// face change or an edit to the printed card. Null clears an optional
// gameplay flag on undo, so removing counters doesn't resend a whole face.
function cardChange(before,card,index){
  if(before===card)return index
  if(before.flip!==card.flip||before.meta!==card.meta)return card
  const edit={}
  for(const key in before)if(before[key]!==undefined&&card[key]===undefined){
    if(!expandUpdate.editable.has(key))return card
    edit[key]=null
  }
  for(const key in card)if(card[key]!==undefined&&before[key]!==card[key]){
    if(!expandUpdate.editable.has(key))return card
    edit[key]=card[key]
  }
  return [index,edit]
}
// [start, remove, ...insert] with references into the previous zone. Runs
// such as the cards sliding left after a drag cost two numbers, even at 150.
function spliceZone(before,after){
  let start=0,end=after.length,from=before.length
  while(start<end&&after[start]===before[start])start++
  while(end>start&&from>start&&after[end-1]===before[from-1]){end--;from--}
  const result=[start,from-start]
  let indexes
  for(let i=start;i<end;i++){
    const item=after[i]
    let index=i
    if(before[i]?.id!==item.id){
      indexes??=new Map(before.map((c,j)=>[c.id,j]))
      index=indexes.get(item.id)
    }
    if(index===undefined){result.push(item);continue}
    if(item===before[index]){
      let n=1
      while(i+n<end&&after[i+n]===before[index+n])n++
      result.push(n>1?[index,n]:index)
      i+=n-1
    }else result.push(cardChange(before[index],item,index))
  }
  return result
}
function changes(old,next,compact){
  const patch={}
  if(old===next)return patch
  for(const key of Object.keys(next)){
    const value=next[key],before=old[key]
    if(value===before)continue
    if(Array.isArray(value)){
      if(value.length===before.length&&value.every((item,i)=>item===before[i]))continue
      // Numbers reuse unchanged cards only from this seat, perspective and zone.
      if(cardLists.has(key)){
        if(compact){
          patch[key]=spliceZone(before,value)
          continue
        }
        const indexes=new Map(before.map((card,i)=>[card,i]))
        patch[key]=value.map(card=>indexes.get(card)??card)
        continue
      }
    }
    patch[key]=value
  }
  return patch
}
function seatChanges(old,next,compact){
  return {self:changes(old.self,next.self,compact),other:changes(old.other,next.other,compact)}
}
function sync(room,joining,cue){
  if(room.waiting)return syncWaiting(room)
  const people=participants(room)
  const last=room.views
  const current=room.players.map((p,i)=>views(room,p,i,last?.[i]))
  const picturesChanged=!last||current.some(({self:s},i)=>{
    const old=last[i]?.self
    return !old||room.players[i].resetView||old.look!==s.look||old.companion!==s.companion||old.openTop!==s.openTop||old.hand!==s.hand||old.deck!==s.deck||old.secret!==s.secret||old.stack!==s.stack||
      old.command!==s.command||old.exile!==s.exile||old.grave!==s.grave||!expandUpdate.sameFaces(old.field,s.field)
  })
  if(picturesChanged){
    room.visible=visiblePhotos(room)
    for(const owner of people){
      for(const photo of owner.images.keys())if(!inUse(room,photo))owner.images.delete(photo)
      for(const set of [owner.wants,owner.received]){
        for(const key of set)if(!permitted(room,owner,key))set.delete(key)
      }
      owner.link?.keep(key=>permitted(room,owner,key))
    }
    cancelUnused(room)
  }
  // Every new connection gets a full snapshot. WebSocket orders subsequent
  // updates; older clients can keep requesting full snapshots throughout.
  const canUpdate=last&&last.length===current.length&&current.every((v,i)=>v.self.playerId===last[i].self.playerId)
  const patches=[]
  const added=room.events.slice(room.events.indexOf(room.lastEvent)+1)
  const next=turnOrder(room).seat
  const turn={turn:room.turn,active:room.active,next,extraTurn:room.extraTurn}
  const turnDelta=changes(room.lastTurn||{},turn)
  const observers=room.observers.map(({playerId,name,voted})=>({playerId,name,voted,online:true,spectator:true}))
  const observerList=JSON.stringify(observers)
  for(const p of people){
    const me=room.players.indexOf(p)
    const update=!!canUpdate&&p.updates&&p!==joining&&!p.resetView
    p.resetView=false
    if(p.ws?.readyState!==1)continue
    const variant=Number(p.compact)
    if(update)patches[variant]??=current.map((v,i)=>seatChanges(last[i],v,p.compact))
    const access=room.access.filter(g=>g.owner===me||g.guest===me).map(g=>{
      if(g.guest!==me||!g.active||g.zone!=='all')return g
      const owner=room.players[g.owner]
      return {...g,undo:!!owner.undo.length,redo:!!owner.redo.length}
    })
    const players=(update?patches[variant]:current).map((v,i)=>{
      if(i===me)return v.self
      if(!access.length)return v.other
      const grants=access.filter(g=>g.active&&g.owner===i)
      if(!grants.length)return v.other
      if(grants.some(g=>g.zone==='all'))return v.self
      const player={...v.other}
      for(const {zone} of grants)if(zone in v.self)player[zone]=v.self[zone]
      return player
    })
    const undo=!!p.undo.length,redo=!!p.redo.length
    const effect=p.studio&&cue?.board===p.watch?cue:undefined
    if(p.compact){
      const grants=access.length?JSON.stringify(access):''
      const prior=p.lastStatus
      p.lastStatus={undo,redo,grants}
      if(update){
        const u={}
        for(let i=0;i<players.length;i++)if(Object.keys(players[i]).length)u[i]=players[i]
        const packet={u,...turnDelta}
        if(p.ack)packet.ack=p.ack
        if(undo!==prior.undo)packet.undo=undo
        if(redo!==prior.redo)packet.redo=redo
        if(grants!==prior.grants)packet.access=access
        if(added.length)packet.events=added
        if(room.observerList!==observerList)packet.observers=observers
        if(effect)packet.cue=effect
        p.ws.send(JSON.stringify(packet))
        continue
      }
    }
    p.ws.send(JSON.stringify({me,players,round:room.round,...turn,ack:p.ack||undefined,
      fast:!update&&p.fast?1:undefined,
      viewer:me<0?p.playerId:undefined,observers:!update||room.observerList!==observerList?observers:undefined,
      access:access.length?access:undefined,
      undo,redo,update:update||undefined,events:update?added:room.events,
      media:!update&&p.link?1:undefined,signals:!update&&p.signals?1:undefined,
      studio:!update&&p.studio?1:undefined,tools:!update?1:undefined,cue:effect}))
  }
  room.lastTurn=turn
  room.observerList=observerList
  room.lastEvent=room.events.at(-1)
  room.views=current
  for(const p of room.players)if(p.sketch){
    const owner=room.players.find(q=>q.playerId===p.watch)
    if(!owner){clearSketch(room,p);continue}
    if(owner.state.field===last?.[room.players.indexOf(owner)]?.self.field)continue
    const ids=new Set(owner.state.field.map(c=>c.id))
    const next=p.sketch.filter(item=>planWire.visible(item,ids))
    if(next.length!==p.sketch.length)publishSketch(room,p,next)
  }
  if(joining)showSketches(room,joining)
  if(joining||picturesChanged)for(const p of people)if(p.ws){
    if(!p.link)requestPictures(room,p,room.visible)
    else if(joining&&p.wants.size)requestPictures(room,p,p.wants)
  }
}

// Preview and commit use the same order. Extra turns do not advance the normal rotation.
function turnOrder(room){
  const extras=room.extras.slice(),skipped=new Set()
  let cursor=room.cursor
  // At most one skipped turn per seat, then a second pass always finds a live player.
  for(let tries=extras.length+room.players.length*2;tries>0;tries--){
    const extra=extras.length>0
    const seat=extra?extras.pop():(cursor+1)%room.players.length
    if(!extra)cursor=seat
    const candidate=room.players[seat]
    if(!candidate.ws||candidate.spectator)continue
    if(candidate.skip&&!skipped.has(candidate)){
      skipped.add(candidate)
      continue
    }
    return {seat,cursor,extras,skipped,extra}
  }
  return {seat:room.active,cursor,extras,skipped,extra:false}
}
function advanceTurn(room){
  clearStack(room)
  if(!room.players.some(q=>q.ws&&!q.spectator))return true
  const order=turnOrder(room)
  for(const q of order.skipped){
    q.skip=false
    log(room,q,'Пропуск хода','turn')
  }
  room.active=order.seat
  room.cursor=order.cursor
  room.extras=order.extras
  room.extraTurn=order.extra
  // The wire sequence rejects duplicate actions. Personal counts live outside
  // undoable board snapshots and advance only for the seat actually playing.
  room.turn++
  const next=room.players[room.active],s=next.state={...next.state}
  next.turns++
  // Never restore a pre-draw snapshot into a new turn.
  next.undo=[]
  next.redo=[]
  s.field=untapped(s.field)
  const draw=s.deck.at(-1)
  if(draw){
    s.deck=s.deck.slice(0,-1)
    s.hand=[...s.hand,draw]
  }
  log(room,next,`${order.extra?'Дополнительный ход':'Ход'} ${next.turns} · карты развёрнуты · ${draw?'взята 1 карта':'библиотека пуста'}`,'turn')
  return true
}

// Only the zone is public. In particular, never disclose where an identified
// card was in a library. Unwind in reverse order to restore multi-card casts.
const stackPositions=new WeakMap()
function returnEntry(s,entry){
  if(entry.ability)return
  const {source,card}=entry
  const cards=s[source].slice()
  const origin=stackPositions.get(entry)
  cards.splice(origin.index,0,origin.card)
  s[source]=cards
  if(source==='command'){
    s.commanders=s.commanders.map(item=>({...item}))
    castCommander(s,card,-1)
  }
}
function clearStack(room){
  let count=0
  for(const p of room.players){
    const stack=p.state.stack
    if(stack.length){
      count+=stack.length
      p.state={...p.state,stack:[]}
      for(let i=stack.length-1;i>=0;i--)returnEntry(p.state,stack[i])
      commitShared(p)
    }else{
      // Stop undo/redo at the last stack change. A resolved spell must not
      // reappear on the next turn, even for an otherwise uninvolved player.
      for(const list of [p.undo,p.redo])list.splice(0,1+list.findLastIndex(item=>item.state.stack.length))
    }
  }
  return count
}
function surrender(room,p){
  const seat=room.players.indexOf(p)
  dropAccess(room,p)
  p.spectator=true
  p.skip=false
  room.extras=room.extras.filter(i=>i!==seat)
  clearSketch(room,p)
  // A read-only seat must not trap another player's permanent.
  detachCards(room,p)
  commitShared(p)
  log(room,p,'Сдача · теперь наблюдает за партией','turn')
  if(seat===room.active)return advanceTurn(room)
  p.state={...p.state}
  for(let i=p.state.stack.length-1;i>=0;i--)returnEntry(p.state,p.state.stack[i])
  p.state.stack=[]
  return true
}
// No board, cards, deck titles or connection keys appear in a lobby packet.
function syncWaiting(room,readySeat){
  const status=p=>({playerId:p.playerId,name:p.name,online:!!p.ws,ready:p.ready})
  // Only ready/unready is a stable-index edit here. Joins, disconnects and
  // seat changes can renumber the entire lobby and always get full lists.
  const delta=readySeat!=null&&JSON.stringify({waiting:true,u:{[readySeat]:{ready:room.players[readySeat].ready}}})
  let players,observers
  for(const p of participants(room))if(p.ws?.readyState===1){
    if(delta&&p.compact){p.ws.send(delta);continue}
    players??=room.players.map(status)
    observers??=room.observers.map(status)
    p.ws.send(JSON.stringify({waiting:true,round:room.round,players,observers,me:room.players.indexOf(p),
      viewer:p.playerId,title:room.title,listed:room.public,companions:1}))
  }
}
function newGame(room){
  const people=participants(room).filter(p=>p.ws||!room.cloud&&p===room.players[0])
  room.players=people.slice(0,6)
  room.observers=people.slice(6)
  Object.assign(room,{waiting:true,round:room.round+1,active:0,cursor:0,turn:1,serial:0,
    extraTurn:false,extras:[],access:[],events:[],lastEvent:null,views:null,visible:new Set()})
  for(const p of people){
    clearTimeout(p.sketchTimer)
    p.link?.reset()
    for(const collection of [p.images,p.wants,p.asked,p.received,p.pictures,p.privatePhotos])collection.clear()
    Object.assign(p,{state:null,board:null,sketch:null,sketchPacket:null,watch:null,skip:false,
      voted:false,spectator:room.observers.includes(p),ready:false,list:null,resetView:false})
    commitShared(p)
  }
}
function waitingAction(room,p,m){
  if(m.round!==room.round)return
  const seat=room.players.indexOf(p)
  if(m.op==='ready'&&seat>=0&&typeof m.value==='boolean'&&p.ready!==m.value){
    if(m.value&&m.list!=null&&!validList(m.list)){
      return p.ws.send(JSON.stringify({deckError:true,round:room.round}))
    }
    p.ready=m.value
    p.list=p.ready?m.list??null:null
    if(p.ready&&p.link)p.look=pictureWire.look(m.look)??p.look
    return syncWaiting(room,seat)
  }else if(m.op==='seat'&&seat!==0&&typeof m.value==='boolean'){
    if(m.value&&seat<0&&room.players.length<6){
      room.observers.splice(room.observers.indexOf(p),1)
      room.players.push(p)
    }else if(!m.value&&seat>0&&room.observers.length<12){
      room.players.splice(seat,1)
      room.observers.push(p)
    }else return
    p.ready=false
    p.list=null
    p.spectator=!m.value
  }else if(m.op==='begin'&&seat===0&&room.players.every(q=>q.ws?.readyState===1&&q.ready)){
    // Seat numbers, image ownership and hands are fixed together, at start.
    for(const [i,q] of room.players.entries()){
      q.turns=i===room.active?1:0
      q.state=q.list?deal(q.list,i):demo()
      if(q.state.companion)log(room,q,`Компаньон · ${q.state.companion.name}`)
      if(q.training&&!q.list&&room.round===1)practiceField(q.state)
      q.list=null
      q.watch=q.playerId
    }
    room.waiting=false
  }else return
  sync(room)
}
function vote(room,p,value){
  if(typeof value!=='boolean'||value===p.voted)return
  p.voted=value
  const online=participants(room).filter(q=>q.ws)
  const count=online.filter(q=>q.voted).length
  if(count===online.length)newGame(room)
  else log(room,p,`${value?'За новую игру':'Голос отозван'} · ${count}/${online.length} · Настройки`,'turn')
  return true
}

function history(room,p,op){
  if(op==='redo'&&p.state.companion&&p.redo.at(-1)?.state.companion===null&&!canCompanion(room,p))return false
  const previous=p[op].pop()
  if(!previous)return false
  const reverse=op==='undo'?'redo':'undo'
  p[reverse].push({state:p.state,library:previous.library})
  p.state=previous.state
  if(previous.library)log(room,p,`${op==='undo'?'Отмена':'Повтор'}: ${previous.library}`)
  return true
}

const tokenTypes=['Базовый','Легендарный','Снежный','Мировой','Артефакт','Существо','Чары','Земля','Planeswalker','Битва','Племенной']
function token(value,seat){
  if(!value||typeof value!=='object')return
  const {name,power,hp,description}=value
  if(![name,power,hp,description].every(t=>typeof t==='string'))return
  if(!name.trim()||name.length>60||power.length>8||hp.length>8||description.length>800)return
  const {types=['Существо'],subtype='',mana='',colors='',loyalty=0,photo}=value
  if(!Array.isArray(types)||types.length>tokenTypes.length||!types.every(t=>tokenTypes.includes(t)))return
  if(typeof subtype!=='string'||subtype.length>100||typeof mana!=='string'||mana.length>40||
    typeof colors!=='string'||!/^[WUBRG]{0,5}$/.test(colors))return
  const t={id:uid(),token:true,art:7,name:name.trim(),description,subtype,mana,colors,
    types:tokenTypes.filter(k=>types.includes(k)),power:'',hp:''}
  if(types.includes('Существо'))Object.assign(t,{power:power.trim()||'1',hp:hp.trim()||'1'})
  if(types.includes('Planeswalker')){
    if(!Number.isInteger(loyalty)||loyalty<0||loyalty>999)return
    t.loyalty=loyalty
  }
  if(typeof photo==='string'&&/^[a-f0-9]{32}$/.test(photo))t.photo=`${seat}:${photo}`
  return t
}

const clamp=n=>Math.min(1,Math.max(0,n))

const bulkTargets={
  hand:['deck','bottom','grave','exile'],deck:['grave','exile'],
  grave:['deck','bottom','exile','hand'],exile:['deck','grave','hand']
}
const zoneNames={hand:'Рука',deck:'Библиотека',bottom:'Низ библиотеки',grave:'Кладбище',exile:'Изгнание',secret:'Закрытое изгнание',command:'Командная зона',field:'Поле боя'}
// Zones and cards are shared with the last wire snapshot and the undo stack.
// Change only the affected arrays and copy individual cards before editing.
function hide(card){
  if(!card.shown&&!card.handBack)return card
  const copy={...card}
  delete copy.shown
  delete copy.handBack
  return copy
}
const untapped=field=>field.map(c=>c.tap?{...c,tap:false}:c)
function place(s,to,cards){
  if(to==='bottom')s.deck=[...cards,...s.deck]
  else s[to]=[...s[to],...cards]
}
function moveAll(s,from,to){
  if(!Object.hasOwn(bulkTargets,from)||!bulkTargets[from].includes(to)||!s[from].length)return
  const cards=from==='hand'?s.hand.map(hide):s[from]
  s[from]=[]
  place(s,to,cards)
  return `${zoneNames[from]} → ${zoneNames[to]} · карт: ${cards.length}`
}

function mark(c,name,change,set){
  if(typeof name!=='string'||!name.trim()||name.length>40||!Number.isInteger(change)||Math.abs(change)>999||
    (set?change<0:!change))return
  name=name.trim()
  const match=name.match(/^([+-]?\d{1,2})\s*\/\s*([+-]?\d{1,2})$/)
  const signed=n=>n>0?'+'+n:String(n)
  const power=match?Number(match[1]):0,hp=match?Number(match[2]):0
  if(match)name=`${signed(power)}/${signed(hp)}`
  const marks=c.marks=c.marks?.slice()||[]
  const lower=name.toLowerCase(),index=marks.findIndex(m=>m.name.toLowerCase()===lower)
  let item=marks[index]
  if(set){
    change-=item?.qty??0
    if(!change)return true
  }
  if(!item){
    if(change<0||marks.length>=32)return
    item={name,power,hp,qty:0}
    marks.push(item)
  }else item=marks[index]={...item}
  if(item.qty+change<0||item.qty+change>999)return
  item.qty+=change
  if(!item.qty)marks.splice(marks.indexOf(item),1)
  c.count=marks.reduce((sum,m)=>sum+(m.power||m.hp?0:m.qty),0)
  return true
}
function clearField(c){
  delete c.marks
  delete c.concealed
  delete c.bothFaces
  delete c.owner
  Object.assign(c,{tap:false,rotated:false,flip:false,count:0})
}
// A local undo must never create a second copy of a card on another board.
function commitShared(...players){
  for(const p of players){p.undo=[];p.redo=[]}
  return true
}
function detachCards(room,p){
  const seat=room.players.indexOf(p)
  function restore(field,cards){
    for(const card of cards){
      const c={...card}
      delete c.owner
      field.push(c)
    }
  }
  for(const [i,q] of room.players.entries()){
    if(q===p)continue
    const returned=p.state.field.filter(c=>c.owner===i)
    const lent=q.state.field.filter(c=>c.owner===seat)
    if(!returned.length&&!lent.length)continue
    q.state={...q.state,field:q.state.field.filter(c=>c.owner!==seat)}
    restore(q.state.field,returned)
    p.state={...p.state,field:p.state.field.filter(c=>c.owner!==i)}
    restore(p.state.field,lent)
    commitShared(p,q)
  }
}
// Execute a selection against temporary views, using the single-card rules.
// Validate the whole batch before committing any changes, including transfers.
function batch(room,p,m){
  const {ids,task,spots}=m
  if(!['move','stack','tap','rotate','flip','counter','loyalty','transfer'].includes(task)||
     !Array.isArray(ids)||ids.length<2||ids.length>150||new Set(ids).size!==ids.length)return
  const from=zones.find(z=>p.state[z].some(c=>c.id===ids[0]))
  if(!from)return
  const available=new Set(p.state[from].map(c=>c.id))
  if(!ids.every(id=>available.has(id)))return
  if(task==='move'&&m.to==='field'&&(!Array.isArray(spots)||spots.length!==ids.length))return
  const copies=room.players.map(q=>({...q,state:{...q.state},undo:[],redo:[]}))
  const draft={...room,players:copies,events:[]}
  const actor=copies[room.players.indexOf(p)]
  // commitShared replaces both histories. Detect those seats even when a
  // later card in the same selection performs an ordinary, local move.
  const history=copies.map(q=>q.undo)
  const order=ids.map((id,i)=>({id,i}))
  if(task==='move'&&m.to==='bottom')order.reverse()
  for(const {id,i} of order){
    const point=spots?.[i]
    if(!action(draft,actor,{...m,op:task,id,x:point?.x,y:point?.y}))return
  }
  const description=`${zonesLabel[task]} · ${ids.length}`
  if(history[room.players.indexOf(p)]===actor.undo){
    p.undo.push({state:p.state,library:description})
    if(p.undo.length>25)p.undo.shift()
    p.redo=[]
  }
  copies.forEach((q,i)=>{
    const real=room.players[i]
    if(q===actor||history[i]!==q.undo)real.state=q.state
    if(history[i]!==q.undo)commitShared(real)
  })
  room.serial=draft.serial
  log(room,p,description)
  return true
}
const zonesLabel={move:'Перемещение',stack:'В стек',transfer:'Передача',tap:'Поворот',rotate:'Поворот на 180°',
  flip:'Переворот',counter:'Счётчики',loyalty:'Верность'}
function canCompanion(room,p){
  return room.players[room.active]===p&&!room.players.some(q=>q.state.stack.length)
}
// A public reverse face is distinct from a card placed under a sleeve.
// Older clients never opted in to revealing both sides.
function showReverse(c,flip,bothFaces){
  c.flip=flip
  if(flip&&bothFaces===true&&c.back&&!c.concealed)c.bothFaces=true
  else delete c.bothFaces
}
function action(room,p,{op,id,to,x,y,value,source:seat,turn,faceDown,bothFaces,name,recipient},actor=p){
  if(op==='look'&&p.link){
    const look=pictureWire.look(value)
    if(!look||p.look&&Object.keys({...p.look,...look}).every(k=>look[k]===p.look[k]))return
    p.look=look
    return true
  }
  if(op==='name'){
    if(typeof value!=='string'||!value.trim())return
    p.name=value.trim().slice(0,18)
    return true
  }
  if(op==='vote')return vote(room,p,value)
  if(op==='surrender')return surrender(room,p)
  if(op==='turn'){
    const active=room.players[room.active]
    if(turn!==room.turn||p!==(active.ws?active:room.players.find(q=>q.ws&&!q.spectator)))return
    return advanceTurn(room)
  }
  if(op==='clearStack'){
    if(!room.players.some(q=>q.state.stack.length))return
    log(room,p,`Стек очищен · записей: ${clearStack(room)}`)
    return true
  }
  if(op==='planTurn'&&turn===room.turn){
    const me=room.players.indexOf(p)
    if(value==='extra'&&room.extras.length<36){
      room.extras.push(me)
      log(room,p,'Добавлен дополнительный ход','turn')
    }else if(value==='cancelExtra'&&room.extras.includes(me)){
      room.extras.splice(room.extras.lastIndexOf(me),1)
      log(room,p,'Дополнительный ход отменён','turn')
    }else if(value==='skip'){
      p.skip=!p.skip
      log(room,p,p.skip?'Следующий ход будет пропущен':'Пропуск хода отменён','turn')
    }else return
    return true
  }
  if(op==='boardInit'&&!p.board){
    const dim=(v,min,max,fallback)=>Number.isInteger(v)?Math.max(min,Math.min(max,v)):fallback
    p.board={width:dim(value?.width,480,5000,1200),height:dim(value?.height,260,3000,540),
      card:dim(value?.card,56,160,110),size:2}
    return true
  }
  if(op==='browse'){
    log(room,p,value==='bottom'?'Просмотр нижней карты':Number.isInteger(value)&&value>0?
      `Просмотр верхних карт: ${Math.min(value,p.state.deck.length)}`:'Просмотр библиотеки')
    return true
  }
  if(op==='roll' && [4,6,8,10,12,20].includes(value)){
    log(room,p,`Кубик d${value} → ${randomInt(value)+1}`,'roll')
    return true
  }
  if(op==='undo'||op==='redo')return history(room,p,op)
  const s={...p.state}
  let library=''
  let source,c,index
  if(typeof id==='string'){
    source=zones.find(z=>(index=s[z].findIndex(card=>card.id===id))>=0)
    if(source){
      s[source]=s[source].slice()
      c=s[source][index]={...s[source][index]}
    }
  }
  if(source==='command'||op==='casts')s.commanders=s.commanders.map(item=>({...item}))
  if(op==='companion'){
    // Outside the game, never a generic move source. Payment and the special
    // action are one undoable change; this is neither a draw nor a spell.
    if(!s.companion||s.companion.id!==id||turn!==room.turn||!canCompanion(room,p)||
      !Array.isArray(value)||value.length!==6||!value.every((n,i)=>Number.isInteger(n)&&n>=0&&n<=s.mana[i])||
      value.reduce((a,b)=>a+b,0)!==3)return
    s.mana=s.mana.map((n,i)=>n-value[i])
    s.hand=[...s.hand,s.companion]
    library=`Компаньон · ${s.companion.name} → в руку за {3}`
    s.companion=null
  }else if(op==='mana'){
    s.mana=s.mana.slice()
    if(value==='clear')s.mana.fill(0)
    else{
      if(!Number.isInteger(seat)||seat<0||seat>=6||!Number.isInteger(value))return
      const n=to==='set'?value:s.mana[seat]+value
      if(n<0||n>9999||n===s.mana[seat])return
      s.mana[seat]=n
    }
  }else if(op==='write'&&c?.meta&&c.owner==null&&!c.flip&&(!c.meta.type||c.meta.manual)&&
    value&&typeof value.name==='string'&&value.name.trim()&&value.name.length<=150){
    c.meta={...cardMeta(value),manual:'1'}
    c.name=value.name.trim()
    if(c.commanderIndex!=null&&s.commanders[c.commanderIndex])
      s.commanders=s.commanders.map((v,i)=>c.commanderIndex===i?{...v,name:c.name}:v)
  }else if(op==='stack'&&c&&s.stack.length<100){
    // The global stack is ordered by the server, separated by seat for moves
    // to the owner's zones and for undo of local actions.
    const ability=source==='field'
    if(!ability){
      if(source==='command')castCommander(s,c)
      s[source].splice(index,1)
      delete c.shown
    }else s.field=p.state.field
    if(c.handBack){
      delete c.handBack
      if(c.back)c.flip=true
    }
    const card=ability?publicCard(c):c
    const entry={id:uid(),order:++room.serial,card,ability,source}
    if(!ability)stackPositions.set(entry,{index,card:p.state[source][index]})
    s.stack=[...s.stack,entry]
    library=ability?'Способность в стеке':'Карта в стеке'
  }else if(op==='resolve'){
    const entry=s.stack.find(e=>e.id===id)
    if(!entry)return
    s.stack=s.stack.filter(e=>e!==entry)
    if(to==='return'){
      returnEntry(s,entry)
      library=entry.ability?'Способность убрана из стека':'Карта возвращена из стека'
    }else if(entry.ability){
      if(to!=='done')return
      library='Способность убрана из стека'
    }else{
      if(!zones.includes(to)&&to!=='bottom')return
      const card={...entry.card}
      if(to==='field'){
        if(!Number.isFinite(x)||!Number.isFinite(y))return
        Object.assign(card,{x:clamp(x),y:clamp(y)})
        showReverse(card,faceDown===true||faceDown==null&&!!card.flip,bothFaces)
      }else clearField(card)
      place(s,to,[card])
      library='Карта перемещена из стека'
    }
  }else if(op==='transfer'&&c&&Number.isInteger(to)){
    const target=room.players[to]
    if(!target?.ws||target.spectator||target===p||target.state.field.length>=150||recipient!=null&&recipient!==target.playerId)return
    if(source==='command')castCommander(s,c)
    s[source].splice(index,1)
    delete c.shown
    if(c.handBack){showReverse(c,true,bothFaces);delete c.handBack}
    c.owner??=room.players.indexOf(p)
    if(c.owner===to)delete c.owner
    const slot=target.state.field.length
    c.x=.12+.15*(slot%6)
    c.y=.16+.22*(Math.floor(slot/6)%4)
    target.state={...target.state,field:[...target.state.field,c]}
    p.state=s
    log(room,p,`Карта передана на поле №${to+1}: ${target.name}`)
    return commitShared(p,target)
  }else if(op==='topDown'&&s.deck.length&&(to==='secret'||to==='field')){
    const top={...s.deck.at(-1)}
    s.deck=s.deck.slice(0,-1)
    if(to==='field'){
      if(!Number.isFinite(x)||!Number.isFinite(y))return
      Object.assign(top,{x:clamp(x),y:clamp(y),flip:true,concealed:true})
    }
    place(s,to,[top])
    library=to==='field'?'Верхняя карта на поле лицом вниз':'Верхняя карта изгнана лицом вниз'
  }else if(op==='bulk'){
    if(typeof seat!=='string'||!(library=moveAll(s,seat,to)))return
  }else if(op==='showHand'&&s.hand.length){
    s.hand=s.hand.map(card=>card.shown?card:{...card,shown:true})
    library=`Рука показана всем · карт: ${s.hand.length}`
  }else if(op==='discardRandom'&&s.hand.length){
    s.hand=s.hand.slice()
    const [card]=s.hand.splice(randomInt(s.hand.length),1)
    place(s,'grave',[hide(card)])
    library='Случайная карта сброшена из руки'
  }else if(op==='openTop'){
    s.openTop=!s.openTop
    library=s.openTop?'Верхняя карта библиотеки открыта всем':'Верхняя карта библиотеки скрыта'
  }else if(op==='move' && c && (zones.includes(to)||to==='bottom')){
    if(source==='hand'&&to!=='hand'){
      delete c.shown
      if(c.handBack&&faceDown==null)faceDown=true
      delete c.handBack
    }
    s[source].splice(index,1)
    if(to==='field'){
      if(!Number.isFinite(x)||!Number.isFinite(y))return
      if(source==='command')castCommander(s,c)
      Object.assign(c,{x:clamp(x),y:clamp(y)})
      if(source!=='field')showReverse(c,faceDown===true,bothFaces)
    }else{
      const owner=room.players[c.owner]
      clearField(c)
      if(owner&&owner!==p){
        if(!c.token){
          owner.state={...owner.state}
          place(owner.state,to,[c])
        }
        p.state=s
        log(room,p,c.token?'Токен убран':`Карта возвращена владельцу: ${owner.name}`)
        return commitShared(p,owner)
      }
    }
    if(to==='field'||!c.token){
      place(s,to,[c])
      if(to==='deck')library='Карта помещена наверх библиотеки'
      else if(to==='bottom')library='Карта помещена вниз библиотеки'
      else if(source==='deck')library='Карта перемещена из библиотеки'
    }
  }else if(op==='tap' && source==='field') c.tap=typeof value==='boolean'?value:!c.tap
  else if(op==='rotate' && source==='field')c.rotated=!c.rotated
  else if(op==='flip'&&source==='hand')c.handBack=typeof value==='boolean'?value:!c.handBack
  else if(op==='flip' && source==='field'){
    const flipped=typeof value==='boolean'?value:!c.flip
    if(!!c.flip!==flipped){showReverse(c,flipped,bothFaces);delete c.concealed}
  }
  else if(op==='loyalty'&&source==='field'&&Number.isInteger(c.loyalty)){
    if(to==='set'&&value===c.loyalty)return true
    const n=adjust(c.loyalty,999)
    if(n==null)return
    c.loyalty=n
  }
  else if(op==='counter'&&source==='field'){
    if(!mark(c,name??'Обычный',value,to==='set'))return
  }
  else if(op==='casts'&&(seat==null||seat===0||seat===1)){
    const commander=s.commanders[seat===1?1:0]
    if(!commander)return
    const n=adjust(commander.casts)
    if(n==null)return
    commander.casts=n
    s.casts=s.commanders[0].casts
  }else if(counters.includes(op)){
    const n=adjust(s[op])
    if(n==null)return
    s[op]=n
  }else if(op==='damage'&&Number.isInteger(seat)&&room.players[seat]){
    const n=adjust(s.damage[seat]??0)
    if(n==null)return
    s.damage=s.damage.slice()
    s.damage[seat]=n
  }
  else if(op==='untap')s.field=untapped(s.field)
  else if(op==='draw'||op==='mill'){
    const n=value===undefined?1:value
    if(!Number.isInteger(n)||n<1||n>150)return
    if(!s.deck.length){log(room,p,'Библиотека пуста');return true}
    const cards=s.deck.slice(-n).reverse()
    s.deck=s.deck.slice(0,-n)
    place(s,op==='draw'?'hand':'grave',cards)
    library=op==='mill'?`С библиотеки на кладбище · карт: ${cards.length}`:
      cards.length===1?'Взята 1 карта из библиотеки':`Взято из библиотеки · карт: ${cards.length}`
  }else if(op==='shuffle'){
    s.deck=s.deck.slice()
    shuffle(s.deck)
    library='Библиотека перемешана'
  }else if(op==='mulligan'){
    s.deck=[...s.deck,...s.hand.map(hide)]
    shuffle(s.deck)
    s.hand=s.deck.splice(0,7)
    library=`Муллиган · библиотека перемешана, карт в руке: ${s.hand.length}`
  }else if(op==='token' && s.field.length<150){
    const t=token(value,room.players.indexOf(actor))
    if(!t)return
    place(s,'field',[{...t,x:Number.isFinite(x)?clamp(x):.5,y:Number.isFinite(y)?clamp(y):.5}])
  }else return
  if(actor!==p&&op==='resolve')commitShared(p)
  else p.undo.push({state:p.state,library})
  if(p.undo.length>25)p.undo.shift()
  p.redo=[]
  p.state=s
  if(library)log(room,actor,library)
  return true

  function adjust(current,max=999999){
    if(!Number.isInteger(value))return
    if(to!=='set'&&Math.abs(value)!==1&&!(op==='life'&&Math.abs(value)===5))return
    const n=to==='set'?value:current+value
    if(n!==current&&n<=max&&n>=(op==='life'?-max:0))return n
  }
}

// Drag previews are transient. Only already public battlefield cards have a preview.
function preview(room,p,{id,x,y},actor=p){
  const index=p.state.field.findIndex(c=>c.id===id)
  if(index<0)return
  const packet={drag:true,seat:room.players.indexOf(p),id}
  if(Number.isFinite(x)&&Number.isFinite(y)){
    if(Date.now()-(p.lastDrag||0)<32)return
    p.lastDrag=Date.now()
    Object.assign(packet,{x:clamp(x),y:clamp(y)})
  }
  // Only the server can use an index: its drag frames and the corresponding
  // board changes travel in order. Client actions always use the full ID.
  let data,short
  for(const q of participants(room))if(q!==actor&&q.ws&&(!q.link||q.watch===p.playerId)&&
    (packet.x===undefined||q.ws.bufferedAmount<65536)){
    if(q.compact)q.ws.send(short??=JSON.stringify({drag:packet.x===undefined?
      [packet.seat,index]:[packet.seat,index,Math.round(packet.x*10000),Math.round(packet.y*10000)]}))
    else q.ws.send(data??=JSON.stringify(packet))
  }
}
// One finished gesture, only to clients watching this same player. No entries
// in the game log, undo stack, snapshots or reconnection data.
function signal(room,p,{board,from=null,to}){
  if(!p.signals||board!==p.watch||Date.now()-(p.lastSignal||0)<220)return
  const owner=room.players.find(q=>q.playerId===board)
  if(!owner)return
  const ids=new Set(owner.state.field.map(c=>c.id))
  if(!planWire.anchor(to,ids)||from!==null&&!planWire.anchor(from,ids))return
  p.lastSignal=Date.now()
  const packet=JSON.stringify({signal:1,seat:room.players.indexOf(p),board,from,to})
  for(const q of participants(room))if(q!==p&&q.signals&&q.watch===board&&q.ws?.readyState===1&&q.ws.bufferedAmount<65536)
    q.ws.send(packet)
}
// A presentation exists only while its author is sharing this board. It
// survives viewer camera changes, but never becomes part of a game snapshot.
function showSketches(room,viewer){
  if(viewer.studio)for(const p of room.players)if(p!==viewer&&p.sketch&&p.watch===viewer.watch)
    viewer.ws.send(p.sketchPacket)
}
function publishSketch(room,p,items){
  const packet=JSON.stringify({sketch:1,board:p.watch,seat:room.players.indexOf(p),items})
  p.sketch=items.length?items:null
  p.sketchPacket=p.sketch?packet:null
  for(const q of participants(room))if(q!==p&&q.studio&&q.watch===p.watch&&q.ws?.readyState===1)q.ws.send(packet)
}
function clearSketch(room,p){
  clearTimeout(p.sketchTimer)
  if(p.sketch)publishSketch(room,p,[])
}
function sketch(room,p,{board,items}){
  if(!p.studio||board!==p.watch||!Array.isArray(items))return
  if(!items.length)return clearSketch(room,p)
  const owner=room.players.find(q=>q.playerId===board)
  if(!owner)return
  const field=owner.state.field,clean=planWire.clean(items,field)
  if(!clean)return
  // After a VPN stall several complete sheets can arrive together. Keep the
  // latest one even if it is the last stroke of the whole presentation.
  clearTimeout(p.sketchTimer)
  const flush=()=>{
    if(!room.players.includes(owner))return
    p.lastSketch=Date.now()
    if(field===owner.state.field)return publishSketch(room,p,clean)
    const ids=new Set(owner.state.field.map(c=>c.id))
    publishSketch(room,p,clean.filter(item=>planWire.visible(item,ids)))
  }
  const delay=120-(Date.now()-(p.lastSketch||0))
  if(delay>0)p.sketchTimer=setTimeout(flush,delay)
  else flush()
}
// Only the recipient changes perspective. Give them a fresh snapshot so
// array references cannot cross perspectives; other seats keep their deltas.
function resetAccess(room,grant){
  room.players[grant.guest].resetView=true
  commitShared(room.players[grant.owner])
}
function dropAccess(room,p){
  const seat=room.players.indexOf(p)
  const keep=room.access.filter(g=>g.owner!==seat&&g.guest!==seat)
  if(keep.length===room.access.length)return
  for(const g of room.access)if(g.active&&!keep.includes(g))resetAccess(room,g)
  room.access=keep
}
function changeAccess(room,p,m){
  if(!p.control||m.round!==room.round)return
  const me=room.players.indexOf(p)
  if(m.task==='offer'){
    const guest=room.players.findIndex(q=>q.playerId===m.recipient)
    const target=room.players[guest],zone=m.zone
    if(!target?.ws||!target.control||target===p||target.spectator||zone!=='all'&&!zones.includes(zone))return
    if(room.access.some(g=>g.owner===me&&(g.zone===zone||g.zone==='all'||zone==='all')))return
    room.access.push({id:uid(),owner:me,guest,zone,active:false})
    return true
  }
  const grant=room.access.find(g=>g.id===m.id)
  if(!grant||me!==grant.owner&&me!==grant.guest)return
  const owner=room.players[grant.owner],guest=room.players[grant.guest]
  if(m.task==='accept'&&!grant.active&&me===grant.guest){
    grant.active=true
    log(room,owner,`Управление: ${grant.zone==='all'?'вся игра':zoneNames[grant.zone].toLowerCase()} → ${guest.name}`)
  }else if(m.task==='end'){
    room.access.splice(room.access.indexOf(grant),1)
    if(!grant.active)return true
    log(room,owner,`Управление возвращено · ${grant.zone==='all'?'вся игра':zoneNames[grant.zone].toLowerCase()}`)
  }else return
  resetAccess(room,grant)
  return true
}
function controlledSeat(room,p,m){
  const grant=m.grant&&room.access.find(g=>g.id===m.grant&&g.active&&room.players[g.guest]===p)
  if(m.grant!=null&&(!grant||m.round!==room.round||m.op==='write'))return
  const seat=grant?grant.owner:room.players.indexOf(p),owner=grant?room.players[seat]:p
  const zone=controlWire.scope(owner.state,m)
  if(!zone)return grant?null:p
  if(zone==='missing'||controlWire.grant(room.access,seat,zone)!==grant)return
  if(controlWire.whole(m.op)&&controlWire.partial(room.access,seat))return
  return owner
}
function playAction(room,p,m){
  // Describe successful gestures only. No peeking at a shuffled deck,
  // inferring a mulligan from hand size or replaying effects during undo.
  if(!p.state&&!['name','vote'].includes(m.op))return
  if(p.spectator&&!['look','name','vote','boardInit'].includes(m.op))return
  if(m.op==='access'){
    if(changeAccess(room,p,m))sync(room)
    return
  }
  const owner=m.op==='resolve'?room.players.find(q=>q.state.stack.some(e=>e.id===m.id)):controlledSeat(room,p,m)
  if(!owner)return
  if(m.op==='preview')return preview(room,owner,m,p)
  const prior=owner.state
  if(!(m.op==='group'?batch(room,owner,m):action(room,owner,m,p)))return
  let cast
  if(m.to==='field'&&!m.faceDown){
    if(m.op==='resolve')cast=prior.stack.find(e=>e.id===m.id&&e.card.commanderIndex!=null)?.card
    else if(m.op==='move'||m.op==='group'&&m.task==='move'){
      const ids=new Set(m.op==='group'?m.ids:[m.id])
      cast=prior.command.find(c=>ids.has(c.id))||prior.hand.find(c=>ids.has(c.id)&&c.commanderIndex!=null)
    }
  }
  const kind=cast?'commander':m.op==='shuffle'||m.op==='mulligan'?m.op:null
  sync(room,null,kind?{kind,board:owner.playerId,id:cast?.id}:undefined)
  return true
}
function attach(room,ws){
  let p,alive=true
  // Detect a silently lost LAN/VPN link even when no one is making moves.
  // WebSocket pongs work while the Electron window is in the background.
  const heartbeat=setInterval(()=>{
    if(!p||!alive)return ws.terminate()
    if(ws.readyState!==1)return
    alive=false
    ws.ping()
  },10000)
  ws.on('pong',()=>{alive=true})
  ws.on('error',()=>ws.terminate())
  ws.on('message',(raw,binary)=>{
    alive=true
    if(binary){
      if(p?.ws===ws&&!room.waiting)p.link?.read(raw)
      return
    }
    let m
    try {m=JSON.parse(raw)}catch{return}
    if(!m || typeof m!=='object')return
    if(!p){
      if(m.protocol!==5)return ws.close(4005)
      if(m.check===1){
        if(!room.cloud&&!room.players[0]?.ws)return ws.close(4003)
        ws.send(JSON.stringify({check:1,waiting:room.waiting}),()=>ws.close())
        return
      }
      if(typeof m.key!=='string'||!/^[a-f0-9]{32}$/.test(m.key))return ws.close()
      if(!room.players.length&&room.hostKey&&m.key!==room.hostKey)return ws.close(4003)
      p=participants(room).find(v=>v.key===m.key)
      if(p?.ws&&m.fresh){
        p=null
        return ws.close(4007,'Seat in use')
      }
      if(!p){
        const spectator=!room.waiting||room.players.length>=6
        if(spectator&&room.observers.length>=12)return ws.close(4001,'Full')
        const list=spectator?room.observers:room.players
        const name=typeof m.name==='string'&&m.name.trim().slice(0,18)
        const training=room.local&&!room.players.length&&m.training===true
        p={key:m.key,playerId:uid(),name:name||`${spectator?'Зритель':'Игрок'} ${list.length+1}`,
          state:null,training,spectator,ready:false,voted:false,skip:false,undo:[],redo:[],
          privatePhotos:new Set(),images:new Map()}
        list.push(p)
      }
      clearSketch(room,p)
      dropAccess(room,p)
      p.ws?.close(4002)
      if(room.waiting){p.ready=false;p.list=null}
      p.received=new Set()
      p.pictures=new Set()
      p.sending=false
      p.updates=m.updates===1
      p.compact=p.updates&&m.compact===1
      p.fast=p.compact&&m.fast===1
      p.ack=0
      p.control=m.control===1
      p.signals=m.signals===1&&m.media===1
      p.studio=m.studio===1&&p.signals
      p.wants=new Set()
      p.asked=new Set()
      p.watch=p.spectator?null:p.playerId
      p.look=m.media===1?pictureWire.look(m.look):null
      p.link=m.media===1?pictureWire.link(
        buffer=>{if(ws.readyState===1)ws.send(buffer,{compress:false})},
        key=>p.asked.has(key)&&inUse(room,key)&&Number(key[0])===room.players.indexOf(p),
        (key,bytes)=>cachePicture(room,p,key,bytes),
        key=>{p.wants.delete(key);p.received.add(key)},
        room.cloud&&p.fast?8:2
      ):null
      p.ws=ws
      sync(room,p)
    }else if(p.ws===ws){
      if(room.waiting)return waitingAction(room,p,m)
      if(m.round!==room.round)return
      if(p.spectator&&['preview','signal','sketch'].includes(m.op))return
      if(m.op==='signal')signal(room,p,m)
      else if(m.op==='sketch')sketch(room,p,m)
      else if(m.op==='watch')watch(room,p,m)
      else if(m.op==='photo')receivePhoto(room,p,m)
      else if(p.fast&&Number.isSafeInteger(m.seq)&&m.seq>0&&
        ['life','mana','tap','rotate','move','group','untap'].includes(m.op)){
        // Only the sender receives this receipt, in the same frame as the mutation.
        p.ack=m.seq
        const applied=playAction(room,p,m)
        p.ack=0
        if(!applied)ws.send(JSON.stringify({rejected:m.seq}))
      }else playAction(room,p,m)
    }
  })
  ws.on('close',()=>{
    clearInterval(heartbeat)
    if(!p||p.ws!==ws)return
    clearSketch(room,p)
    dropAccess(room,p)
    p.ws=null
    p.voted=false
    // Lobby places are free immediately. Never recycle a playing seat,
    // including a surrendered seat, while its game is still in progress.
    if(room.observers.includes(p))room.observers.splice(room.observers.indexOf(p),1)
    else if(room.waiting){
      p.ready=false
      p.list=null
      if(room.cloud||room.players[0]!==p)room.players.splice(room.players.indexOf(p),1)
      if(room.cloud&&!room.players.length&&room.observers.length){
        const next=room.observers.shift()
        next.spectator=false
        room.players.push(next)
      }
    }
    // A disconnect is not a deciding vote. Allow the remaining players to
    // start a fresh ballot if everyone still connected had already voted.
    if(participants(room).every(q=>!q.ws||q.voted))for(const q of participants(room))q.voted=false
    p.link=null
    p.wants.clear()
    p.asked.clear()
    cancelUnused(room)
    sync(room)
    if(room.cloud&&!participants(room).some(q=>q.ws))room.emptySince=Date.now()
  })
}

function createRoom(){
  return {players:[],observers:[],waiting:true,access:[],serial:0,round:1,turn:1,active:0,cursor:0,extras:[],extraTurn:false,events:[]}
}
const socketOptions={maxPayload:1024*1024,perMessageDeflate:{
  threshold:512,serverNoContextTakeover:true,clientNoContextTakeover:true,
  zlibDeflateOptions:{level:2,memLevel:6},concurrencyLimit:4
}}

export function cloudTable(server,secret){
  if(!/^[A-Za-z0-9_+/-]{24,128}={0,2}$/.test(secret||''))throw Error('Set ROOM_KEY to a random 24–128 character token')
  const sockets=new WebSocketServer({noServer:true,...socketOptions})
  const fresh=()=>({...createRoom(),cloud:true,title:'Интернет · ManaTable',public:false})
  let room=fresh()
  const cleanup=setInterval(()=>{
    if(room.emptySince&&Date.now()-room.emptySince>=600000&&!participants(room).some(p=>p.ws))room=fresh()
  },15000)
  cleanup.unref()
  server.once('close',()=>{clearInterval(cleanup);sockets.close()})
  server.on('upgrade',(req,socket,head)=>{
    if(req.url!=='/table'||req.headers.authorization!==`Bearer ${secret}`)
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    if(sockets.clients.size>=24)return socket.end('HTTP/1.1 503 Busy\r\nConnection: close\r\n\r\n')
    sockets.handleUpgrade(req,socket,head,ws=>attach(room,ws))
  })
}

export function hostTable(host,isPublic=false,port=host.startsWith('127.')?0:gamePort,options={}) {
  const room={...createRoom(),hostKey:options.hostKey,title:options.title||'',public:isPublic,local:host==='127.0.0.1'}
  const code=randomBytes(6).toString('hex')
  // A fresh compressor per large message keeps independent perspectives
  // separate. Small moves and already compressed JPEGs bypass zlib entirely.
  const sockets=new WebSocketServer({host,port,...socketOptions})
  const table={
    summary:()=>({online:room.players.filter(p=>p.ws).length,seats:room.players.length,waiting:room.waiting,
      watching:room.observers.length,host:room.players[0]?.name||'',turn:room.waiting?1:room.players[room.active].turns}),
    close(){
      for(const ws of sockets.clients)ws.close(4004)
      sockets.close()
    }
  }
  sockets.on('connection',(ws,req)=>{
    if(req.url===publicPath&&room.public&&room.players[0]?.ws){
      ws.on('error',()=>ws.terminate())
      ws.send(announcement(table,room.title),()=>ws.close())
      return
    }
    if(req.url!=='/'+code){
      ws.on('error',()=>ws.terminate())
      return ws.close(4003)
    }
    attach(room,ws)
  })
  return new Promise((resolve,reject)=>{
    sockets.on('error',err=>{
      if(port&&['EADDRINUSE','EACCES'].includes(err.code))resolve(hostTable(host,isPublic,0,options))
      else reject(err)
    })
    sockets.once('listening',()=>{
      table.address=`${host}:${sockets.address().port}/${code}`
      resolve(table)
    })
  })
}
