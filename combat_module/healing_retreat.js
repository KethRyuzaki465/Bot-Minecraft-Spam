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
      previousTarget = previousPosition = null
      fleeingTicks = 0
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

const APPLES = ['enchanted_golden_apple', 'golden_apple']
const STARVING = 6
const LOW_HUNGER = 10

module.exports.createController = function createHealingController (bot, {
  beforeHeal, shieldInUse, tryPearl, tryWeb, knockback, retreatHp = 10
} = {}) {
  let move = module.exports(bot)
  let heal = null
  let pending = null
  let reentry = 0
  let gapCooldown = 0
  let syncRequested = false

  function stopEating () {
    if (bot.usingHeldItem && !shieldInUse?.()) bot.deactivateItem()
  }

  function abort (lockout = 0) {
    reentry = Math.max(reentry, lockout)
    syncRequested = false
    if (!heal) return
    if (heal.bite) stopEating()
    if (Number.isInteger(heal.previousSlot) && bot.quickBarSlot !== heal.previousSlot && !bot.currentWindow) {
      bot.setQuickBarSlot(heal.previousSlot)
    }
    heal = null
    move(null)
    move = module.exports(bot)
  }

  function maxHealth () {
    const attributes = bot.entity.attributes
    const health = attributes?.['minecraft:max_health'] ?? attributes?.max_health ?? attributes?.['generic.max_health']
    if (!health) return 20
    const modifiers = health.modifiers ?? []
    const base = health.value + modifiers.filter(mod => mod.operation === 0).reduce((sum, mod) => sum + mod.amount, 0)
    const scaled = base * (1 + modifiers.filter(mod => mod.operation === 1).reduce((sum, mod) => sum + mod.amount, 0))
    return modifiers.filter(mod => mod.operation === 2).reduce((value, mod) => value * (1 + mod.amount), scaled)
  }

  function predictedHealth () {
    const keys = bot.registry?.entitiesByName?.player?.metadataKeys ?? []
    const absorption = bot.entity.metadata?.[keys.indexOf('player_absorption')] ?? 0
    const regen = bot.entity.effects?.[bot.registry?.effectsByName?.Regeneration?.id]
    const regenHp = regen ? (regen.duration < 0 ? Infinity : regen.duration / Math.max(1, Math.floor(50 / (regen.amplifier + 1)))) : 0
    const saturation = bot.food >= 18 ? Math.min(bot.foodSaturation ?? 0, maxHealth() - bot.health) : 0
    return Math.min(maxHealth(), bot.health + saturation + regenHp) + absorption
  }

  function items () {
    const offhand = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]
    return [...bot.inventory.items()].sort((a, b) => Number(b.slot >= 36) - Number(a.slot >= 36))
      .concat(offhand ?? [])
  }

  function food (hungerOnly, excluded) {
    const available = items().filter(item => item !== excluded && (excluded?.slot == null || item.slot !== excluded.slot) &&
      (APPLES.includes(item.name) || (bot.food < 20 && bot.registry?.foodsByName?.[item.name])))
    const apples = APPLES.map(name => available.find(item => item.name === name)).find(Boolean)
    if (!hungerOnly && apples) return apples
    const regular = available.filter(item => !APPLES.includes(item.name))
    const saturation = item => bot.registry.foodsByName[item.name].saturation
    const best = group => group.reduce((value, item) => !value || saturation(item) > saturation(value) ? item : value, null)
    return best(regular.filter(item => item.slot >= 36 && item.slot < 45)) ??
      best(regular.filter(item => item.slot !== 45)) ?? regular[0] ?? apples
  }

  function run (action) {
    const session = heal
    pending = Promise.resolve().then(() => session === heal && !bot.currentWindow && action(session)).catch(error => {
      if (session !== heal) return
      abort(60)
      bot.emit('error', error)
    }).finally(() => { pending = null })
  }

  function beginEating (item) {
    run(async session => {
      if (bot.heldItem !== item) await bot.equip(item, 'hand')
      if (session !== heal || bot.currentWindow) return
      session.bite = { item: bot.heldItem ?? item, count: bot.heldItem?.count ?? item.count ?? 1, ticks: 0, stalled: 0 }
      if (bot.usingHeldItem) bot.deactivateItem()
      bot.activateItem()
    })
  }

  function roomAbove () {
    return [2, 3, 4].every(height => bot.blockAt(bot.entity.position.offset(0, height, 0), false)?.shapes.length === 0)
  }

  function windCharge () {
    return items().find(item => item.name === 'wind_charge' && item.slot !== 45)
  }

  function tickAir (target) {
    const entity = bot.entity
    if (!entity.onGround) {
      heal.prep = 0
      bot.setControlState('sprint', false)
      if (!target) return bot.setControlState('forward', false)
      const dx = target.position.x - entity.position.x
      const dz = target.position.z - entity.position.z
      bot.look(Math.atan2(-dx, -dz), 0, true).catch(error => bot.emit('error', error))
      return bot.setControlState('forward', Math.hypot(dx, dz) > 1.5)
    }

    const charge = heal.launches < 3 && roomAbove() && windCharge()
    if (!charge) {
      move(heal.retreat ? target : null)
      return false
    }
    move(null)
    if (pending || heal.prep++ < 1) return true
    heal.prep = 0
    run(async session => {
      stopEating()
      session.bite = null
      await bot.equip(charge, 'hand')
      if (session !== heal || bot.currentWindow || !bot.entity.onGround || !roomAbove()) return
      await bot.look(bot.entity.yaw, -Math.PI / 2, true)
      if (session !== heal || bot.currentWindow || !bot.entity.onGround) return
      bot.setControlState('jump', true)
      bot.setControlState('jump', false)
      bot.activateItem()
      bot.deactivateItem()
      session.launches++
    })
    return true
  }

  function tickEating (safeHp) {
    const bite = heal.bite
    if (!bite) {
      if (heal.cooldown > 0) {
        heal.cooldown--
        return
      }
      const next = food(heal.hungerOnly)
      if (!next) return abort(100)
      return beginEating(next)
    }

    const held = bot.heldItem
    if (held?.name !== bite.item.name || (held.count ?? 1) < bite.count) {
      stopEating()
      heal.bite = null
      if (heal.oneGap || predictedHealth() >= safeHp) return abort()
      heal.cooldown = 20
      return
    }

    if (shieldInUse?.()) {
      bite.ticks = 0
      if (++bite.stalled > 80) abort(60)
      return
    }

    bite.stalled = 0
    if (++bite.ticks > 80) {
      stopEating()
      heal.bite = null
      const alternate = food(false, bite.item)
      if (alternate) beginEating(alternate)
      else abort(60)
    } else if (bite.ticks === 40 || !bot.usingHeldItem) {
      // shortcut: retry item use at 40 ticks, force-consume only with a server-side API.
      if (bot.usingHeldItem) bot.deactivateItem()
      bot.activateItem()
    }
  }

  function tick ({ target, targetHp = Infinity, inCombat = false, crystalling = false, shieldBroken = false,
    retreat = true, retreatOrdered = false, advanced = true } = {}) {
    const starving = bot.food <= STARVING
    const sync = syncRequested
    syncRequested = false
    if (gapCooldown > 0) gapCooldown--
    if (crystalling && !starving && items().some(item => item.name === 'totem_of_undying')) {
      abort()
      return Boolean(pending)
    }
    if (reentry > 0) reentry--
    if (pending && !heal) return true

    const hp = bot.health
    const max = maxHealth()
    const threshold = retreatHp + (shieldBroken ? 4 : 0)
    const safeHp = Math.min(max, Math.max(14, Math.min(threshold, max - 1) + 4))
    const distance = target ? bot.entity.position.distanceTo(target.position) : Infinity
    if (!heal) {
      if (bot.currentWindow || (reentry > 0 && hp > 6 && !starving)) return false
      const lowHp = hp <= Math.min(max - 1, threshold + (target && Number.isFinite(targetHp) && hp + 4 < targetHp ? 2 : 0))
      const lowHunger = bot.food <= LOW_HUNGER
      const syncHeal = sync && hp < max - 2
      if (target && targetHp <= 4 && hp > 6 && !lowHunger) return false
      const distanceHeal = !lowHp && !lowHunger && !syncHeal && target && distance >= 10 && hp <= max - 4
      if (!lowHp && !lowHunger && !syncHeal && !distanceHeal) return false
      const hungerOnly = lowHunger && !lowHp && !syncHeal
      const first = food(hungerOnly)
      if (!first) return false
      const ahead = Boolean(target && hp > targetHp + 2)
      const flee = lowHp && retreat && inCombat && !ahead
      const entity = bot.entity
      const air = !hungerOnly && inCombat && distance <= 16 && !entity.isInWater && !entity.isInLava &&
        !entity.elytraFlying && !entity.vehicle && windCharge() && items().some(item => item.name === 'mace' && item.slot !== 45) && roomAbove()
      beforeHeal?.()
      heal = { hungerOnly, oneGap: !hungerOnly && (ahead || distanceHeal), retreat: flee,
        air, launches: 0, prep: 0, ticks: 0, cooldown: 0, bite: null, previousSlot: bot.quickBarSlot }
      if (flee && !air && !retreatOrdered && advanced && target && distance <= 10 &&
          gapCooldown === 0 && (tryPearl || tryWeb || (knockback && distance <= 4))) {
        heal.opening = true
        run(async session => {
          const current = () => session === heal
          if (await tryPearl?.(target, current) || (current() && await tryWeb?.(target, current))) {
            if (current()) gapCooldown = 60
          } else if (current() && distance <= 4 && await knockback?.(target, current) && current()) {
            gapCooldown = 40
          }
          session.opening = false
        })
      } else if (!air || !entity.onGround) {
        beginEating(first)
      }
    }

    if ((heal.hungerOnly ? bot.food > LOW_HUNGER : hp >= safeHp) || bot.currentWindow) {
      abort()
    } else if (++heal.ticks > 400) {
      abort(60)
    } else {
      const launching = heal.air && tickAir(target) === true
      if (!heal.air && !heal.opening) move(heal.retreat ? target : null)
      if (!pending && !launching) tickEating(safeHp)
    }
    return Boolean(heal || pending)
  }

  return {
    tick,
    abort,
    handBusy: () => Boolean(pending),
    busy: () => Boolean(heal || pending),
    requestSyncHeal () { syncRequested = true }
  }
}
