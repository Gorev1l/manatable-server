import {createServer} from 'node:http'
import {cloudTable} from './server.mjs'

const server=createServer((req,res)=>{
  res.writeHead(req.url==='/'?200:404,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'})
  res.end(req.url==='/'?'ManaTable · Сервер работает. Откройте приглашение в игре: Играть → По адресу.':'Not found')
})
cloudTable(server,process.env.ROOM_KEY)
server.listen(Number(process.env.PORT||10000),'0.0.0.0',()=>console.log('ManaTable ready'))
