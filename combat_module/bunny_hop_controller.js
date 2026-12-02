'use strict'

const HAZARDS = new Set([
  'lava', 'water', 'bubble_column', 'fire', 'soul_fire', 'magma_block',
  'campfire', 'soul_campfire', 'cactus', 'cobweb', 'sweet_berry_bush', 'powder_snow', 'wither_rose'
])

module.exports = class BunnyHopController {
  constructor (bot, random) {
    this.bot = bot
    this.random = random
    this.reset()
  }

  reset () {
    this.wasAirborne = false
    this.groundTicks = 0
    this.delay = 0
    this.skip = false
  }

  startCycle () {
    this.groundTicks = 0
    this.delay = Math.floor(this.random() * 5)
    this.skip = this.random() < 0.18
  }

  tick (pursuing) {
    const bot = this.bot
    if (!pursuing) return this.reset()
    const entity = bot.entity
    if (!entity.onGround) {
      this.wasAirborne = true
      return
    }
    if (this.wasAirborne) {
      this.wasAirborne = false
      this.startCycle()
    }
    if (++this.groundTicks < this.delay) return
    const speedId = bot.registry?.effectsByName?.Speed?.id
    const hasSpeedII = entity.effects?.[speedId]?.amplifier >= 1
    if (!this.skip && !hasSpeedII && !bot.usingHeldItem &&
        !entity.isInWater && !entity.isInLava && !entity.isInWeb &&
        bot.getControlState('forward') && bot.getControlState('sprint') &&
        !bot.getControlState('jump') && !bot.jumpQueued && this.landingSafe(entity)) {
      bot.setControlState('jump', true)
      bot.setControlState('jump', false)
    }
    this.startCycle()
  }

  landingSafe (entity) {
    const { position, velocity, yaw } = entity
    const speed = Math.hypot(velocity.x, velocity.z)
    const forwardX = -Math.sin(yaw)
    const forwardZ = -Math.cos(yaw)
    const dx = speed >= 0.05 ? velocity.x / speed : forwardX
    const dz = speed >= 0.05 ? velocity.z / speed : forwardZ
    if (!(dx * forwardX + dz * forwardZ >= 0.87)) return false

    for (let distance = 0.5; distance <= 4.5; distance += 0.5) {
      for (const side of [-0.8, 0, 0.8]) {
        const feet = position.offset(dx * distance - dz * side, 0.01, dz * distance + dx * side).floored()
        for (let height = -1; height <= 2; height++) {
          const block = this.bot.blockAt(feet.offset(0, height, 0), false)
          if (!block || HAZARDS.has(block.name) || block.getProperties?.().waterlogged) return false
          if (height === -1 ? !block.shapes.some(shape => shape[4] === 1) : block.shapes.length > 0) return false
        }
      }
    }
    return true
  }
}
