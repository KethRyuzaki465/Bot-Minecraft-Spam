'use strict'

const FLEE_OFFSETS = [0, 25, -25, 50, -50, 75, -75, 105, -105, 135, -135].map(angle => angle * Math.PI / 180)
const LOOK_STEP = Math.PI / 1200
const RUNWAY_HAZARDS = new Set([
  'lava', 'magma_block', 'fire', 'soul_fire', 'campfire', 'soul_campfire',
  'cactus', 'sweet_berry_bush', 'wither_rose', 'cobweb', 'powder_snow', 'water', 'bubble_column'
])

module.exports = function createHealingRetreat (bot) {
  let previousTarget = null
  let previousPosition = null
  let fleeingTicks = 0
  let lastYaw = null
  let sprinting = false
  let groundedTicks = 0

  function face (yaw) {
    // Force the first server update even if Mineflayer already has the same local yaw.
    if (yaw !== lastYaw && Math.round((yaw - bot.entity.yaw) / LOOK_STEP) === 0) bot.entity.yaw += 2 * Math.PI
    lastYaw = yaw
    bot.look(yaw, 0, true).catch(error => bot.emit('error', error))
  }

  function jumpOnce () {
    bot.setControlState('jump', true)
    bot.setControlState('jump', false)
  }

  function feetAhead (dx, dz) {
    return bot.entity.position.offset(dx, 0, dz).floored()
  }

  function solid (position) {
    return bot.blockAt(position, false)?.shapes.length !== 0
  }

  function dangerousDrop (feet) {
    if (!bot.entity.onGround) return false
    for (let depth = 0; depth <= 5; depth++) {
      const block = bot.blockAt(feet.offset(0, -depth, 0), false)
      if (!block) return true
      if (block.shapes.length || block.name === 'water' || block.name === 'bubble_column' || block.getProperties?.().waterlogged) return false
    }
    return true
  }

  function step (feet) {
    if (bot.entity.onGround && solid(feet) && !solid(feet.offset(0, 1, 0))) jumpOnce()
    bot.setControlState('forward', true)
  }

  function clearRunway (yaw) {
    const dx = -Math.sin(yaw)
    const dz = -Math.cos(yaw)
    for (let distance = 0.5; distance <= 4.5; distance += 0.5) {
      for (const side of [-0.3, 0, 0.3]) {
        const feet = feetAhead(dx * distance - dz * side, dz * distance + dx * side)
        const floor = bot.blockAt(feet.offset(0, -1, 0), false)
        if (!floor || RUNWAY_HAZARDS.has(floor.name) || !floor.shapes.some(shape => shape[4] >= 1)) return false
        for (let height = 0; height <= 3; height++) {
          const block = bot.blockAt(feet.offset(0, height, 0), false)
          if (!block || RUNWAY_HAZARDS.has(block.name) || block.shapes.length) return false
        }
      }
    }
    return true
  }

  function setSprint (enabled) {
    sprinting = enabled
    if (!enabled || !bot.entity.onGround) groundedTicks = 0
    bot.setControlState('sprint', enabled)
  }

  return function retreat (target, boost = false) {
    if (!target) {
      setSprint(false)
      return bot.setControlState('forward', false)
    }

    const position = target.position
    const dx = position.x - bot.entity.position.x
    const dz = position.z - bot.entity.position.z
    const gap = Math.hypot(dx, dz)
    const sameTarget = target === previousTarget
    // Mineflayer's remote-player velocity is intermittent. Sample displacement each physics tick.
    const vx = sameTarget ? position.x - previousPosition.x : 0
    const vz = sameTarget ? position.z - previousPosition.z : 0
    const speed = Math.hypot(vx, vz)
    fleeingTicks = speed >= 0.08 && gap >= 0.01 && (vx * dx + vz * dz) / (speed * gap) > 0.5 ? fleeingTicks + 1 : 0
    previousTarget = target
    previousPosition = { x: position.x, z: position.z }

    const distance = bot.entity.position.distanceTo(position)
    const toward = Math.atan2(-dx, -dz)
    if (distance > 12 || fleeingTicks >= 4) {
      setSprint(false)
      if (distance > 6) {
        face(toward)
        const feet = feetAhead(-Math.sin(toward), -Math.cos(toward))
        if (gap < 1e-4 || !dangerousDrop(feet)) return step(feet)
      }
      return bot.setControlState('forward', false)
    }
    if (distance >= 12) {
      setSprint(false)
      return bot.setControlState('forward', false)
    }

    const away = toward + Math.PI
    for (const offset of FLEE_OFFSETS) {
      const yaw = away - offset
      const feet = feetAhead(-Math.sin(yaw), -Math.cos(yaw))
      if (dangerousDrop(feet) || solid(feet.offset(0, 1, 0))) continue
      if (solid(feet) && solid(feet.offset(0, 2, 0))) continue
      face(yaw)
      const canSprint = boost && bot.food > 6 && !bot.usingHeldItem && !bot.entity.isInWater &&
        (bot.entity.onGround ? clearRunway(yaw) : sprinting)
      setSprint(canSprint)
      if (!canSprint) return step(feet)

      bot.setControlState('forward', true)
      if (bot.entity.onGround && ++groundedTicks >= 2 && !bot.jumpTicks && !bot.jumpQueued) {
        jumpOnce()
        groundedTicks = 0
      }
      return true
    }
    setSprint(false)
    face(away)
    if (bot.entity.onGround) jumpOnce()
    bot.setControlState('forward', false)
  }
}
