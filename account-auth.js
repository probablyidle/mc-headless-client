'use strict'

const { generateKeyPairSync } = require('node:crypto')
const readline = require('node:readline')

async function accountProfile(edition, auth) {
  if (edition === 'java') {
    const result = await auth.getMinecraftJavaToken({ fetchProfile: true })
    if (!result.token || result.profile?.error || typeof result.profile?.name !== 'string')
      throw new Error('Java profile unavailable')
    return { player: result.profile.name, player_id: result.profile.id }
  }
  if (edition === 'bedrock') {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const result = await auth.getMinecraftBedrockToken(key)
    if (!result.token || typeof result.chain?.[1] !== 'string') throw new Error('Bedrock profile unavailable')
    const parts = result.chain[1].split('.')
    if (parts.length !== 3) throw new Error('Invalid Bedrock profile')
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (typeof payload.extraData?.displayName !== 'string') throw new Error('Bedrock profile unavailable')
    return { player: payload.extraData.displayName, player_id: payload.extraData.XUID }
  }
  throw new Error('Invalid edition')
}

function runSignIn(edition, { Authflow, Titles, encryptedCache, emit, clean }) {
  let done = false
  const input = readline.createInterface({ input: process.stdin, terminal: false })
  const timeout = setTimeout(() => finish('Sign-in timed out.', true), 12 * 60 * 1000)
  function finish(reason, error = false) {
    if (done) return
    done = true
    clearTimeout(timeout)
    if (reason) emit('state', { status: 'Disconnected', reason, error })
    process.stdout.write('', () => process.exit(error ? 1 : 0))
  }
  input.on('line', line => {
    if (line.length > 16384) return finish('Invalid local message.', true)
    try { if (JSON.parse(line).type === 'disconnect') finish('Sign-in cancelled.') } catch {}
  })
  input.on('close', () => finish('Sign-in cancelled.'))
  process.on('uncaughtException', () => finish('Microsoft sign-in failed.', true))
  process.on('unhandledRejection', () => finish('Microsoft sign-in failed.', true))
  emit('state', { status: 'Signing in' })
  ;(async () => {
    try {
      const username = edition === 'java' ? 'java-lite-local' : 'bedrock-lite'
      // Match the protocol libraries' existing cache namespace and title options.
      const auth = new Authflow(username, encryptedCache, {
        flow: 'live', authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo'
      }, data => {
        if (done) return
        const code = String(data?.user_code ?? '')
        if (!/^[A-Z0-9-]{4,20}$/i.test(code)) return finish('Invalid Microsoft login response.', true)
        emit('auth', { code })
      })
      const profile = await accountProfile(edition, auth)
      const player = clean(profile.player).trim().slice(0, 64)
      if (done) return
      if (!player) return finish('Minecraft username unavailable.', true)
      const player_id = typeof profile.player_id === 'string' ? profile.player_id : ''
      emit('account', { player, player_id })
      finish()
    } catch {
      finish('Microsoft sign-in failed. Check account permissions and game access.', true)
    }
  })()
}

async function selfTest() {
  const assert = require('node:assert/strict')
  const fake = {
    async getMinecraftJavaToken(options) {
      assert.equal(options.fetchProfile, true)
      return { token: 'test', profile: { name: 'JavaTest', id: 'a'.repeat(32) } }
    },
    async getMinecraftBedrockToken(key) {
      assert.ok(key.length > 100)
      const body = Buffer.from(JSON.stringify({ extraData: { displayName: 'BedrockTest', XUID: '1234567890123456' } })).toString('base64url')
      return { token: 'test', chain: ['test', 'header.' + body + '.signature'] }
    }
  }
  assert.deepEqual(await accountProfile('java', fake), { player: 'JavaTest', player_id: 'a'.repeat(32) })
  assert.deepEqual(await accountProfile('bedrock', fake), { player: 'BedrockTest', player_id: '1234567890123456' })
  await assert.rejects(accountProfile('java', { getMinecraftJavaToken: async () => ({}) }))
  await assert.rejects(accountProfile('bedrock', { getMinecraftBedrockToken: async () => ({}) }))
}
module.exports = { runSignIn, selfTest }
