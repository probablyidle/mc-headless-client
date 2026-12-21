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

// Hub selector: the GUI can use the actual server-supplied middle hotbar item,
// then choose a server-provided simple form button or chest slot.
// Inventory packets are parsed independently because the 2259 item descriptor
// changed and some implementations use different stack-ID discriminators.
// Preserve the exact item bytes from the server for ordinary selector use.
const wireItem = Symbol('server item descriptor')
function vu(value) {
  let n = BigInt(value)
  if (n < 0n) throw new Error('Invalid unsigned integer')
  const out = []
  do { const b = Number(n & 127n); n >>= 7n; out.push(b | (n ? 128 : 0)) } while (n)
  return Buffer.from(out)
}
function zi(value) { const n = BigInt(value); return vu((n << 1n) ^ (n >> 63n)) }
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
function rawSelectorPayload(slot, item, position, runtime) {
  const bytes = item[wireItem]
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Unverified item descriptor')
  // Geyser's custom MobEquipment reader uses the older tagged IDs.
  // Its regular v2168+ codec helper uses direct IDs in transactions.
  let equipmentItem = bytes, transactionItem = bytes
  if (item.has_stack_id) {
    const reader = wireReader(bytes)
    reader.take(4)
    reader.uint()
    if (!reader.bool()) throw new Error('Inconsistent item descriptor')
    const offset = reader.offset
    if (item.stack_id_variant === undefined) {
      equipmentItem = Buffer.concat([bytes.subarray(0, offset), vu(0), bytes.subarray(offset)])
    } else {
      reader.uint()
      transactionItem = Buffer.concat([bytes.subarray(0, offset), bytes.subarray(reader.offset)])
    }
  }
  const xyz = Buffer.alloc(12)
  for (const [i, axis] of ['x','y','z'].entries()) {
    if (!Number.isFinite(position[axis])) throw new Error('Invalid player position')
    xyz.writeFloatLE(position[axis], i * 4)
  }
  const equipment = Buffer.concat([vu(31), vu(runtime), equipmentItem, Buffer.from([slot, slot, 0])])
  const use = Buffer.concat([
    vu(30), zi(0), Buffer.from([0]), vu(2), vu(0), zi(1), Buffer.from([1]),
    zi(0), zi(0), zi(0), Buffer.from([0]), zi(slot), Buffer.from([0]),
    transactionItem, xyz, Buffer.alloc(12), vu(0), Buffer.from([1, 0])
  ])
  return [equipment, use]
}

function useItemPayload(slot, item, position, runtime) {
  item = { ...item, ...(item.has_stack_id ? { stack_id_variant: 0 } : {}) }
  const zero = { x: 0, y: 0, z: 0 }
  return [
    ['mob_equipment', { runtime_entity_id: runtime, item, slot, selected_slot: slot, window_id: 'inventory' }],
    ['inventory_transaction', { transaction: {
      legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [],
      transaction_data: { action_type: 'click_air', trigger_type: 'player_input',
        block_position: zero, face: 0, hotbar_slot: slot, hand: 'main_hand',
        held_item: item, player_pos: position, click_pos: zero, block_runtime_id: 0,
        client_prediction: 'success', client_cooldown_state: 'off' }
    } }]
  ]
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

function encodeItemUse(serializer, params) {
  const bytes = serializer.createPacketBuffer({ name: 'inventory_transaction', params })
  // Verify the no-legacy-request discriminator and its presence boolean.
  const prefix = Buffer.from([30, 0, 0, 2, 0])
  if (!bytes.subarray(0, prefix.length).equals(prefix)) throw new Error('Unexpected inventory transaction encoding')
  return bytes
}

function takePayload(id, index, item, slotType) {
  return { requests: [{ request_id: id, custom_names: [], cause: 'chat_public',
    actions: [{ type_id: 'take', legacy_type_id: 0, count: Math.min(64, item.count),
      source: { slot_type: slotType, slot: index, stack_id: item.stack_id },
      destination: { slot_type: { container_id: 'cursor' }, slot: 0, stack_id: 0 } }]
  }] }
}
function formPayload(id, index) {
  return { form_id: id, has_response_data: index !== null,
    ...(index === null ? { has_cancel_reason: true, cancel_reason: 'closed' }
      : { data: JSON.stringify(index), has_cancel_reason: false }) }
}
function redSmpChoice(choices) {
  const glyphs = { 'ʀ':'r', 'ᴇ':'e', 'ᴅ':'d', 'ѕ':'s', 'ꜱ':'s', 'ᴍ':'m', 'ᴘ':'p' }
  const matches = choices.filter(row => clean(row.label).normalize('NFKC').toLowerCase()
    .replace(/[ʀᴇᴅѕꜱᴍᴘ]/g, glyph => glyphs[glyph])
    .replace(/\s+/g, '') === 'redsmp')
  return matches.length === 1 ? matches[0] : undefined
}

function setupSelector(c, version, { enabled = false, schedule = setTimeout, active = () => spawned && !stopping } = {}) {
  let inventory = [], runtime, position, window = null, menu = null, pendingUntil = 0, requestId = -1, cursor = null
  let started = false, selectionTimer = false
  const names = new Map()
  const data = require('minecraft-data')('bedrock_' + version)
  const isInventory = id => id === 'inventory' || id === 0 || id === 'hotbar' || id === 122
  const isUI = id => id === 'ui' || id === 124
  const name = item => {
    const custom = item?.customName || item?.extra?.nbt?.nbt?.value?.display?.value?.Name?.value
    return clean(typeof custom === 'string' ? custom : names.get(item?.network_id) || data.items?.[item?.network_id]?.name || 'Item ' + item?.network_id)
  }
  const clear = () => {
    menu = null; pendingUntil = 0
  }
  const publishChest = () => {
    if (!window?.items || Date.now() > pendingUntil || window.type !== 'container') return
    const rows = window.items.flatMap((item, i) => item && item.network_id && item.count
      ? [{ index: i, label: name(item) }] : [])
    menu = { type: 'chest', id: window.id, choices: rows }
    tryChoose()
  }
  c.on('item_registry', p => {
    for (const item of (p.itemstates || []).slice(0, 16384)) {
      if (names.size >= 16384) break
      names.set(item.runtime_id, clean(item.name))
    }
  })
  c.on('start_game', p => {
    runtime = p.runtime_entity_id
    position = p.player_position
    inventory = []; window = null; cursor = null
    clear()
  })
  c.on('move_player', p => {
    if (String(p.runtime_id) === String(runtime)) position = p.position
  })
  c.on('change_dimension', p => { position = p.position; window = null; cursor = null; clear() })
  c.on('respawn', p => { if (String(p.runtime_entity_id) === String(runtime)) position = p.position })
  c.on('inventory_content', p => {
    if (isInventory(p.window_id)) inventory = (p.input || []).slice(0, 512)
    else if (isUI(p.window_id)) cursor = (p.input || [])[0]
    else if (window && p.window_id === window.id) {
      window.items = (p.input || []).slice(0, 512)
      window.container = p.container
      publishChest()
    }
  })
  c.on('inventory_slot', p => {
    if (!Number.isInteger(p.slot) || p.slot < 0 || p.slot >= 512) return
    if (isInventory(p.window_id)) inventory[p.slot] = p.item
    else if (isUI(p.window_id) && p.slot === 0) cursor = p.item
    else if (window && p.window_id === window.id && window.items) {
      window.items[p.slot] = p.item
      publishChest()
    }
  })
  c.on('container_open', p => {
    if (Date.now() <= pendingUntil) {
      window = { id: p.window_id, type: p.window_type, items: null }
      emit('log', { text: 'Server opened an inventory menu.' })
      if (p.window_type !== 'container') emit('log', { text: 'Menu type not yet supported: ' + clean(p.window_type) })
    }
  })
  c.on('container_close', p => {
    if (window && p.window_id === window.id) { window = null; clear() }
  })
  c.on('modal_form_request', p => {
    if (Date.now() > pendingUntil) return
    try {
      if (typeof p.data !== 'string' || p.data.length > 128 * 1024) throw new Error('Form exceeds size limit')
      const form = JSON.parse(p.data)
      if (form.type !== 'form' || !Array.isArray(form.buttons)) {
        emit('log', { text: 'Unsupported server form type.' }); return
      }
      menu = { type: 'form', id: p.form_id, choices: form.buttons.slice(0, 60).map((b, index) => ({ index, label: clean(b.text) })) }
      tryChoose()
    } catch { emit('log', { text: 'Server form could not be read.' }) }
  })
  c.on('item_stack_response', p => {
    for (const result of p.responses || []) {
      if (result.request_id === requestId + 2 && result.status !== 'ok') emit('log', { text: 'Server rejected the menu click.' })
    }
  })
  function readyItem() {
    const item = inventory[4]
    if (!item?.network_id || !item.count || !item[wireItem] || !position || runtime == null) return
    const registryName = names.get(item.network_id) || data.items?.[item.network_id]?.name || ''
    if (/nether_star/i.test(registryName) || /selector|server|nether star/i.test(name(item))) return item
  }
  function use(item) {
    pendingUntil = Date.now() + 25000
    window = null; menu = null
    const [equipment, encodedUse] = rawSelectorPayload(4, item, position, runtime)
    c.sendBuffer(equipment)
    emit('log', { text: 'Opening server selector...' })
    schedule(() => {
      if (!active() || !pendingUntil || Date.now() > pendingUntil) return
      c.sendBuffer(encodedUse)
    }, 1500)
    schedule(() => {
      if (pendingUntil && Date.now() >= pendingUntil) {
        clear(); emit('log', { text: 'Could not find a unique RedSMP option; no menu item selected.' })
      }
    }, 25500)
  }
  function tryChoose() {
    if (!enabled || !active() || !pendingUntil || selectionTimer || !redSmpChoice(menu?.choices || [])) return
    selectionTimer = true
    schedule(() => {
      selectionTimer = false
      if (!active() || !pendingUntil || Date.now() > pendingUntil || !menu) return
      const row = redSmpChoice(menu.choices)
      if (!row) return
      if (menu.type === 'form') {
        c.queue('modal_form_response', formPayload(menu.id, row.index))
      } else {
        const item = window?.items?.[row.index]
        if (!item?.count || !item.has_stack_id || !Number.isInteger(item.stack_id) || !item[wireItem]) {
          emit('log', { text: 'RedSMP slot could not be verified; not clicking.' }); clear(); return
        }
        if (cursor?.network_id && cursor?.count) {
          emit('log', { text: 'RedSMP selection cancelled: cursor already holds an item.' }); clear(); return
        }
        c.queue('item_stack_request', takePayload(requestId, row.index, item, { container_id: 'container' }))
        requestId -= 2
      }
      emit('log', { text: 'Selected ' + row.label })
      clear()
    }, 350)
  }
  return {
    beginAuto() {
      if (!enabled || started) return
      started = true
      const deadline = Date.now() + 15000
      function check() {
        if (!active()) return
        const item = readyItem()
        if (item) return use(item)
        if (Date.now() < deadline) schedule(check, 300)
        else emit('log', { text: 'Hub selector not found. RedSMP was not selected.' })
      }
      schedule(check, 2000)
    }
  }
}

let client, selector, spawned = false, stopping = false, timeout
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
    selector = setupSelector(client, info.version, { enabled: host.toLowerCase() === 'play.craftedsurvival.net' })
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
      selector.beginAuto()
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
  const transactionCodec = correctedCodec('1.26.70', false)
  const serializer = codec.serializer
  for (const input of ['/list', 'hello']) {
    const [name, params] = payload(input, { name: 'Test', xuid: '0' })
    assert.ok(serializer.createPacketBuffer({ name, params }).length > 0)
  }
  const sampleItem = { network_id: 1, count: 1, metadata: 0, has_stack_id: true, stack_id: 1,
    block_runtime_id: 0, extra: { has_nbt: 'false', can_place_on: [], can_destroy: [] } }
  for (const [name, params] of useItemPayload(4, sampleItem, { x: 1, y: 2, z: 3 }, 1n)) {
    assert.ok(serializer.createPacketBuffer({ name, params }).length > 0)
    if (name === 'inventory_transaction') {
      assert.deepEqual([...encodeItemUse(serializer, params).subarray(0, 6)], [30, 0, 0, 2, 0, 2])
    }
  }
  assert.ok(serializer.createPacketBuffer({ name: 'item_stack_request', params: takePayload(-1, 4, sampleItem, { container_id: 'container' }) }).length > 0)
  assert.ok(serializer.createPacketBuffer({ name: 'modal_form_response', params: formPayload(1, 0) }).length > 0)
  const equipment = useItemPayload(4, sampleItem, { x: 1, y: 2, z: 3 }, 1n)[0]
  const equipmentBytes = serializer.createPacketBuffer({ name: equipment[0], params: equipment[1] })
  // header 31, runtime 1, item ID 1 le16, count 1 le16, damage 0,
  // hasNetId true, discriminator 0, stack ID 1 zigzag (2).
  assert.deepEqual([...equipmentBytes.subarray(0, 10)], [31, 1, 1, 0, 1, 0, 0, 1, 0, 2])
  const descriptor = equipmentBytes.subarray(2, -3)
  const empty = Buffer.from([0,0,0,0,0,0,0,0])
  const inv = Buffer.concat([Buffer.from([49,0,1]), descriptor, Buffer.from([0,0]), empty])
  const verified = inventoryWire(inv, true).data.params.input[0]
  assert.equal(verified.stack_id, 1)
  assert.deepEqual(verified[wireItem], descriptor)
  const [rawEquip, rawUse] = rawSelectorPayload(4, verified, { x: 1, y: 2, z: 3 }, 1n)
  assert.deepEqual(rawEquip, equipmentBytes)
  // Direct clientbound IDs must become tagged serverbound IDs.
  const directDescriptor = Buffer.concat([descriptor.subarray(0, 6), descriptor.subarray(7)])
  const directInv = Buffer.concat([Buffer.from([49,0,1]), directDescriptor, Buffer.from([0,0]), empty])
  const directItem = inventoryWire(directInv, false).data.params.input[0]
  assert.equal(directItem.stack_id, 1)
  assert.equal(directItem.stack_id_variant, undefined)
  const [directEquip, directUse] = rawSelectorPayload(4, directItem, { x: 1, y: 2, z: 3 }, 1n)
  assert.deepEqual(directEquip, rawEquip)
  assert.deepEqual(directUse, rawUse)
  assert.deepEqual(rawUse, encodeItemUse(transactionCodec.serializer, useItemPayload(4, sampleItem, {x:1,y:2,z:3}, 1n)[1][1]))
  const transaction = transactionCodec.deserializer.parsePacketBuffer(rawUse).data.params.transaction
  assert.equal(transaction.transaction_data.held_item.stack_id, 1)
  assert.equal(transaction.transaction_data.hotbar_slot, 4)
  assert.equal(transaction.transaction_data.action_type, 'click_air')
  assert.equal(redSmpChoice([{index: 1,label:'ʀᴇᴅ ѕᴍᴘ'}]).index, 1)
  assert.equal(redSmpChoice([{index: 1,label:'RedSMP shop'}]), undefined)
  assert.equal(redSmpChoice([{index: 1,label:'RedSMP'}, {index: 2,label:'RED SMP'}]), undefined)
  // Exercise the automatic selector end-to-end without connecting a real account.
  const fake = new (require('node:events').EventEmitter)()
  const timers = [], sent = [], queued = []
  fake.sendBuffer = buffer => sent.push(buffer)
  fake.queue = (name, params) => queued.push([name, params])
  const automatic = setupSelector(fake, '1.26.70', { enabled: true,
    schedule: (fn, delay) => timers.push({fn, delay}), active: () => true })
  fake.emit('start_game', {runtime_entity_id: 1n, player_position: {x:1,y:2,z:3}})
  const hotbar = []
  hotbar[4] = {...directItem, customName:'Server selector'}
  fake.emit('inventory_content', {window_id:'inventory', input:hotbar})
  automatic.beginAuto(); automatic.beginAuto()
  assert.equal(timers.filter(t => t.delay === 2000).length, 1)
  timers.find(t => t.delay === 2000).fn()
  assert.equal(sent.length, 1)
  timers.find(t => t.delay === 1500).fn()
  assert.equal(sent.length, 2)
  fake.emit('container_open', {window_id:1, window_type:'container'})
  fake.emit('inventory_content', {window_id:1, input:[{...directItem,customName:'Unrelated'}]})
  assert.equal(timers.filter(t => t.delay === 350).length, 0)
  fake.emit('inventory_content', {window_id:1, input:[{...directItem,customName:'ʀᴇᴅ ѕᴍᴘ'}]})
  timers.find(t => t.delay === 350).fn()
  assert.equal(queued.length, 1)
  assert.equal(queued[0][0], 'item_stack_request')
  fake.emit('inventory_content', {window_id:1, input:[{...directItem,customName:'ʀᴇᴅ ѕᴍᴘ'}]})
  assert.equal(queued.length, 1)
  const decoded = codec.deserializer.parsePacketBuffer(equipmentBytes).data.params.item
  assert.equal(decoded.stack_id, 1)
  assert.equal(decoded.stack_id_variant, 0)
  const decoder = codec.deserializer
  packetDiagnostic(decoder, '1.26.70')
  try {
    decoder.parsePacketBuffer(Buffer.from([13]))
    assert.fail('Expected a truncated entity packet to fail decoding')
  } catch (err) {
    assert.equal(failedPackets.get(err)?.name, 'add_entity')
  }
  assert.throws(() => payload('bad\nmessage'))
  assert.equal(validHost('play.craftedsurvival.net'), true)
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
  probe(process.argv[3] || 'play.craftedsurvival.net', Number(process.argv[4] || 19132))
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
