'use strict'

const path = require('node:path')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const readline = require('node:readline')
const dns = require('node:dns').promises
const net = require('node:net')

delete process.env.DEBUG
delete process.env.NODE_DEBUG
delete process.env.NODE_DEBUG_NATIVE
const MAX_TEXT = 4000
const MAX_EVENTS_PER_SECOND = 80
let eventWindow = 0, eventCount = 0, droppedEvents = 0, blockedOutput = false
function emit(type, data = {}) {
  const noisy = type === 'chat' || type === 'log'
  if (noisy) {
    const now = Date.now()
    if (now - eventWindow >= 1000) {
      eventWindow = now
      eventCount = 0
      if (droppedEvents && !blockedOutput) {
        process.stdout.write(JSON.stringify({ type: 'log', text: 'Some messages were omitted due to high traffic.' }) + '\n')
        droppedEvents = 0
      }
    }
    if (blockedOutput || ++eventCount > MAX_EVENTS_PER_SECOND) {
      droppedEvents = Math.min(droppedEvents + 1, 1000000)
      return
    }
  }
  if (typeof data.text === 'string') data = { ...data, text: clean(data.text) }
  if (!process.stdout.write(JSON.stringify({ type, ...data }) + '\n')) blockedOutput = true
}
process.stdout.on('drain', () => { blockedOutput = false })

// Library diagnostics can include sensitive session information. Only emit explicitly
// selected fields via the local process pipe; never print/debug a full packet or token.
console.log = console.info = console.warn = console.error = console.debug = () => {}

function pythonExecutable() {
  const configured = process.env.BEDROCK_LITE_PYTHON
  const candidates = configured ? [configured] : (process.env.PATH || '').split(path.delimiter)
    .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'python.exe'))
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || path.basename(candidate).toLowerCase() !== 'python.exe') continue
    try {
      const resolved = fs.realpathSync(candidate)
      const relative = path.relative(__dirname, resolved)
      if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) continue
      if (fs.statSync(resolved).isFile()) return resolved
    } catch {}
  }
  throw new Error('Encrypted cache Python executable not found')
}

function cacheCall(operation, key, value) {
  const args = ['-I', path.join(__dirname, '..', 'cache.py'), operation]
  if (key !== undefined) args.push(key)
  const result = spawnSync(pythonExecutable(), args, {
    input: value === undefined ? undefined : JSON.stringify(value),
    encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 15000
  })
  if (result.error || result.status !== 0) throw new Error('Encrypted cache operation failed')
  return result.stdout
}

function encryptedCache({ username, cacheName }) {
  const key = username + ':' + cacheName
  let current
  function get() {
    if (current === undefined) current = JSON.parse(cacheCall('get', key))
    return current
  }
  function set(value) {
    cacheCall('set', key, value)
    current = value
  }
  return {
    async getCached() { return get() },
    async setCached(value) { set(value) },
    async setCachedPartial(value) { set({ ...get(), ...value }) },
    async reset() { cacheCall('reset', key); current = {} }
  }
}

function clean(value) {
  return String(value ?? '').replace(/§[0-9a-fk-or]/gi, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .slice(0, 4000)
}

const mc = require('minecraft-protocol')
const mineflayer = require('mineflayer')
const nbt = require('prismarine-nbt')
const version = '26.1'
const host = 'play.craftedsurvival.net'
let bot, spawned = false, ending = false, started = false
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
function finish(reason) {
  if (ending) return
  ending=true; spawned=false
  emit('state',{status:'Disconnected',reason:clean(reason)})
  try { bot?.end('Disconnected') } catch {}
  setTimeout(()=>process.exit(0),250)
}
// Minecraft SRV records identify the public proxy. Keep the advertised hostname
// in the Minecraft handshake even when DNS points at a different socket target.
function chooseSrv(records) {
  const valid = records.filter(r => typeof r.name === 'string' &&
    /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(r.name.replace(/\.$/,'')) &&
    Number.isInteger(r.port) && r.port > 0 && r.port <= 65535 &&
    Number.isInteger(r.priority) && r.priority >= 0)
  if (!valid.length) return null
  const priority = Math.min(...valid.map(r=>r.priority))
  const group = valid.filter(r=>r.priority===priority)
  const weight = group.reduce((n,r)=>n+Math.max(0,r.weight||0),0)
  let pick=weight ? Math.random()*weight : 0
  const selected= group.find(r=>{pick-=Math.max(0,r.weight||0);return pick<0}) || group[0]
  return {name:selected.name.replace(/\.$/,''),port:selected.port}
}
async function resolveRoute(hostname, explicitPort) {
  if(explicitPort) return {name:hostname,port:explicitPort,source:"entered address"}
  if(net.isIP(hostname)) return {name:hostname,port:25565,source:"entered address"}
  const srvName="_minecraft._tcp."+hostname
  const resolver = new dns.Resolver({timeout:2500,tries:1})
  try {
    const routed=chooseSrv(await resolver.resolveSrv(srvName))
    if(routed) return {...routed,source:'DNS SRV'}
  } catch {}
  if(hostname!==host) return {name:hostname,port:25565,source:"default Java endpoint"}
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
function parseAddress(address) {
  if(typeof address!=='string') return null
  const match=/^([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::([0-9]{1,5}))?$/i.exec(address.trim())
  if(!match) return null
  const port=match[2]===undefined?null:Number(match[2])
  if(port!==null && (port<1||port>65535)) return null
  return {hostname:match[1].toLowerCase(),port}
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
  if(!parsed) return finish('Invalid server address.')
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
  bot.on('spawn',()=>{ if(!spawned){spawned=true;emit('state',{status:'Connected',player:clean(bot.username)});log('Connected.')} })
  bot.on('messagestr', msg => emit('chat', { text: clean(msg) }))
  bot.on('kicked',reason=>log('Server: '+(plain(reason)||'Connection rejected (empty reason).')))
  bot.on('error',err=>{log('Connection error'+(err?.code && /^[A-Z0-9_]+$/.test(err.code)?': '+err.code:'.'));finish('Connection failed.')})
  bot.on('end',()=>finish('Connection closed.'))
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
 process.on('uncaughtException',()=>finish('Unexpected protocol error.'))
 process.on('unhandledRejection',()=>finish('Unexpected connection error.'))
 const rl=readline.createInterface({input:process.stdin,terminal:false})
 rl.on('line',line=>{
  if(line.length > 16384) return finish('Invalid local message size.')
  try {
   const msg=JSON.parse(line)
   if(msg.type==='connect') {
     if(typeof msg.host !== 'string' || (msg.port !== null && (!Number.isInteger(msg.port) || msg.port<1 || msg.port>65535))) return finish('Invalid server address.')
     start(msg.host+(msg.port===null?'':':'+msg.port)).catch(()=>finish('Connection setup failed.'))
   }
   else if(msg.type==='disconnect') finish('Disconnected by user.')
   else if(msg.type==='send' && spawned && bot && typeof msg.text==='string' && msg.text.trim() && msg.text.length<=256 && !/[\r\n\u0000]/.test(msg.text)){bot.chat(msg.text);if(msg.text.startsWith('/')) log('> '+msg.text)}
  } catch { log('Message could not be sent.') }
 })
 rl.on('close',()=>finish('Disconnected.'))
 emit('ready')
}
