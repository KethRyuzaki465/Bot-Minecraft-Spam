'use strict'

const { water, source, solid, temporaryHand } = require('./water_utils')

module.exports = function createWaterBucketClutch (bot, claim) {
  let entity
  let peak
  let rolled = false
  let hand = null
  let pending = false
  let placement = null
  let ended = false

  const at = position => bot.blockAt(position, false)
  const carried = name => bot.heldItem?.name === name ? bot.heldItem
    : bot.inventory.items().find(item => item.name === name)

  function run (action) {
    pending = true
    Promise.resolve().then(action).catch(error => {
      if (!ended) bot.emit('error', error)
    }).finally(() => { pending = false })
  }

  function restore () {
    const saved = hand
    hand = null
    if (saved && !ended) run(() => saved.restore())
  }

  function use () {
    bot.activateItem()
    bot.swingArm?.('right')
    bot.usingHeldItem = false
  }

  function tick (now, available, suppressed) {
    if (bot.entity !== entity) {
      entity = bot.entity
      peak = entity?.position.y
      placement = hand = null
      rolled = false
    }
    if (ended || !entity || bot.health <= 0) return false
    if (pending) return true
    const { position, velocity, onGround, isInWater, elytraFlying } = entity
    const eye = position.offset(0, entity.eyeHeight, 0)

    if (placement) {
      let block = at(placement.position)
      if (!placement.confirmed && !source(block) && source(at(placement.floor))) {
        placement.position = placement.floor
        block = at(placement.position)
      }
      placement.confirmed ||= source(block)
      if (placement.stage === 'land' && (onGround || now >= placement.at + 60)) {
        placement.stage = 'pickup'
        placement.until = now + 100
        restore()
      }
      if (placement.stage === 'land' && !placement.confirmed && now >= placement.at + 8) {
        placement = null
        restore()
      }
      if (placement?.stage === 'land' || pending) return true
      if (placement && (now >= placement.until || (!placement.confirmed && now >= placement.at + 8) ||
          (placement.confirmed && block && !source(block)))) placement = null
      if (placement && available && source(block) && now >= (placement.retryAt ?? 0)) {
        const look = placement.position.offset(0.5, 0.5, 0.5)
        const direction = look.minus(eye)
        const distance = direction.norm()
        const empty = carried('bucket')
        if (!empty) placement = null
        else if (distance > 0 && distance <= 4.5 && !bot.world.raycast(eye, direction.scaled(1 / distance), distance)) {
          claim()
          const pickup = placement
          pickup.retryAt = now + 5
          run(async () => {
            const selected = temporaryHand(bot)
            try {
              await selected.equip(empty)
              if (ended || bot.currentWindow || bot.entity !== entity || !source(at(pickup.position))) return
              await bot.lookAt(look, true)
              if (!ended && bot.heldItem?.name === 'bucket' && source(at(pickup.position))) use()
            } finally {
              if (!ended) await selected.restore()
            }
          })
          return true
        }
      }
    }

    if (onGround || isInWater || entity.isInLava || elytraFlying || velocity.y >= 0) {
      peak = position.y
      rolled = false
      restore()
      return pending
    }
    if (suppressed) {
      rolled = true
      restore()
      return pending
    }
    if (!available || position.y > peak - 4 || /(?:^|:)the_nether$/.test(bot.game?.dimension ?? '') ||
        entity.effects?.[bot.registry?.effectsByName?.SlowFalling?.id]) return Boolean(hand)

    if (!rolled) {
      rolled = true
      const bucket = carried('water_bucket')
      if (!bucket) return false
      claim()
      hand = temporaryHand(bot)
      if (bot.heldItem !== bucket) {
        run(() => hand.equip(bucket))
        return true
      }
    }
    if (!hand) return false
    if (bot.heldItem?.name !== 'water_bucket') {
      restore()
      return pending
    }
    const feet = position.floored()
    const deployAt = Math.max(2, Math.min(3, Math.ceil(-velocity.y) + 1))
    for (let depth = 0; depth <= 30; depth++) {
      const block = at(feet.offset(0, -depth, 0))
      if (!block || water(block) || ['lava', 'cobweb', 'powder_snow'].includes(block.name)) {
        restore()
        return pending
      }
      if (!solid(block)) continue
      if (depth > deployAt) return true
      const look = position.offset(0, block.position.y + Math.max(...block.shapes.map(shape => shape[4])), 0)
      if (eye.distanceTo(look) > 4.5) return true
      const dest = block.position.offset(0, 1, 0)
      const replace = at(dest)
      if (!replace || solid(replace) || water(replace)) break
      claim()
      placement = { position: dest, floor: block.position, confirmed: false, stage: 'land', at: now }
      run(async () => {
        await bot.lookAt(look, true)
        if (!ended && !bot.currentWindow && bot.entity === entity && bot.heldItem?.name === 'water_bucket') use()
      })
      return true
    }
    return Boolean(hand)
  }

  return {
    tick,
    busy: () => pending || hand !== null || placement?.stage === 'land',
    end () { ended = true }
  }
}
