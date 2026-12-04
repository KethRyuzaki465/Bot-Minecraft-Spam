'use strict'

const RAD = Math.PI / 180

function steer (bot, goal, minPitch = -45, maxPitch = 45, maxLookAhead = 24) {
  const { position, velocity, eyeHeight } = bot.entity
  const delta = goal.minus(position)
  const yaw = Math.atan2(-delta.x, -delta.z)
  const pitch = Math.max(minPitch, Math.min(maxPitch, Math.atan2(delta.y, Math.hypot(delta.x, delta.z)) / RAD)) * RAD
  const reach = Math.min(maxLookAhead, Math.max(6, velocity.norm() * 16))
  const eyes = position.offset(0, eyeHeight, 0)
  for (const offset of [0, 18, -18, 34, -34, 52, -52, 74, -74]) {
    const angle = yaw + offset * RAD
    for (const inclination of [pitch, 35 * RAD]) {
      const dir = delta.scaled(0).offset(-Math.sin(angle) * Math.cos(inclination), Math.sin(inclination),
        -Math.cos(angle) * Math.cos(inclination))
      if (bot.world.getBlock && !bot.world.getBlock(eyes.plus(dir.scaled(reach)))) continue
      if ([0, -0.45, 0.45].every(width => !bot.world.raycast(
        eyes.offset(Math.cos(angle) * width, 0, -Math.sin(angle) * width), dir, reach))) {
        return { yaw: angle, pitch: inclination, clear: offset === 0 && inclination === pitch }
      }
    }
  }
  return null
}

function dropApproach (entity, target, targetVelocity) {
  let height = entity.position.y - target.position.y - 2
  let speed = entity.velocity.y
  let ticks = 0
  for (; height > 0 && ticks < 20; ticks++) {
    speed = (speed - 0.08) * 0.98
    height += speed - (target.elytraFlying ? targetVelocity.y : 0)
  }
  // Air drag preserves much of the horizontal glide velocity after the chest swap.
  const drift = (1 - 0.91 ** ticks) / (1 - 0.91)
  const lead = ticks * 0.85
  return target.position.offset(targetVelocity.x * lead - entity.velocity.x * drift,
    target.elytraFlying ? targetVelocity.y * Math.min(lead, 5) : 0,
    targetVelocity.z * lead - entity.velocity.z * drift)
}

module.exports = { steer, dropApproach }
