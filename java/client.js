'use strict'

const { randomUUID } = require('node:crypto')
const readline = require('node:readline')
const net = require('node:net')
const { emit, clean, encryptedCache, CONNECTION_TIMEOUT_MS } = require('../backend-common')

const mc = require('minecraft-protocol')
const mineflayer = require('mineflayer')
const nbt = require('prismarine-nbt')
const version = '26.1'
let bot, spawned = false, ending = false, started = false, timeout
const log = text => emit('log', {text: clean(text)})
function plain(value) {
  if (value == null) return ''
  if (typeof value === 'string') {
    try { const json = JSON.parse(value); return typeof json === 'string' ? json : plain(json) } catch { return clean(value) }
  }
  if (Array.isArray(value)) return value.map(plain).join('')
  if (value.type && 'value' in value) {
    try { return plain(nbt.simplify(value)) } catch {}
  }
  if (typeof value === 'object') {
    let base=plain(value.text)
    if(value.translate){
      const key=String(value.translate)
      const args=Array.isArray(value.with)?value.with.map(plain):[]
      const template=bot?.registry?.language?.[key] || value.fallback || key
      let index=0
      base=String(template).replace(/%(?:(\d+)\$)?s|%%/g,(match,pos)=>match==='%%'?'%':(args[pos?Number(pos)-1:index++]??match))
      if(template===key && args.length)base+=': '+args.join(' ')
    }
    return base+plain(value.extra)
  }
  return clean(value)
}
function finish(reason, error = false) {
  if (ending) return
  ending=true; spawned=false
  clearTimeout(timeout)
  emit('state',{status:'Disconnected',reason:clean(reason),error})
  try { bot?.end('Disconnected') } catch {}
  setTimeout(()=>process.exit(error ? 1 : 0),250)
}
// Minecraft SRV records identify the public proxy. Keep the advertised hostname
// in the Minecraft handshake even when DNS points at a different socket target.
const { chooseSrv, parseAddress, resolveRoute } = require('./route')

function ignoreResourcePack(client, packet) {
  if (typeof packet.uuid !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(packet.uuid)) return false
  // Headless clients have no renderer or resource reload. Acknowledge the pack without downloading it.
  client.write('resource_pack_receive', { uuid: packet.uuid, result: 3 })
  client.write('resource_pack_receive', { uuid: packet.uuid, result: 0 })
  return true
}

async function start(address) {
  if(started || ending) return
  started=true
  const parsed=parseAddress(address)
  if(!parsed) return finish('Invalid server address.', true)
  timeout = setTimeout(() => finish('Sign-in or connection timed out.', true), CONNECTION_TIMEOUT_MS)
  emit('state',{status:'Connecting'})
  log('Java protocol 26.1 (775).')
  const route=await resolveRoute(parsed.hostname,parsed.port)
  if(ending) return
  log('Java route: '+route.source+' · '+route.name+':'+route.port)
  bot=mineflayer.createBot({host:parsed.hostname,port:route.port,version,
    connect(client){client.setSocket(net.connect(route.port,route.name))},username:'java-lite-local',auth:'microsoft',profilesFolder:encryptedCache,
    physicsEnabled:false,respawn:false,viewDistance:'tiny',plugins:{resource_pack:false},hideErrors:true,logErrors:false,
    onMsaCode(data){const code=data.user_code; if(typeof code==='string') emit('auth',{code}); log('Complete Microsoft sign-in in your browser.') }})
  bot._client.on('add_resource_pack', packet => {
    if (ignoreResourcePack(bot._client, packet)) log('Server resource pack ignored (headless mode).')
  })
  bot._client.on('session',session=>{emit('state',{status:'Connecting',player:clean(session?.selectedProfile?.name),player_id:session?.selectedProfile?.id});log('Microsoft authentication complete.')})
  bot.on('spawn',()=>{ if(!spawned && !ending){clearTimeout(timeout);spawned=true;emit('state',{status:'Connected',player:clean(bot.username)});log('Connected.')} })
  bot.on('messagestr', msg => emit('chat', { text: clean(msg) }))
  bot.on('kicked',reason=>{log('Server: '+(plain(reason)||'Connection rejected (empty reason).'));finish('Connection rejected by server.', true)})
  bot.on('error',err=>{log('Connection error'+(err?.code && /^[A-Z0-9_]+$/.test(err.code)?': '+err.code:'.'));finish('Connection failed.', true)})
  bot.on('end',()=>finish('Connection closed.', !spawned))
}
async function selfTest(){
  await require('../account-auth').selfTest()
 const assert=require('node:assert/strict')
 const uuid='12345678-1234-1234-1234-123456789abc'
 const replies=[]
 const fake={write:(name,payload)=>replies.push({name,payload})}
 assert.equal(ignoreResourcePack(fake,{uuid}),true)
 assert.deepEqual(replies,[
   {name:'resource_pack_receive',payload:{uuid,result:3}},
   {name:'resource_pack_receive',payload:{uuid,result:0}}
 ])
 assert.equal(ignoreResourcePack(fake,{uuid:'bad'}),false)
 assert.equal(replies.length,2)
 const registry=require('prismarine-registry')(version)
 assert.equal(registry.version.version,775)
 assert.equal(plain({translate:'disconnect.required_pack'}),'disconnect.required_pack')
 assert.equal(plain({translate:'x',fallback:'Hello %s',with:[{text:'world'}]}),'Hello world')
 assert.deepEqual(chooseSrv([{name:'invalid!',port:25565,priority:0},{name:'proxy.example.com.',port:25505,priority:0,weight:1},{name:'other.example.com',port:25565,priority:5,weight:1}]),{name:'proxy.example.com',port:25505})
 assert.equal(chooseSrv([]),null)
 assert.deepEqual(parseAddress('example.com:25505'),{hostname:'example.com',port:25505})
 assert.equal(parseAddress('a:99999'),null)
 assert.deepEqual(await resolveRoute('example.com',25505),{name:'example.com',port:25505,source:'entered address'})
 const cache=encryptedCache({username:'mc-headless-test-'+randomUUID(),cacheName:'test'})
 try { await cache.setCached({a:1}); await cache.setCachedPartial({b:2}); assert.deepEqual(await cache.getCached(),{a:1,b:2}) } finally { await cache.reset() }
 emit('test',{text:'Java protocol serialization and cache tests passed.'})
}
if (process.argv[2] === '--sign-in') {
  const { Authflow, Titles } = require('prismarine-auth')
  require('../account-auth').runSignIn('java', { Authflow, Titles, encryptedCache, emit, clean })
} else if(process.argv[2]==='--self-test') selfTest().catch(e=>{emit('test',{text:'Self-test failed: '+clean(e.message)});process.exitCode=1})
else {
 process.on('uncaughtException',()=>finish('Unexpected protocol error.', true))
 process.on('unhandledRejection',()=>finish('Unexpected connection error.', true))
 const rl=readline.createInterface({input:process.stdin,terminal:false})
 rl.on('line',line=>{
  if(line.length > 16384) return finish('Invalid local message size.', true)
  try {
   const msg=JSON.parse(line)
   if(msg.type==='connect') {
     if(typeof msg.host !== 'string' || (msg.port !== null && (!Number.isInteger(msg.port) || msg.port<1 || msg.port>65535))) return finish('Invalid server address.', true)
     start(msg.host+(msg.port===null?'':':'+msg.port)).catch(()=>finish('Connection setup failed.', true))
   }
   else if(msg.type==='disconnect') finish('Disconnected by user.')
   else if(msg.type==='send' && spawned && bot && typeof msg.text==='string' && msg.text.trim() && msg.text.length<=256 && !/[\r\n\u0000]/.test(msg.text)){bot.chat(msg.text);if(msg.text.startsWith('/')) log('> '+msg.text)}
  } catch { log('Message could not be sent.') }
 })
 rl.on('close',()=>finish('Disconnected.'))
 emit('ready')
}
