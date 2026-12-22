'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { resolveRoute, parseAddress } = require('./route')
const noSrv = async () => []
const fail = async () => { throw new Error('DNS failure') }
test('explicit port does not query DNS', async () => {
  let queries = 0
  const lookupSrv = async () => { queries++; return [] }
  assert.deepEqual(await resolveRoute('example.invalid', 25566, { lookupSrv }),
    { name: 'example.invalid', port: 25566, source: 'entered address' })
  assert.equal(queries, 0)
})
test('IPv4 uses the default port', async () => {
  assert.equal((await resolveRoute('127.0.0.1', null, { lookupSrv: fail })).port, 25565)
})
test('SRV uses its advertised target and port', async () => {
  const lookupSrv = async name => {
    assert.equal(name, '_minecraft._tcp.example.invalid')
    return [{ name: 'proxy.example.invalid.', port: 25566, priority: 0, weight: 1 }]
  }
  assert.deepEqual(await resolveRoute('example.invalid', null, { lookupSrv }),
    { name: 'proxy.example.invalid', port: 25566, source: 'DNS SRV' })
})
test('no SRV record falls back to the original hostname', async () => {
  assert.deepEqual(await resolveRoute('example.invalid', null, { lookupSrv: noSrv }),
    { name: 'example.invalid', port: 25565, source: 'default Java endpoint' })
})
test('failed SRV lookup also falls back', async () => {
  assert.equal((await resolveRoute('example.invalid', null, { lookupSrv: fail })).port, 25565)
})
test('invalid ports rejected', () => {
  assert.equal(parseAddress('example.invalid:99999'), null)
})
test('optional fallback is only consulted after SRV fails', async () => {
  const fallback = async hostname => ({ name: hostname, port: 25505, source: 'custom endpoint' })
  assert.equal((await resolveRoute('example.invalid', null, { lookupSrv: noSrv, fallback })).port, 25505)
})
