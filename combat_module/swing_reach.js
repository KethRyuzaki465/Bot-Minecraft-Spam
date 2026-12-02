'use strict'

const MAX_REACH = 4

module.exports = class SwingReach {
  sampledReach = null
  lastCharge = 0

  constructor (bot, random, flips) {
    this.bot = bot
    this.random = random
    this.flips = Number.isInteger(flips) ? Math.max(0, Math.min(10, flips)) : 0
  }

  tick (charge, maxReach) {
    if (this.flips === 0) return maxReach
    if (this.sampledReach === null || charge < this.lastCharge) {
      let hits = 0
      for (let i = 0; i < this.flips; i++) {
        if (this.random() >= 0.5) hits++
      }
      this.sampledReach = Math.min(maxReach, Math.max(0.5, maxReach - this.flips * 0.1) + hits * 0.1)
    }
    this.lastCharge = charge
    return Math.min(this.sampledReach, maxReach)
  }

  onAttack () {
    this.sampledReach = null
  }

  serverReach (entity) {
    const reach = entity.attributes?.['player.entity_interaction_range'] ?? entity.attributes?.['minecraft:entity_interaction_range']
    if (!reach) return 3
    const modifiers = reach.modifiers ?? []
    const sum = operation => modifiers.reduce((total, modifier) => (
      total + (modifier.operation === operation ? modifier.amount : 0)
    ), 0)
    const base = reach.value + sum(0)
    const range = modifiers.reduce((value, modifier) => (
      modifier.operation === 2 ? value * (1 + modifier.amount) : value
    ), base * (1 + sum(1)))
    return Math.min(MAX_REACH, Math.max(0, range))
  }

  aim (entity, target, reach) {
    const eye = entity.position.offset(0, entity.eyeHeight, 0)
    const visible = aim => {
      const ray = aim.minus(eye)
      const length = ray.norm()
      return length <= reach && (length === 0 || !this.bot.world.raycast(eye, ray.scaled(1 / length), length))
    }
    const { x, y, z } = target.position
    const halfWidth = (target.width ?? 0.6) / 2 - 0.01
    const dx = Math.max(-halfWidth, Math.min(halfWidth, eye.x - x))
    const dz = Math.max(-halfWidth, Math.min(halfWidth, eye.z - z))
    const height = Math.max(0.01, Math.min(target.height - 0.01, eye.y - y))
    const nearest = target.position.offset(dx, height, dz)
    if (visible(nearest)) return nearest
    const torso = target.position.offset(0, target.height * 0.85, 0)
    if (visible(torso)) return torso
    const lowerBody = target.position.offset(dx, target.height * 0.45, dz)
    return visible(lowerBody) ? lowerBody : null
  }
}
