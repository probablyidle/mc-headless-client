'use strict'

const path = require('node:path')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const readline = require('node:readline')

delete process.env.DEBUG
delete process.env.NODE_DEBUG
delete process.env.NODE_DEBUG_NATIVE
const MAX_PACKET = 8 * 1024 * 1024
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
  const args = ['-I', path.join(__dirname, 'cache.py'), operation]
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
    .slice(0, MAX_TEXT)
}

function packetSizeAllowed(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length <= MAX_PACKET
}

function textContent(value) {
  const raw = clean(value)
  try {
    const j = JSON.parse(raw)
    if (Array.isArray(j.rawtext)) {
      return clean(j.rawtext.slice(0, 64).map(x => clean(x?.text ?? x?.translate ?? '')).join(''))
    }
  } catch {}
  return raw
}

function validHost(host) {
  return typeof host === 'string' && /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/.test(host)
}
function payload(message, profile) {
  if (typeof message !== 'string' || !message.trim() || message.length > 512 || /[\r\n\u0000]/.test(message)) {
    throw new Error('Enter a single message or command (maximum 512 characters)')
  }
  if (message.startsWith('/')) {
    return ['command_request', {
      command: message,
      origin: { type: 'player', uuid: randomUUID(), request_id: '', player_entity_id: 0n },
      internal: false, version: 'latest'
    }]
  }
  return ['text', {
    needs_translation: false, category: 'authored', type: 'chat',
    source_name: profile?.name || 'Player', message, xuid: String(profile?.xuid ?? ''),
    platform_chat_id: '', has_filtered_message: false
  }]
}

const probe = async (host, port) => {
  const bedrock = require('bedrock-protocol')
  const { Versions } = require('bedrock-protocol/src/options')
  const ad = await bedrock.ping({ host, port, transport: 'raknet', timeout: 6000 })
  const version = Object.keys(Versions).find(v => Versions[v] === Number(ad.protocol))
  if (!version) throw new Error('Unsupported server protocol')
  // This build targets the tested 1.26.70 packet layout only.
  if (version !== '1.26.70') throw new Error('Server protocol changed; update MC Headless Client before connecting')
  return { version, protocol: Number(ad.protocol), motd: clean(ad.motd) }
}

// The protocol library reports both recoverable packet parse failures and
// fatal transport errors through the same event. Keep them distinct.
const failedPackets = new WeakMap()
const renderOnly = new Set([
  'add_player', 'add_entity', 'add_item_entity', 'remove_entity', 'move_entity',
  'move_entity_delta', 'set_entity_data', 'set_entity_motion', 'set_entity_link',
  'mob_equipment', 'mob_armor_equipment', 'level_chunk', 'subchunk',
  'update_subchunk_blocks', 'update_block', 'update_block_synced', 'block_entity_data',
  'level_sound_event', 'level_sound_event_old', 'level_sound_event_v2',
  'play_sound', 'stop_sound', 'spawn_particle_effect', 'level_event',
  'level_event_generic', 'animate', 'animate_entity', 'boss_event', 'set_title',
  'set_score', 'set_scoreboard_identity', 'set_display_objective',
  'server_script_debug_drawer',
  'available_commands', 'creative_content', 'crafting_data', 'inventory_content',
  'inventory_slot', 'player_list', 'camera_instruction', 'camera_presets'
])

function packetDiagnostic(parser, version) {
  const mappings = require('minecraft-data')('bedrock_' + version).protocol.types.mcpe_packet[1][0].type[1].mappings
  const original = parser.parsePacketBuffer.bind(parser)
  parser.parsePacketBuffer = function(buffer) {
    if (!packetSizeAllowed(buffer)) throw new RangeError('Packet exceeds size limit')
    try {
      return original(buffer)
    } catch (err) {
      let header = 0
      for (let i = 0; i < Math.min(buffer.length, 5); i++) {
        header |= (buffer[i] & 127) << (7 * i)
        if (!(buffer[i] & 128)) {
          const id = header & 1023
          if (err && typeof err === 'object') failedPackets.set(err, { id, name: mappings[id] || 'unknown' })
          break
        }
      }
      throw err
    }
  }
}

function diagnostic(err) {
  const kind = ['Error', 'TypeError', 'RangeError', 'PartialReadError', 'SyntaxError'].includes(err?.name) ? err.name : 'Protocol error'
  const packet = err && typeof err === 'object' ? failedPackets.get(err) : undefined
  // Stack location only, never arbitrary error messages, packet contents or tokens.
  const frames = String(err?.stack || '').split('\n').slice(1)
    .map(line => line.match(/(?:node_modules[\\/][a-zA-Z0-9_@.\\/-]+[\\/]|MC Headless Client[\\/])([a-zA-Z0-9_.-]+\.js):(\d+):(\d+)/))
    .filter(Boolean).slice(0, 3).map(m => m[1] + ':' + m[2])
  return kind + (packet ? ' in ' + packet.name + ' (packet ' + packet.id + ')' : '') + (frames.length ? ' at ' + frames.join(', ') : '')
}

function safeError(err) {
  const message = String(err?.message || '')
  if (/Encrypted cache/.test(message)) return 'Encrypted cache failed. Sign out and reconnect if needed.'
  if (/Unsupported server protocol|Server protocol changed/.test(message)) return 'Unsupported server protocol; update MC Headless Client before connecting.'
  if (/timed out|timeout|ETIMEDOUT/i.test(message)) return 'Network timeout'
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return 'Server address could not be resolved'
  return 'Connection failed. Check network, Microsoft/Xbox account permissions and server availability.'
}

// Inventory packets are parsed independently because the 2259 item descriptor
// changed and some implementations use different stack-ID discriminators.
const wireItem = Symbol('server item descriptor')
function wireReader(buffer) {
  let offset = 0
  const take = n => {
    if (!Number.isSafeInteger(n) || n < 0 || offset + n > buffer.length) throw new Error('Truncated inventory')
    const result = buffer.subarray(offset, offset + n); offset += n; return result
  }
  const u8 = () => take(1)[0]
  const bool = () => { const n = u8(); if (n > 1) throw new Error('Invalid boolean'); return !!n }
  const uint = () => {
    let n = 0, factor = 1
    for (let i = 0; i < 5; i++) {
      const b = u8(); n += (b & 127) * factor
      if (!(b & 128)) { if (n > 0xffffffff) throw new Error('Invalid varuint'); return n }
      factor *= 128
    }
    throw new Error('Invalid varuint')
  }
  return { take, u8, bool, uint, get offset() { return offset }, size: buffer.length }
}
function inventoryWire(buffer, variant) {
  const r = wireReader(buffer)
  const id = r.uint() & 1023
  if (id !== 49 && id !== 50) return null
  const windowId = r.uint()
  const window_id = ({0:'inventory',1:'first',100:'last',119:'offhand',120:'armor',121:'creative',122:'hotbar',123:'fixed_inventory',124:'ui'})[windowId] ?? windowId
  function container() {
    const id = r.u8()
    if (id > 71) throw new Error('Invalid container')
    return { container_id: id, dynamic_container_id: r.bool() ? r.take(4).readUInt32LE() : undefined }
  }
  function item() {
    const start = r.offset
    const network_id = r.take(2).readInt16LE()
    const count = r.take(2).readUInt16LE()
    const metadata = r.uint(), has_stack_id = r.bool()
    let stack_id, stack_id_variant
    if (has_stack_id) {
      if (variant) { stack_id_variant = r.uint(); if (stack_id_variant > 2) throw new Error('Unexpected stack discriminator') }
      const v = r.uint(); stack_id = (v >>> 1) ^ -(v & 1)
    }
    const block_runtime_id = r.uint()
    const len = r.uint()
    if (len > 1024 * 1024 || (network_id === 0 && count > 0)) throw new Error('Invalid item')
    const extraBuffer = r.take(len)
    let customName
    if (extraBuffer.length >= 4 && extraBuffer.length <= 65536) {
      const nbtSize = extraBuffer.readInt16LE(0)
      if (nbtSize === -1 && extraBuffer[2] === 1) {
        try { customName = require('prismarine-nbt').parseUncompressed(extraBuffer.subarray(3), 'little')?.value?.display?.value?.Name?.value } catch {}
      }
    }
    return { network_id, count, metadata, has_stack_id, stack_id, stack_id_variant, block_runtime_id,
      customName, [wireItem]: Buffer.from(buffer.subarray(start, r.offset)) }
  }
  let params
  if (id === 49) {
    const count = r.uint(); if (count > 512) throw new Error('Invalid inventory size')
    const input = Array.from({ length: count }, item)
    params = { window_id, input, container: container(), storage_item: item() }
  } else {
    const slot = r.uint(); if (slot > 4096) throw new Error('Invalid inventory slot')
    params = { window_id, slot, container: r.bool() ? container() : undefined, storage_item: r.bool() ? item() : undefined, item: item() }
  }
  if (r.offset !== r.size) throw new Error('Inventory packet has trailing bytes')
  return { data: { name: id === 49 ? 'inventory_content' : 'inventory_slot', params }, metadata: { size: buffer.length }, fullBuffer: buffer, buffer }
}

function installInventoryReader(parser) {
  const decode = parser.parsePacketBuffer.bind(parser)
  const modes = new Set()
  parser.parsePacketBuffer = buffer => {
    let id
    try { id = wireReader(buffer).uint() & 1023 } catch {}
    if (id === 49 || id === 50) {
      for (const variant of [true, false]) {
        try {
          const result = inventoryWire(buffer, variant)
          const items = id === 49 ? result.data.params.input : [result.data.params.item]
          // Announce the format only when a real ID was present.
          if (items.some(item => item.has_stack_id) && !modes.has(variant)) {
            modes.add(variant)
            emit('log', { text: 'Inventory wire format verified (' + (variant ? 'tagged' : 'direct') + ' stack IDs).' })
          }
          return result
        } catch {}
      }
      // Fall back to library decoding for diagnostics, but never reuse a
      // descriptor that could not be independently verified.
    }
    return decode(buffer)
  }
}
// Geyser's custom MobEquipment reader retains the v975 tagged descriptor.
// Ordinary v2168+ transactions use the installed direct-ID schema.
// Protocol 2259 also keeps the legacy array's presence boolean.
// Patch the installed schema in memory, not any dependency files.
function correctedCodec(version, tagged = true) {
  const { ProtoDefCompiler } = require('protodef').Compiler
  const { Serializer, FullPacketParser } = require('protodef')
  const protocol = require('minecraft-data')('bedrock_' + version).protocol
  const types = structuredClone(protocol.types)
  const fields = types.ItemV4[1]
  const stackIndex = fields.findIndex(f => f.name === 'stack_id')
  if (stackIndex < 0) throw new Error('Unsupported item schema')
  if (tagged) fields.splice(stackIndex, 0, {
    name: 'stack_id_variant',
    type: ['switch', { compareTo: 'has_stack_id', fields: { true: 'varint' }, default: 'void' }]
  })
  const compiler = new ProtoDefCompiler()
  compiler.addTypesToCompile(types)
  compiler.addTypes(require('bedrock-protocol/src/datatypes/compiler-minecraft'))
  const proto = compiler.compileProtoDefSync()
  return { serializer: new Serializer(proto, 'mcpe_packet'), deserializer: new FullPacketParser(proto, 'mcpe_packet') }
}

let client, spawned = false, stopping = false, timeout
function finish(reason, error = false) {
  if (stopping) return
  stopping = true
  spawned = false
  clearTimeout(timeout)
  emit('state', { status: 'Disconnected', reason, error })
  try { client?.close() } catch {}
  setTimeout(() => process.exit(error ? 1 : 0), 100)
}

async function start(host, port) {
  if (client || stopping) return
  if (!validHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) return finish('Invalid address or port', true)
  emit('state', { status: 'Checking server' })
  try {
    const info = await probe(host, port)
    if (stopping) return
    emit('log', { text: 'Server protocol ' + info.protocol + ' (' + info.version + ')' })
    emit('state', { status: 'Signing in' })
    const bedrock = require('bedrock-protocol')
    client = bedrock.createClient({
      host, port, username: 'bedrock-lite', offline: false,
      profilesFolder: encryptedCache, transport: 'raknet', skipPing: true,
      version: info.version, raknetBackend: 'raknet-native',
      followPort: false, viewDistance: 4, connectTimeout: 15000,
      onMsaCode(data) {
        const code = String(data.user_code ?? '')
        if (!/^[A-Z0-9-]{4,20}$/i.test(code)) return finish('Invalid Microsoft login response', true)
        // Only the user code is sent to the GUI. No device code, token or complete URL is exposed.
        emit('auth', { code })
      },
      conLog: () => {}
    })
    installInventoryReader(client.deserializer)
    packetDiagnostic(client.deserializer, info.version)
    // Library assigns its native close callback after authentication. Observe
    // the transport event itself without replacing the library's own handler.
    client.connection?.raknet?.on('disconnect', info => {
      const reason = String(info?.reason ?? '')
      const safe = /^[a-zA-Z0-9 _-]{1,80}$/.test(reason) ? reason : 'not reported'
      emit('log', { text: 'RakNet transport closed: ' + safe })
    })
    const warned = new Set()
    let connectedAt = 0
    const recentPackets = []
    client.on('packet', packet => {
      const name = packet?.data?.name ?? packet?.name
      if (typeof name !== 'string' || !/^[a-z0-9_]+$/.test(name)) return
      recentPackets.push({name, at: Date.now()})
      if (recentPackets.length > 10) recentPackets.shift()
    })
    timeout = setTimeout(() => finish('Sign-in or connection timed out', true), 12 * 60 * 1000)
    client.on('session', profile => {
      emit('log', { text: 'Microsoft authentication complete; opening RakNet connection.' })
      emit('state', { status: 'Connecting', player: clean(profile?.name), player_id: typeof profile?.xuid === 'string' ? profile.xuid : '' })
    })
    client.on('join', () => emit('log', { text: 'Bedrock login accepted; waiting for spawn.' }))
    client.on('spawn', () => {
      if (stopping) return
      clearTimeout(timeout)
      spawned = true
      connectedAt = Date.now()
      emit('state', { status: 'Connected', player: clean(client.profile?.name || client.username) })
    })
    client.on('text', packet => {
      if (['tip', 'popup', 'jukebox_popup'].includes(packet.type)) return
      let message = textContent(packet.message)
      if (Array.isArray(packet.parameters) && packet.parameters.length) message += ' ' + packet.parameters.slice(0, 32).map(clean).join(' ')
      const author = clean(packet.source_name)
      if (message) emit('chat', { text: author ? author + ': ' + message : message })
    })
    client.on('command_output', packet => {
      for (const row of (packet.output || []).slice(0, 64)) {
        const message = clean(row.raw_message || row.message_id)
        emit('chat', { text: message + (row.parameters?.length ? ' ' + row.parameters.slice(0, 32).map(clean).join(' ') : '') })
      }
    })
    client.on('packet_violation_warning', packet => {
      emit('log', { text: 'Server reported a protocol violation (packet ' + clean(packet.packet_id ?? packet.packet_type ?? 'unknown') + ').' })
    })
    client.on('transfer', packet => {
      emit('log', { text: 'Server requested a transfer to ' + clean(packet.server_address || packet.address || 'another server') + ':' + clean(packet.port || '') })
    })
    client.on('disconnect', packet => finish('Server disconnected: ' + clean(packet.message || packet.reason || 'No reason supplied')))
    client.on('close', () => {
      if (connectedAt && !stopping) {
        const now = Date.now()
        emit('log', { text: 'Connection lasted ' + ((now - connectedAt) / 1000).toFixed(1) + ' seconds.' })
        if (recentPackets.length) emit('log', { text: 'Last received packets: ' + recentPackets.map(p => p.name + ' (' + ((now - p.at) / 1000).toFixed(1) + 's ago)').join(', ') })
      }
      finish('Connection closed')
    })
    client.on('error', err => {
      const packet = err && typeof err === 'object' ? failedPackets.get(err) : undefined
      if (spawned && packet && renderOnly.has(packet.name)) {
        if (!warned.has(packet.name)) {
          warned.add(packet.name)
          emit('log', { text: 'Skipped unused client packet: ' + packet.name + ' (decode error).' })
        }
        return
      }
      emit('log', { text: 'Diagnostic: ' + diagnostic(err) })
      finish(spawned ? 'Protocol error after joining; see diagnostic above.' : safeError(err), true)
    })
  } catch (err) {
    finish(safeError(err), true)
  }
}

async function selfTest() {
  await require('./account-auth').selfTest()
  const assert = require('node:assert/strict')
  const bedrock = require('bedrock-protocol')
  assert.equal(typeof bedrock.createClient, 'function')
  const codec = correctedCodec('1.26.70')
  const serializer = codec.serializer
  for (const input of ['/list', 'hello']) {
    const [name, params] = payload(input, { name: 'Test', xuid: '0' })
    assert.ok(serializer.createPacketBuffer({ name, params }).length > 0)
  }
  // Verify both stack-ID wire formats without sending item actions.
  const sampleItem = { network_id: 1, count: 1, metadata: 0, has_stack_id: true,
    stack_id_variant: 0, stack_id: 1, block_runtime_id: 0,
    extra: { has_nbt: 'false', can_place_on: [], can_destroy: [] } }
  const equipmentBytes = serializer.createPacketBuffer({ name: 'mob_equipment',
    params: { runtime_entity_id: 1n, item: sampleItem, slot: 4, selected_slot: 4, window_id: 'inventory' } })
  const descriptor = equipmentBytes.subarray(2, -3)
  const empty = Buffer.from([0,0,0,0,0,0,0,0])
  const tagged = Buffer.concat([Buffer.from([49,0,1]), descriptor, Buffer.from([0,0]), empty])
  const verified = inventoryWire(tagged, true).data.params.input[0]
  assert.equal(verified.stack_id, 1)
  assert.deepEqual(verified[wireItem], descriptor)
  const directDescriptor = Buffer.concat([descriptor.subarray(0, 6), descriptor.subarray(7)])
  const direct = Buffer.concat([Buffer.from([49,0,1]), directDescriptor, Buffer.from([0,0]), empty])
  const directItem = inventoryWire(direct, false).data.params.input[0]
  assert.equal(directItem.stack_id, 1)
  assert.equal(directItem.stack_id_variant, undefined)
  const decoder = codec.deserializer
  packetDiagnostic(decoder, '1.26.70')
  try {
    decoder.parsePacketBuffer(Buffer.from([13]))
    assert.fail('Expected a truncated entity packet to fail decoding')
  } catch (err) {
    assert.equal(failedPackets.get(err)?.name, 'add_entity')
  }
  assert.throws(() => payload('bad\nmessage'))
  assert.equal(validHost('example.com'), true)
  assert.equal(validHost('https://example.com'), false)
  assert.equal(packetSizeAllowed(Buffer.alloc(MAX_PACKET)), true)
  assert.equal(packetSizeAllowed(Buffer.alloc(MAX_PACKET + 1)), false)
  assert.equal(clean('x'.repeat(10000)).length, MAX_TEXT)
  assert.equal(textContent(JSON.stringify({ rawtext: [{ text: 'hello' }, null] })), 'hello')
  const testId = 'mc-headless-client-test-' + randomUUID()
  const testCache = encryptedCache({ username: testId, cacheName: 'test' })
  try {
    await testCache.setCached({ sample: 'not a real token' })
    await testCache.setCachedPartial({ count: 2 })
    const reopened = encryptedCache({ username: testId, cacheName: 'test' })
    assert.deepEqual(await reopened.getCached(), { sample: 'not a real token', count: 2 })
  } finally {
    await testCache.reset()
  }
  emit('test', { text: 'Library, chat/command serialization, input validation and encrypted cache persistence passed.' })
}

if (process.argv[2] === '--sign-in') {
  const { Authflow, Titles } = require('prismarine-auth')
  require('./account-auth').runSignIn('bedrock', { Authflow, Titles, encryptedCache, emit, clean })
} else if (process.argv[2] === '--self-test') {
  selfTest().catch(err => { emit('test', { text: 'Self-test failed: ' + diagnostic(err) }); process.exitCode = 1 })
} else if (process.argv[2] === '--probe') {
  probe(process.argv[3] || '', Number(process.argv[4] || 19132))
    .then(info => { emit('test', { text: 'Server reachable', ...info }); process.exit(0) })
    .catch(error => { emit('test', { text: safeError(error) }); process.exit(1) })
} else if (process.argv[2] === '--clear-cache') {
  try { cacheCall('clear'); emit('test', { text: 'Login cleared' }) }
  catch { emit('test', { text: 'Could not clear login' }); process.exitCode = 1 }
} else {
  process.on('uncaughtException', () => finish('Unexpected protocol error', true))
  process.on('unhandledRejection', () => finish('Unexpected connection error', true))
  const rl = readline.createInterface({ input: process.stdin, terminal: false })
  rl.on('line', line => {
    if (line.length > 16384) return finish('Invalid local message size', true)
    try {
      const msg = JSON.parse(line)
      if (msg.type === 'connect') start(msg.host, msg.port)
      else if (msg.type === 'disconnect') finish('Disconnected by user')
      else if (msg.type === 'send' && spawned && client) {
        const [name, params] = payload(msg.text, client.profile)
        client.queue(name, params)
        if (name === 'command_request') emit('log', { text: '> ' + clean(msg.text) })
      }
    } catch { emit('log', { text: 'Message could not be sent.' }) }
  })
  rl.on('close', () => finish('Window closed'))
  emit('ready')
}
