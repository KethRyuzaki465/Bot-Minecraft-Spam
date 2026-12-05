'use strict'

const { steer, dropApproach } = require('./flight_steering')
const orbitalRod = require('./orbital_strike_controller')

const MACE = 'mace'
const ROCKET = 'firework_rocket'
const WIND = 'wind_charge'
const RAD = Math.PI / 180
const MACE_ENCHANT_WEIGHT = { density: 10, breach: 4, wind_burst: 6, smite: 1, fire_aspect: 1.5, unbreaking: 0.5 }
const flight = state => state?.kind === 'follow' || state?.kind === 'flight-smash'

module.exports = function createSpecialCombat (bot, { claim, aim, attack, blocked, recentlyHurt, velocityOf, groundOf }) {
  let action = null
  let pending = false
  let ended = false
  let retryAt = 0
  let windReady = 0
  let windMaceReady = 0
  let orbitalReady = 0

  const slot = name => bot.getEquipmentDestSlot(name)
  const worn = () => bot.inventory.slots[slot('torso')]
  const items = () => bot.inventory.items()
  const item = name => items().find(stack => stack.name === name)
  const rocketCount = () => items().filter(stack => stack.name === ROCKET).reduce((n, stack) => n + (stack.count ?? 1), 0)
  const usableElytra = stack => stack?.name === 'elytra' && (stack.durabilityUsed ?? 0) < (stack.maxDurability ?? 432) - 1
  const slowFall = entity => Boolean(entity.effects?.[bot.registry?.effectsByName?.SlowFalling?.id])
  const live = () => !ended && bot.entity && bot.health > 0 && !bot.currentWindow
  const openAbove = (entity, height) => !bot.world.raycast(
    entity.position.offset(0, entity.eyeHeight ?? 1.62, 0), entity.position.scaled(0).offset(0, 1, 0), height)

  function bestMace () {
    let best
    let bestScore = -Infinity
    for (const stack of items()) {
      if (stack.name !== MACE) continue
      const enchants = stack.enchants
      let score = 6
      for (const enchantment of Array.isArray(enchants) ? enchants : enchants?.enchantments ?? []) {
        const name = enchantment.name ?? bot.registry?.enchantments?.[enchantment.id]?.name
        const level = enchantment.level ?? enchantment.lvl
        score += name === 'mending' ? 5 : (MACE_ENCHANT_WEIGHT[name] ?? 0.3) * level
      }
      if (score > bestScore) {
        best = stack
        bestScore = score
      }
    }
    return best
  }

  function run (operation) {
    pending = true
    Promise.resolve().then(operation).catch(error => {
      if (action) action.cancelled = true
      if (!ended) bot.emit('error', error)
    }).finally(() => { pending = false })
  }

  async function equipHand (stack, state) {
    if (!stack || stack === bot.heldItem) return
    const start = bot.QUICK_BAR_START ?? 36
    if (bot.moveSlotItem && Number.isInteger(state.oldSlot) && stack.slot < start) {
      // Keep the original hotbar slot intact even when the bar is full.
      const slots = bot.inventory.slots
      const spare = slots.slice(start, start + 9).findIndex((entry, index) => !entry && index !== state.oldSlot)
      const hotbar = spare < 0 ? (state.oldSlot + 1) % 9 : spare
      await bot.moveSlotItem(stack.slot, start + hotbar)
      if (!ended) bot.setQuickBarSlot(hotbar)
    } else {
      await bot.equip(stack, 'hand')
    }
  }

  function use () {
    bot.activateItem()
    // Mineflayer sets this for every use, including instant items.
    bot.usingHeldItem = false
  }

  function valid (state) {
    return action === state && !state.cancelled && live() && state.target.isValid !== false
  }

  function restoreTorso (state) {
    if (!state.restoreTorso || worn()?.name !== 'elytra') return
    const original = state.chest && (bot.inventory.slots[state.chestSlot]?.name === state.chest.name
      ? bot.inventory.slots[state.chestSlot] : item(state.chest.name))
    const armor = original ?? (state.kind === 'flight-smash' ? items().find(stack => stack.name.endsWith('_chestplate')) : null)
    if (armor) return bot.equip(armor, 'torso')
    if (state.chestSlot != null && bot.moveSlotItem && !bot.inventory.slots[state.chestSlot]) {
      return bot.moveSlotItem(slot('torso'), state.chestSlot)
    }
    if (bot.inventory.firstEmptyInventorySlot?.() != null) return bot.unequip('torso')
  }

  function reset () {
    if (!action) return
    action.cancelled = true
    if (action.shield && live() && bot.usingHeldItem) bot.deactivateItem()
    action.shield = false
  }

  function cleanup (target) {
    if (!action || !action.cancelled) return false
    if (pending || !live()) return true
    const state = action
    if (flight(state) && bot.entity.elytraFlying && !bot.entity.onGround) {
      claim()
      const { position, velocity } = bot.entity
      const towards = target?.position
      const heading = towards && Math.hypot(towards.x - position.x, towards.z - position.z) > 2
        ? towards.offset(0, position.y - towards.y, 0) : position.plus(velocity.scaled(16))
      const course = steer(bot, heading.offset(0, -3, 0), -20, 15)
      if (course) look(course)
      return true
    }
    claim()
    run(async () => {
      try {
        await restoreTorso(state)
        if (live() && Number.isInteger(state.oldSlot)) bot.setQuickBarSlot(state.oldSlot)
        else if (live() && state.oldHand && bot.heldItem !== state.oldHand) await bot.equip(state.oldHand, 'hand')
      } finally {
        action = null
      }
    })
    return true
  }

  function look ({ yaw, pitch }) {
    bot.look(yaw, pitch, true).catch(error => bot.emit('error', error))
  }

  function finish (tick, delay = 20) {
    retryAt = tick + delay
    reset()
    return true
  }

  function reopenWings (state, now) {
    const wings = items().find(usableElytra)
    if (!wings || !bot.elytraFly) return false
    state.chestSlot = wings.slot
    state.recoverAt = now
    state.glideAt = now
    state.phase = 'recover'
    run(() => { if (valid(state)) return bot.equip(wings, 'torso') })
    return true
  }

  function tick (target, distance, following, now, inCombo) {
    if (action && ((action.kind === 'follow') !== following || action.entity !== bot.entity)) reset()
    if (action && !action.cancelled && action.target !== target) {
      if (flight(action) && bot.entity.elytraFlying && target && distance <= 50) {
        action.target = target
        action.phase = 'launch'
        action.start = now
        action.blockedTicks = 0
        action.detour = null
        action.reboundFlight = false
      } else reset()
    }
    if (cleanup(target) || pending) return true
    if (!live() || !target) return false
    const entity = bot.entity
    const { position, velocity, onGround } = entity
    const dy = position.y - target.position.y
    const aerial = target.elytraFlying || (groundOf(target) === false && dy < -3)

    if (!action) {
      if (now < retryAt || inCombo || bot.usingHeldItem || entity.isInWater || entity.isInLava || entity.isInWeb) return false
      const chest = worn()
      const elytra = usableElytra(chest) ? chest : items().find(usableElytra)
      const canFly = bot.elytraFly && elytra && (entity.elytraFlying || rocketCount() > 0)
      let kind
      let rod
      let spec
      if (following) {
        if (canFly && (entity.elytraFlying || ((target.elytraFlying || dy < -8) && distance >= 9 && openAbove(entity, 6)))) kind = 'follow'
      } else {
        if (now >= orbitalReady && onGround) {
          for (const stack of items()) {
            const candidate = orbitalRod(stack)
            if (!candidate) continue
            const [min, max, , overworld] = candidate.range
            if (distance >= min && distance <= max && (!overworld || bot.game?.dimension === 'overworld') &&
                (candidate.aim === 'forward' || aim(target, max + 2))) {
              rod = stack
              spec = candidate
              kind = 'orbital'
              break
            }
          }
        }
        if (!kind && bestMace() && !slowFall(entity)) {
          if (canFly && (entity.elytraFlying || (onGround && distance <= (aerial ? 50 : 40) &&
            rocketCount() >= (aerial ? 2 : 1) && openAbove(entity, 6) &&
            (aerial || openAbove(target, 6)) &&
            (chest?.name !== 'elytra' || items().some(stack => stack.name.endsWith('_chestplate')) ||
              bot.inventory.firstEmptyInventorySlot?.() != null)))) kind = 'flight-smash'
          else if (distance <= 7 && onGround && now >= Math.max(windReady, windMaceReady) && item(WIND) && openAbove(entity, 3)) kind = 'wind'
        }
      }
      if (!kind) return false
      claim()
      action = {
        target, kind, entity, oldSlot: bot.quickBarSlot, oldHand: bot.heldItem, chest,
        chestSlot: elytra === chest ? null : elytra?.slot,
        restoreTorso: ((kind === 'follow' || kind === 'flight-smash') && elytra !== chest) || kind === 'flight-smash',
        start: now, rocketAt: now, peak: position.y, wasAirborne: !onGround, phase: 'launch', spec
      }
      const state = action
      if (kind === 'wind') run(() => { if (valid(state)) return equipHand(item(WIND), state) })
      else if (kind === 'orbital') {
        orbitalReady = now + 200
        run(() => { if (valid(state)) return equipHand(rod, state) })
      } else if (elytra !== chest) run(() => { if (valid(state)) return bot.equip(elytra, 'torso') })
      return true
    }

    claim()
    const state = action
    if (state.kind === 'orbital') return tickOrbital(state, now)
    if (entity.isInWater || entity.isInLava || entity.isInWeb || now - state.start > (state.kind === 'wind' ? 80 : 200)) return finish(now)
    if (!onGround) state.wasAirborne = true
    if (onGround && state.wasAirborne) return finish(now, state.hitAt != null ? 10 : state.kind === 'flight-smash' ? 6 : 20)

    if (state.kind === 'wind' && (state.phase === 'launch' || state.phase === 'wind-fire')) {
      if (bot.heldItem?.name !== WIND) return finish(now)
      look({ yaw: entity.yaw ?? 0, pitch: -80 * RAD })
      if (state.phase === 'launch') {
        state.phase = 'wind-fire'
        bot.setControlState('jump', true)
        return true
      }
      state.phase = 'smash'
      windReady = now + 10
      run(async () => {
        if (!valid(state)) return
        use()
        await equipHand(bestMace(), state)
      })
      return true
    }

    if (state.phase === 'drop') {
      if (entity.elytraFlying) return now - state.dropAt > 12 ? finish(now) : true
      state.phase = 'smash'
      state.peak = position.y
    }

    if (state.phase === 'rebound') {
      if (now - state.hitAt > 6) return finish(now, 10)
      if (velocity.y < 0.35) return true
      state.stunnedAt = undefined
      if (state.kind === 'flight-smash' && reopenWings(state, now)) {
        state.reboundFlight = true
        state.start = now
        return true
      }
      state.phase = 'smash'
      state.peak = position.y
    }

    if (state.phase === 'recover') {
      if (!entity.elytraFlying) {
        if (!usableElytra(worn()) || now - state.recoverAt > 10) return finish(now, 6)
        if (now >= state.glideAt) {
          state.glideAt = now + 3
          run(() => { if (valid(state)) return bot.elytraFly() })
        }
        return true
      }
      state.phase = dy >= 3.5 && velocity.y <= 0 ? 'dive' : 'launch'
      state.stalled = 0
      state.blockedTicks = 0
      state.detour = null
    }

    if (state.phase === 'smash') {
      const approach = dropApproach(entity, target, velocityOf(target))
      const dx = approach.x - position.x
      const dz = approach.z - position.z
      const miss = Math.hypot(dx, dz)
      if (miss > 0.55) {
        look({ yaw: Math.atan2(-dx, -dz), pitch: 0 })
        bot.setControlState('forward', true)
      }
      if (onGround) return now - state.start > 16 ? finish(now) : true
      state.peak = Math.max(state.peak, position.y)
      if (entity.elytraFlying || slowFall(entity) || velocity.y >= 0 || state.peak - position.y <= 1.5) return true
      const strike = aim(target)
      if (!strike) {
        if (state.kind === 'flight-smash' && velocity.y < -0.45 && dy < 8 && (miss > 3 || dy < 3)) {
          reopenWings(state, now)
        }
        return true
      }
      const inFront = target.yaw == null ||
        -Math.sin(target.yaw) * (position.x - target.position.x) - Math.cos(target.yaw) * (position.z - target.position.z) >= 0
      const mace = bestMace()
      const axe = blocked(target) === 'shield' && inFront && now - (state.stunnedAt ?? -Infinity) > 3
        ? items().find(stack => stack.name.endsWith('_axe')) : null
      if (axe && recentlyHurt(target)) return true
      const weapon = axe ?? mace
      if (!weapon) return true
      bot.lookAt(strike, true).catch(error => bot.emit('error', error))
      bot.setControlState('forward', false)
      run(async () => {
        await equipHand(weapon, state)
        if (!valid(state) || bot.entity.onGround || bot.heldItem?.name !== weapon.name) return
        const point = aim(target)
        if (!point) return
        await bot.lookAt(point, true)
        if (!valid(state) || bot.entity.onGround || bot.entity.velocity.y >= 0 || bot.entity.elytraFlying) return
        if (axe) bot.setControlState('sprint', true)
        attack(target)
        if (weapon.name === MACE) {
          if (state.kind === 'wind') windMaceReady = now + 40
          state.hitAt = now
          state.phase = 'rebound'
        } else {
          state.stunnedAt = now
          if (valid(state) && !bot.entity.onGround) await equipHand(bestMace(), state)
        }
      })
      return true
    }

    if (!usableElytra(worn())) return finish(now)
    if (onGround) {
      bot.setControlState('jump', true)
      return true
    }
    if (!entity.elytraFlying) {
      if (now - state.start > 24 || state.glided || entity.effects?.[bot.registry?.effectsByName?.Levitation?.id]) return finish(now)
      if (velocity.y <= 0 && now >= (state.glideAt ?? 0)) {
        state.glideAt = now + 4
        run(() => bot.elytraFly())
      }
      return true
    }
    state.glided = true
    state.stalled = velocity.norm() < 0.08 ? (state.stalled ?? 0) + 1 : 0
    if (state.stalled >= 10) return finish(now)
    if (state.kind === 'follow' && !target.elytraFlying && groundOf(target) && distance < 10) return finish(now)
    const follow = state.kind === 'follow'
    const gap = Math.hypot(position.x - target.position.x, position.z - target.position.z)
    if (!follow && state.phase === 'launch' && (state.reboundFlight
      ? dy >= 10 || velocity.y <= 0
      : dy >= (aerial ? 7 : 12) || (state.boosted && velocity.y < -0.05 && dy >= 5))) state.phase = 'dive'
    const climb = !follow && state.phase === 'launch'
    if (!climb) state.reboundFlight = false
    if (climb && velocity.y < -0.05 && !bot.fireworkRocketDuration && now >= state.rocketAt && !item(ROCKET)) {
      return finish(now, 6)
    }
    const targetVelocity = velocityOf(target)
    const approach = dropApproach(entity, target, targetVelocity)
    const aligned = Math.hypot(approach.x - position.x, approach.z - position.z) <= 2.4
    // The chest swap stops rocket thrust but preserves upward momentum.
    if (!follow && !climb && aligned && dy >= 9 && velocity.y > 0.35 && bot.fireworkRocketDuration > 0) {
      const brake = steer(bot, target.position.offset(0, 2, 0), -80, -65, dy - 3)
      if (brake?.clear) {
        look(brake)
        return true
      }
    }
    if (!follow && !climb && dy >= 3.5 && dy <= 14 && aligned && aim(target, distance + 1)) {
      state.phase = 'drop'
      state.dropAt = now
      run(async () => {
        await restoreTorso(state)
        if (valid(state)) await equipHand(bestMace(), state)
      })
      return true
    }
    if (!follow && !climb && dy < 3 && !aerial) return finish(now, 6)
    const crossing = !follow && !climb && (aerial || gap > 9) && !aligned
    const leadTicks = Math.min(4, 4 / Math.max(1, Math.hypot(targetVelocity.x, targetVelocity.z)))
    const lead = target.position.offset(targetVelocity.x * leadTicks, 0, targetVelocity.z * leadTicks)
    const goal = follow ? lead.offset(0, 8, 0)
      : climb ? lead.offset(0, dy + Math.max(14, gap * 3), 0)
        : crossing ? lead.offset(0, dy + (dy < 7 ? 3 : -1), 0) : approach.offset(0, 2, 0)
    const course = steer(bot, goal, follow ? -45 : -70, climb ? 80 : 45,
      follow || climb || crossing ? 24 : Math.max(2, dy - 1))
    if (!course) {
      state.blockedTicks = (state.blockedTicks ?? 0) + 1
      return state.blockedTicks >= 10 ? finish(now) : true
    }
    state.blockedTicks = 0
    if (course.clear) state.detour = null
    else if (!state.detour || distance < state.detour.distance - 0.5) state.detour = { distance, since: now }
    else if (now - state.detour.since >= 20) return finish(now, 6)
    look(course)
    if (((climb && !state.reboundFlight) || (follow && distance > 9) || (aerial && crossing && dy < 7)) &&
        course.clear && now >= state.rocketAt && !bot.fireworkRocketDuration && item(ROCKET)) {
      state.rocketAt = now + (follow ? 40 : 20)
      run(async () => {
        await equipHand(item(ROCKET), state)
        if (valid(state) && bot.entity.elytraFlying && bot.heldItem?.name === ROCKET) {
          use()
          state.boosted = true
        }
      })
    } else if (!follow && !climb && bot.heldItem?.name !== MACE) {
      run(() => { if (valid(state)) return equipHand(bestMace(), state) })
    }
    return true
  }

  function tickOrbital (state, now) {
    const { target, spec } = state
    if (state.phase === 'run') {
      if (now >= state.until) return finish(now, 0)
      const away = bot.entity.position.minus(state.strike)
      look({ yaw: Math.atan2(-away.x, -away.z), pitch: 0 })
      bot.setControlState('forward', true)
      bot.setControlState('sprint', true)
      return true
    }
    if (state.phase === 'shield') {
      if (now >= state.until || !bot.usingHeldItem) return finish(now, 0)
      look({ yaw: bot.entity.yaw ?? 0, pitch: -Math.PI / 2 })
      return true
    }
    if (spec.aim === 'forward') look({ yaw: bot.entity.yaw ?? 0, pitch: 0 })
    else bot.lookAt(target.position.offset(0, spec.aim === 'entity' ? target.eyeHeight ?? 1.6 : -0.1, 0), true)
      .catch(error => bot.emit('error', error))
    if (state.phase === 'hold') {
      if (now < state.until) return true
      if (spec.range[2]) {
        state.phase = 'run'
        state.strike = target.position.clone()
        state.until = now + spec.range[2]
      } else if (spec.aim === 'forward' && item('shield')) {
        state.phase = 'shield'
        state.until = now + 60
        run(async () => {
          await equipHand(item('shield'), state)
          if (valid(state) && bot.heldItem?.name === 'shield') {
            bot.activateItem()
            state.shield = true
          }
        })
      } else return finish(now, 0)
      return true
    }
    if (now < (state.nextCast ?? now)) return true
    const charged = orbitalRod(bot.heldItem)
    if (state.casts && (!charged || !spec.tagged)) {
      state.phase = 'hold'
      state.until = now + (spec.aim === 'forward' ? 0 : 4)
      return true
    }
    if (!charged || (state.casts ?? 0) >= 4) return finish(now, 0)
    state.casts = (state.casts ?? 0) + 1
    state.nextCast = now + 4
    run(() => { if (valid(state)) use() })
    return true
  }

  return {
    tick, reset, cleanup,
    pursuitTarget: () => !action?.cancelled && action?.kind === 'flight-smash' ? action.target : null,
    active: () => Boolean(action),
    pending: () => pending,
    windCooldown: (until) => { windReady = until },
    end () { ended = true; reset() }
  }
}
