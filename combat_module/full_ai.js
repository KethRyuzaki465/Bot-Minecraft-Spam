'use strict'

const FULL_DISTANCE = 40
const AIR_CHASE_DISTANCE = 50
const AIR_HEIGHT = 4

module.exports = function isFullAi (bot, target, distance, {
  onGround = target?.onGround,
  autoSpinAttack = false
} = {}) {
  if (!target) return false
  if (distance <= FULL_DISTANCE) return true
  return distance <= AIR_CHASE_DISTANCE && onGround === false &&
    (Boolean(target.elytraFlying) || autoSpinAttack || target.position.y - bot.position.y > AIR_HEIGHT)
}
