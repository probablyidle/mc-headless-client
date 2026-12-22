'use strict'

const { randomUUID } = require('node:crypto')
const readline = require('node:readline')
const net = require('node:net')
const { emit, clean, encryptedCache, CONNECTION_TIMEOUT_MS } = require('../backend-common')

const mc = require('minecraft-protocol')
const mineflayer = require('mineflayer')
const nbt = require('prismarine-nbt')
const version = '26.1'
const host = 'play.craftedsurvival.net'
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
function normalized(value) {
  const small = 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡxʏᴢ'
  return Array.from(plain(value), c => {
    const i = small.indexOf(c)
    return i < 0 ? (c === 'ѕ' ? 's' : c.toLowerCase()) : 'abcdefghijklmnopqrstuvwxyz'[i]
  }).join('').replace(/[^a-z0-9]/g, '')
}
function selector(b, schedule=setTimeout) {
  let opened = false, clicked = false, selectorWindow = null, windowStates = new Map()
  let ready = false, stopped = false, tries = 0
  function discover() {
    if (stopped || opened || !ready) return
    const item = b.inventory?.slots[40]
    if (item?.name === 'nether_star') {
      opened = true
      b.setQuickBarSlot(4)
      log('Opening server selector...')
      schedule(() => { if (!stopped && b.inventory?.slots[40]?.name === 'nether_star') b.activateItem() }, 800)
    } else if (++tries < 15) schedule(discover, 1000)
    else log('No hub selector found; staying on the current server.')
  }
  function select(w) {
    if (stopped || clicked || !opened || b.currentWindow !== w) return
    const candidates = w.slots.slice(0, w.inventoryStart).map((item,slot)=>({item,slot})).filter(({item})=>item && normalized(item.customName)==='redsmp')
    if (candidates.length !== 1 || w.selectedItem || !windowStates.has(w.id)) return
    clicked = true
    // Server-authoritative click: send real window/state/slot; no speculative
    // component hashes or cursor contents. The server can resynchronize inventory.
    const slot = candidates[0].slot
    b._client.write('window_click', {windowId:w.id,stateId:windowStates.get(w.id),slot,mouseButton:0,mode:0,changedSlots:[],cursorItem:null})
    log('Selected RedSMP; waiting for transfer.')
  }
  b._client.on('window_items', p => { windowStates.set(p.windowId,p.stateId); if (selectorWindow) schedule(()=>select(selectorWindow),350) })
  b._client.on('set_slot', p => { if(p.windowId>=0) windowStates.set(p.windowId,p.stateId); if(selectorWindow) schedule(()=>select(selectorWindow),350) })
  b.on('windowOpen', w => { if (!opened || clicked || stopped) return; selectorWindow=w; log('Server opened an inventory menu.'); schedule(()=>select(w),600) })
  b.on('spawn', () => { if(!ready){ready=true;schedule(discover, 1800)} })
  b.on('end',()=>{stopped=true})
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
const { chooseSrv, parseAddress, resolveRoute: genericRoute } = require('./route')

async function craftedFallback(hostname) {
  if (hostname !== host) return null
  const srvName = '_minecraft._tcp.' + hostname
  // Android's bundled Node may not have access to a working system DNS
  // resolver for SRV records. HTTPS fallback queries only the public hostname;
  // no login, player name, chat, or account data is sent to the DNS service.
  try {
    const response=await fetch('https://dns.google/resolve?name='+encodeURIComponent(srvName)+'&type=SRV',{signal:AbortSignal.timeout(6000),redirect:'error'})
    if(response.ok) {
      const data=await response.json()
      const rows=(data.Answer||[]).filter(a=>a.type===33 && a.name.toLowerCase().replace(/\.$/,'')===srvName)
        .map(a=>{const [priority,weight,port,name]=a.data.trim().split(/\s+/);return {priority:Number(priority),weight:Number(weight),port:Number(port),name}})
      const routed=chooseSrv(rows)
      if(routed) return {...routed,source:'HTTPS DNS SRV'}
    }
  } catch {}
  // Publicly advertised Java endpoint, not an internal backend or a port scan.
  return {name:host,port:25505,source:'published Java endpoint'}
}
async function resolveRoute(hostname, explicitPort) {
  return genericRoute(hostname, explicitPort, { fallback: craftedFallback })
}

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
  if(parsed.hostname === host) selector(bot)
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
 assert.ok(registry.itemsByName.nether_star)
 const serializers=mc.createSerializer({state:'play',isServer:false,version})
 assert.ok(serializers.createPacketBuffer({name:'window_click',params:{windowId:1,stateId:2,slot:13,mouseButton:0,mode:0,changedSlots:[],cursorItem:null}}).length)
 assert.equal(normalized('ʀᴇᴅ ѕᴍᴘ'),'redsmp')
 assert.equal(plain({translate:'disconnect.required_pack'}),'disconnect.required_pack')
 assert.equal(plain({translate:'x',fallback:'Hello %s',with:[{text:'world'}]}),'Hello world')
 assert.deepEqual(chooseSrv([{name:'invalid!',port:25565,priority:0},{name:'proxy.example.com.',port:25505,priority:0,weight:1},{name:'other.example.com',port:25565,priority:5,weight:1}]),{name:'proxy.example.com',port:25505})
 assert.equal(chooseSrv([]),null)
 assert.deepEqual(parseAddress('play.craftedsurvival.net:25505'),{hostname:host,port:25505})
 assert.equal(parseAddress('a:99999'),null)
 assert.deepEqual(await resolveRoute(host,25505),{name:host,port:25505,source:'entered address'})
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
