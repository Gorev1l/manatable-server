import {createSocket} from 'node:dgram'
import {isIPv4} from 'node:net'
import WebSocket from 'ws'

// Automatic discovery is passive. The optional lookup uses only the address
// entered by the player and the same TCP port as the game.
const port=47836
const group='239.255.77.84'
const app='manatable/5'
export const publicPath='/manatable/5/public'
const interval=1800
const playingInterval=2700
const asNumber=ip=>ip.split('.').reduce((n,b)=>(n<<8)|Number(b),0)
export const gamePort=47837
export function sameNetwork(net,ip){
  if(!net||!isIPv4(ip)||!isIPv4(net.ip)||!isIPv4(net.mask))return false
  // Some virtual adapters use a host mask with a separate 26/8 route.
  if(net.ip.startsWith('26.'))return ip.startsWith('26.')
  return !((asNumber(net.ip)^asNumber(ip))&asNumber(net.mask))
}
export function radminAdapter(nets,target){
  const candidates=nets.filter(n=>n.ip.startsWith('26.'))
  return candidates.find(n=>n.ip===target)||candidates.find(n=>/radmin/i.test(n.name))||
    (candidates.length===1?candidates[0]:undefined)
}
const broadcast=({ip,mask})=>ip.split('.').map((b,i)=>Number(b)|(255-Number(mask.split('.')[i]))).join('.')
const label=(s,max)=>typeof s==='string'?s.replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,max):''

function description(buf,sender,net){
  if(buf.length>768||!sameNetwork(net,sender))return
  let msg
  try{msg=JSON.parse(buf)}catch{return}
  if(msg?.app!==app||typeof msg.room!=='string'||!/^[1-9]\d{0,4}\/[a-f0-9]{12}$/.test(msg.room)||
     Number(msg.room.split('/')[0])>65535)return
  const address=`${sender}:${msg.room}`
  if(msg.closed===true)return {address,closed:true}
  if(!Number.isInteger(msg.online)||msg.online<1||msg.online>6||
    !Number.isInteger(msg.seats)||msg.seats<msg.online||msg.seats>6||
    !Number.isInteger(msg.watching)||msg.watching<0||msg.watching>12||typeof msg.waiting!=='boolean'||
    !Number.isSafeInteger(msg.turn)||msg.turn<1)return
  const host=label(msg.host,18)
  if(!host)return
  return {address,host,title:label(msg.title,40)||`Стол · ${host}`,online:msg.online,turn:msg.turn,
    waiting:msg.waiting,seats:msg.seats,watching:msg.watching}
}

export function announcement(table,title,closed=false){
  const room=table.address.split(':')[1]
  if(closed)return JSON.stringify({app,room,closed:true})
  return JSON.stringify({app,room,title:label(title,40)||undefined,...table.summary()})
}
export function lookup(net,endpoint){
  const match=typeof endpoint==='string'&&endpoint.match(/^([\d.]+)(?::([1-9]\d{0,4}))?$/)
  const target=match?.[1],tcp=Number(match?.[2]||gamePort)
  if(!sameNetwork(net,target)||tcp>65535)return null
  return new Promise(resolve=>{
    const socket=new WebSocket(`ws://${target}:${tcp}${publicPath}`,{
      localAddress:net.ip,family:4,handshakeTimeout:4500,maxPayload:768,perMessageDeflate:false
    })
    function finish(room=null){
      clearTimeout(timer)
      resolve(room)
      if(socket.readyState<2)socket.terminate()
    }
    const timer=setTimeout(()=>finish(),5000)
    socket.on('error',()=>finish())
    socket.once('close',()=>finish())
    socket.once('message',buf=>{
      const room=description(buf,target,net)
      finish(room&&!room.closed&&room.address.startsWith(`${target}:${tcp}/`)?room:null)
    })
  })
}

// Check only a supplied full invitation. No player key, nickname or seat is
// involved. A successful TCP handshake alone doesn't prove the room exists.
export function cloudEndpoint(address){
  const match=typeof address==='string'&&address.match(/^https:\/\/([a-z0-9][a-z0-9-]{0,62}\.onrender\.com)\/#([A-Za-z0-9_+/-]{24,128}={0,2})$/)
  if(match)return {url:`wss://${match[1]}/table`,headers:{Authorization:`Bearer ${match[2]}`}}
}
export function checkInvitation(net,address){
  const cloud=cloudEndpoint(address)
  const match=typeof address==='string'&&address.match(/^([\d.]+):([1-9]\d{0,4})\/[a-f0-9]{12}$/)
  if(!cloud&&(!match||!sameNetwork(net,match[1])||Number(match[2])>65535))return {error:'ADDRESS'}
  return new Promise(resolve=>{
    const start=performance.now()
    const socket=new WebSocket(cloud?.url||`ws://${address}`,{
      headers:cloud?.headers,localAddress:net?.ip,family:4,handshakeTimeout:cloud?95000:6500,maxPayload:512,perMessageDeflate:false
    })
    const timer=setTimeout(()=>finish({error:'ETIMEDOUT'}),cloud?96000:7000)
    let done=false
    function finish(result){
      if(done)return
      done=true
      clearTimeout(timer)
      resolve(result)
      if(socket.readyState<2)socket.terminate()
    }
    socket.on('error',e=>finish({error:e.message.endsWith(': 403')?'CODE':e.code||'HANDSHAKE'}))
    let sent,rtt
    const samples=[]
    function probe(){
      sent=performance.now()
      socket.ping('mt')
    }
    socket.on('pong',data=>{
      if(sent==null||data.toString()!=='mt'||socket.readyState!==1)return
      samples.push(Math.round(performance.now()-sent))
      if(samples.length<3)return probe()
      sent=null
      rtt=samples.sort((a,b)=>a-b)[1]
      socket.send('{"protocol":5,"check":1}')
    })
    socket.once('open',probe)
    socket.once('close',code=>finish({error:code===4003?'CODE':'VERSION'}))
    socket.once('message',raw=>{
      let msg
      try{msg=JSON.parse(raw)}catch{}
      if(msg?.check!==1||typeof msg.waiting!=='boolean')return finish({error:'VERSION'})
      finish({waiting:msg.waiting,rtt,ms:Math.round(performance.now()-start),local:!cloud&&match[1]===net.ip})
    })
  })
}

export function publish(net,table,title,report){
  const socket=createSocket('udp4')
  let timer,ready=false,closed=false
  const targets=[]
  function announce(ending=false){
    if(!ending&&!table.summary().online)return
    const payload=Buffer.from(announcement(table,title,ending))
    let remaining=targets.length,failed=0
    for(const target of targets)socket.send(payload,port,target,err=>{
      if(err)failed++
      if(--remaining)return
      if(ending)socket.close()
      else if(!closed&&failed===targets.length&&!warned){
        warned=true
        report('Не удалось объявить стол в сети. Доступен вход по адресу.')
      }
    })
  }
  function close(){
    if(closed)return
    closed=true
    clearTimeout(timer)
    if(ready&&targets.length)announce(true)
    else socket.close()
  }
  let warned=false
  socket.on('error',()=>{
    if(!closed)report('Публикация недоступна. Пригласите игроков по адресу.')
    close()
  })
  socket.bind(0,net.ip,()=>{
    if(closed)return
    ready=true
    try{
      socket.setMulticastInterface(net.ip)
      socket.setMulticastTTL(1)
      socket.setMulticastLoopback(true)
      targets.push(group)
    }catch{}
    if(net.mask!=='255.255.255.255'&&net.mask!=='255.255.255.254'){
      try{
        socket.setBroadcast(true)
        targets.push(broadcast(net))
      }catch{}
    }
    if(!targets.length){
      report('Сеть не поддерживает объявления. Доступен вход по адресу.')
      return close()
    }
    function tick(){
      if(closed)return
      announce()
      timer=setTimeout(tick,table.summary().waiting?interval:playingInterval)
    }
    tick()
  })
  return close
}

export function browse(net,update){
  const socket=createSocket({type:'udp4',reuseAddr:true})
  const found=new Map()
  const latest=new Map()
  let closed=false
  const push=()=>update([...found.values()].map(item=>item.room))
  const timer=setInterval(()=>{
    let changed=false
    for(const [address,item] of found){
      const period=item.room.waiting?interval:playingInterval
      if(Date.now()-item.time>period*3+500){
        found.delete(address)
        if(latest.get(item.sender)===item)latest.delete(item.sender)
        changed=true
      }
    }
    if(changed)push()
  },1000)
  function close(){
    if(closed)return
    closed=true
    clearInterval(timer)
    socket.close()
  }
  socket.on('error',()=>{
    if(!closed)update([],'Не удалось запустить поиск. Проверьте сеть и доступ к UDP 47836.')
    close()
  })
  socket.on('message',(buf,remote)=>{
    if(closed)return
    // Both delivery methods normally carry the same packet.
    const last=latest.get(remote.address)
    if(last?.packet.equals(buf)){last.time=Date.now();return}
    const room=description(buf,remote.address,net)
    if(!room)return
    if(room.closed){
      if(last?.room.address===room.address)latest.delete(remote.address)
      if(found.delete(room.address))push()
      return
    }
    const old=found.get(room.address)
    if(!old&&found.size>=100)return
    // The same advertisement normally arrives by both multicast and broadcast.
    if(old?.packet.equals(buf)){old.time=Date.now();return}
    const item={room,time:Date.now(),packet:buf,sender:remote.address}
    found.set(room.address,item)
    latest.set(remote.address,item)
    push()
  })
  socket.bind(port,'0.0.0.0',()=>{
    if(closed)return
    // Some VPN adapters allow directed broadcast but not multicast.
    try{socket.addMembership(group,net.ip)}catch{}
  })
  return close
}
