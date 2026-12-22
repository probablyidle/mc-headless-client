'use strict'

const dns = require('node:dns').promises
const net = require('node:net')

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
async function resolveRoute(hostname, explicitPort, {
  lookupSrv = name => new dns.Resolver({ timeout: 2500, tries: 1 }).resolveSrv(name),
  fallback
} = {}) {
  if (explicitPort) return { name: hostname, port: explicitPort, source: 'entered address' }
  if (net.isIP(hostname)) return { name: hostname, port: 25565, source: 'entered address' }
  try {
    const routed = chooseSrv(await lookupSrv('_minecraft._tcp.' + hostname))
    if (routed) return { ...routed, source: 'DNS SRV' }
  } catch {}
  if (fallback) {
    const routed = await fallback(hostname)
    if (routed) return routed
  }
  return { name: hostname, port: 25565, source: 'default Java endpoint' }
}

function parseAddress(address) {
  if(typeof address!=='string') return null
  const match=/^([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::([0-9]{1,5}))?$/i.exec(address.trim())
  if(!match) return null
  const port=match[2]===undefined?null:Number(match[2])
  if(port!==null && (port<1||port>65535)) return null
  return {hostname:match[1].toLowerCase(),port}
}
module.exports = { chooseSrv, parseAddress, resolveRoute }
