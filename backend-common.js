'use strict'

const path = require('node:path')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')

delete process.env.DEBUG
delete process.env.NODE_DEBUG
delete process.env.NODE_DEBUG_NATIVE
const MAX_TEXT = 4000
const CONNECTION_TIMEOUT_MS = 12 * 60 * 1000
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

module.exports = { emit, clean, encryptedCache, cacheCall, MAX_TEXT, CONNECTION_TIMEOUT_MS }
