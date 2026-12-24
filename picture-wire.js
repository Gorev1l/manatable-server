// Shared by the browser and the table server. A picture key consists of the
// seat, a kind (card, mat or sleeve) and an opaque 32-character image ID.
const pictureWire=(()=>{
  const valid=key=>typeof key==='string'&&/^[0-5][:ms][a-f0-9]{32}$/.test(key)
  const id=value=>value===null||typeof value==='string'&&/^[a-f0-9]{32}$/.test(value)
  function look(value){
    if(!value||!id(value.mat)||!id(value.sleeve)||typeof value.dynamic!=='boolean'||
      typeof value.grid!=='boolean'||!Number.isInteger(value.shade)||value.shade<0||value.shade>85)return null
    const {mat,sleeve,grid,dynamic,shade,follow}=value
    if(follow!==undefined&&typeof follow!=='boolean'||follow&&!dynamic)return null
    const result={mat,sleeve,grid,dynamic,shade}
    if(follow)result.follow=true
    // Built-in playmats ship with each client. An absent key means classic.
    if(!mat&&['mystic','tavern','crystal'].includes(value.felt))result.felt=value.felt
    return result
  }
  const limit=key=>key[1]==='m'?384000:key[1]==='s'?110000:270000
  const chunk=16384,header=42,encoder=new TextEncoder(),decoder=new TextDecoder()
  // Only two chunks may be outstanding in either direction. A game action can
  // go straight onto the socket instead of waiting behind a deck of pictures.
  function link(send,allowed,receive,sent){
    const queue=new Map()
    let incoming,flight=0
    function pump(){
      while(flight<2&&queue.size){
        const [key,item]=queue.entries().next().value
        // Decode a local card only when it reaches the front. Closing a large
        // catalog can then discard the rest without reading its images at all.
        if(typeof item.bytes==='function')item.bytes=item.bytes()
        const {bytes,offset}=item
        if(!bytes?.length||bytes.length>limit(key)){queue.delete(key);continue}
        const part=bytes.subarray(offset,offset+chunk)
        const packet=new Uint8Array(header+part.length)
        packet.set(encoder.encode(key))
        const view=new DataView(packet.buffer)
        view.setUint32(34,bytes.length)
        view.setUint32(38,offset)
        packet.set(part,header)
        flight++
        send(packet.buffer)
        item.offset+=part.length
        if(item.offset===bytes.length){
          queue.delete(key)
          sent?.(key)
        }
      }
    }
    function add(key,bytes){
      if(!valid(key)||queue.has(key))return
      queue.set(key,{bytes,offset:0})
      pump()
    }
    function keep(test){
      for(const key of queue.keys())if(!test(key))queue.delete(key)
    }
    function read(data){
      const packet=data instanceof Uint8Array?data:new Uint8Array(data)
      if(packet.length===1&&packet[0]===0){
        if(flight){flight--;pump()}
        return
      }
      if(packet.length<=header||packet.length>header+chunk)return
      send(new ArrayBuffer(1))
      const key=decoder.decode(packet.subarray(0,34))
      if(!valid(key)||!allowed(key))return
      const view=new DataView(packet.buffer,packet.byteOffset,packet.length)
      const size=view.getUint32(34),offset=view.getUint32(38)
      if(size<3||size>limit(key)||offset>=size||packet.length-header!==Math.min(chunk,size-offset))return
      if(!offset)incoming={key,bytes:new Uint8Array(size),offset:0}
      if(incoming?.key!==key||incoming.offset!==offset||incoming.bytes.length!==size)return
      const bytes=incoming.bytes
      bytes.set(packet.subarray(header),offset)
      incoming.offset+=packet.length-header
      if(incoming.offset===size){
        incoming=null
        if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)receive(key,bytes)
      }
    }
    // Both endpoints discard in-flight packets during deck selection. An
    // unacknowledged chunk from the old round must not block a new picture.
    function reset(){
      queue.clear()
      incoming=null
      flight=0
    }
    return {add,read,keep,reset}
  }
  return {valid,look,link,limit}
})()
if(typeof module!=='undefined')module.exports=pictureWire
