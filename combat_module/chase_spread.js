'use strict'

const { GoalFollow } = require('mineflayer-pathfinder').goals
const pursuits = new Map()

function offset (bot, target) {
  const own = pursuits.get(bot)
  if (!own?.server || !target.uuid) return target.position
  const peers = [...pursuits.entries()].filter(([peer, chase]) => chase.server === own.server &&
    chase.target.uuid === target.uuid && peer.entity && peer.health > 0 &&
    peer.entity.position.distanceTo(target.position) > 7)
  if (peers.length < 2 || !peers.some(([peer]) => peer === bot)) return target.position
  const positions = peers.map(([peer]) => peer.entity.position)
  const center = positions.reduce((sum, position) => sum.plus(position), target.position.scaled(0)).scaled(1 / peers.length)
  const forward = target.position.minus(center)
  const length = Math.hypot(forward.x, forward.z)
  if (length < 0.001) return target.position
  const fx = forward.x / length
  const fz = forward.z / length
  const bearings = positions.map(position => {
    const dx = target.position.x - position.x
    const dz = target.position.z - position.z
    return Math.atan2(fx * dz - fz * dx, fx * dx + fz * dz)
  })
  if (Math.max(...bearings) - Math.min(...bearings) > Math.PI / 2) return target.position
  peers.sort(([a], [b]) => a.entity.position.distanceTo(target.position) - b.entity.position.distanceTo(target.position) ||
    a.username.localeCompare(b.username))
  const rank = Math.floor(peers.findIndex(([peer]) => peer === bot) / 12)
  const lateral = peer => -fz * peer.entity.position.x + fx * peer.entity.position.z
  const row = peers.slice(rank * 12, (rank + 1) * 12).sort(([a], [b]) =>
    lateral(a) - lateral(b) || a.username.localeCompare(b.username))
  const lane = (row.findIndex(([peer]) => peer === bot) - (row.length - 1) / 2) * 2.2
  const scale = Math.min(1, (bot.entity.position.distanceTo(target.position) - 7) / 10)
  return target.position.offset((-fz * lane - fx * rank * 2.5) * scale, 0, (fx * lane - fz * rank * 2.5) * scale)
}

class GoalChase extends GoalFollow {
  constructor (bot, target) {
    super(target, 1)
    this.bot = bot
  }

  hasChanged () {
    const { x, y, z } = offset(this.bot, this.entity).floored()
    if ((x - this.x) ** 2 + (y - this.y) ** 2 + (z - this.z) ** 2 <= this.rangeSq) return false
    this.x = x
    this.y = y
    this.z = z
    return true
  }
}

module.exports = {
  track (bot, target) {
    const socket = bot._client?.socket
    pursuits.set(bot, { target, server: socket?.remoteAddress && JSON.stringify([socket.remoteAddress, socket.remotePort, bot.game?.dimension]) })
  },
  stop (bot) { pursuits.delete(bot) },
  GoalChase
}
