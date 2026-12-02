'use strict'

const { GoalFollow } = require('mineflayer-pathfinder').goals
const createHealingRetreat = require('./healing_retreat')
const BunnyHopController = require('./bunny_hop_controller')
const WTapController = require('./w_tap_controller')
const SwingReach = require('./swing_reach')
const StrafeController = require('./strafe_controller')

const APPROACH = 3
const BACKSTEP = 2
const SPRINT_HOLD = 150
const SPRINT_RELEASE = 170
const HEALING_HEALTH = 10
const HEALING_SPRINT_MS = 600
const HEALING_APPLES = ['enchanted_golden_apple', 'golden_apple']
const TOTEM = 'totem_of_undying'
const SHIELD = 'shield'
const SWORD_MATERIALS = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite']
const ARMOR_SLOTS = [['helmet', 'head'], ['chestplate', 'torso'], ['leggings', 'legs'], ['boots', 'feet']]

module.exports = function installCombat (bot, excludedNames, travel, reachFlips = 0, clock = () => performance.now(), random = Math.random) {
  const excluded = new Set([...excludedNames, bot.username])
  const bunnyHop = new BunnyHopController(bot, random)
  const wTap = new WTapController()
  const swingReach = new SwingReach(bot, random, reachFlips)
  const strafe = new StrafeController(random)
  const metadataKeys = bot.registry?.entitiesByName?.player?.metadataKeys ?? []
  const useFlags = metadataKeys.indexOf('living_entity_flags')
  const healthKey = metadataKeys.indexOf('health')
  const absorptionKey = metadataKeys.indexOf('player_absorption')
  const swings = new WeakMap()
  const hurts = new WeakMap()
  let mode = 'loot'
  let playerName = null
  let recovery = null
  let nextHealAt = -Infinity
  let retreatMovement = null
  let finishSprint = null
  let upkeep = null
  let ended = false
  let handBusy = false
  let lastAttack = -Infinity
  let lastSwap = -Infinity
  let targetEntity = null
  let sprintHitTarget = null
  let previousFeetY = null
  let sample = null
  let critUntil = null
  let attackQueued = null
  let ownedGoal = null
  let goalKey = null
  let controlling = false
  let recentAttacker = null
  let tickNumber = 0
  let read = null
  let comboHitsLeft = 0
  let shielding = false
  let shieldUntil = 0
  let shieldRetryAt = 0
  let shieldDisabledUntil = 0
  let shieldPunishUntil = 0
  let shieldBaitAt = 0
  let dodgeUntil = 0
  let jumpResetAt = 0

  function stopPath () {
    const pathfinder = bot.pathfinder
    if (ownedGoal && pathfinder.goal === ownedGoal) {
      pathfinder.setGoal(null)
    }
    if (ownedGoal) bunnyHop.reset()
    ownedGoal = goalKey = null
  }

  function moveTo (key, makeGoal, movements, dynamic = false) {
    const pathfinder = bot.pathfinder
    if (ownedGoal && key === goalKey && pathfinder.goal === ownedGoal) return
    if (pathfinder.movements !== movements) pathfinder.setMovements(movements)
    ownedGoal = makeGoal()
    goalKey = key
    pathfinder.setGoal(ownedGoal, dynamic)
  }

  function release () {
    stopPath()
    lowerShield()
    if (controlling) bot.clearControlStates()
    controlling = false
    targetEntity = null
    read = null
    sprintHitTarget = null
    comboHitsLeft = 0
    dodgeUntil = 0
    wTap.onAttack()
    previousFeetY = null
    sample = null
    attackQueued = null
    critUntil = null
  }

  function follow (target, distance, following = false) {
    critUntil = null
    lowerShield()
    controlling = false
    moveTo(target, () => new GoalFollow(target, following ? 2.5 : 1), travel, true)
    bunnyHop.tick(distance > 6 && bot.pathfinder.isMoving())
  }

  function activeItem (entity) {
    const flags = entity.metadata?.[useFlags]
    if (!(flags & 1)) return null
    return (flags & 2) ? entity.equipment?.[1] : entity.heldItem
  }

  function isEating (item) {
    return item && (item.name === 'potion' || bot.registry?.foodsByName?.[item.name])
  }

  function isAttackable (name, player) {
    const { entity, gamemode } = player
    return !excluded.has(name) && entity?.position && entity.isValid !== false &&
      (entity.metadata?.[healthKey] ?? 1) > 0 && gamemode !== 1 && gamemode !== 'creative' &&
      gamemode !== 3 && gamemode !== 'spectator'
  }

  function findTarget (now = clock(), reach = 0) {
    let target = null
    let distance = Infinity
    let score = Infinity
    let ping = 0
    let attacker = null
    let following = false
    let nearby = 0
    for (const [name, player] of Object.entries(bot.players)) {
      const entity = player.entity
      if (name === bot.username || !entity?.position || entity.isValid === false) continue
      const gap = bot.entity.position.distanceTo(entity.position)
      const matchesOrder = playerName !== null && name.toLowerCase() === playerName
      const attackable = isAttackable(name, player)
      if (attackable && gap <= reach) nearby++
      if (attackable && recentAttacker?.entity === entity && now < recentAttacker.until) {
        attacker = { target: entity, distance: gap, ping: player.ping ?? 0 }
      }
      if (mode === 'follow' ? !matchesOrder || player.gamemode === 3 || player.gamemode === 'spectator'
        : !attackable || (playerName !== null && !matchesOrder)) continue
      const priority = gap - (isEating(activeItem(entity)) ? 20 : 0) -
        ((entity.metadata?.[healthKey] ?? Infinity) <= 6 ? 10 : 0)
      if (priority < score) {
        target = entity
        distance = gap
        score = priority
        ping = player.ping ?? 0
        following = mode === 'follow'
      }
    }
    if (attacker && mode === 'combat' && (playerName === null || attacker.distance <= 8)) {
      return { ...attacker, nearby, following: false }
    }
    if (attacker && following && attacker.target !== target && attacker.target.position.distanceTo(target.position) <= 32) {
      return { ...attacker, nearby, following: false }
    }
    return { target, distance, ping, nearby, following }
  }

  function readOpponent (target, time, dx, dz, gap) {
    const { x, y, z } = target.position
    let radial = 0
    let speed = 0
    let vertical = target.onGround === false ? target.velocity?.y ?? 0 : 0
    if (sample && gap > 0.01 && time > sample.time && time - sample.time <= 250) {
      const scale = 50 / Math.max(50, time - sample.time)
      const vx = (x - sample.x) * scale
      const vz = (z - sample.z) * scale
      speed = Math.hypot(vx, vz)
      if (speed <= 2) {
        radial = (vx * dx + vz * dz) / gap
        vertical = (y - sample.y) * scale || vertical
      }
    }
    sample = { x, y, z, time }
    const item = activeItem(target)
    const blocking = item?.name === SHIELD
    const swing = swings.get(target) ?? -Infinity
    if (blocking && !read.blocking) read.blockingSince = tickNumber
    if (read.blocking && !blocking) read.punishUntil = tickNumber + 5
    if (swing > read.swing && time - swing < 200) read.answerUntil = tickNumber + 4
    read.blocking = blocking
    read.swing = swing
    return {
      blocking,
      shieldRead: blocking && tickNumber > read.blockingSince,
      vertical,
      descending: vertical < -0.08,
      fleeing: speed >= 0.12 && radial > 0.5 * speed,
      advancing: radial < -0.05,
      eating: isEating(item),
      finishable: (target.metadata?.[healthKey] ?? Infinity) + (target.metadata?.[absorptionKey] ?? 0) <= 10
    }
  }

  function opponentCharge (target, now) {
    const swungAt = swings.get(target)
    if (swungAt === undefined) return 0
    return Math.min(1, (now - swungAt) / (target.heldItem?.name?.endsWith('_axe') ? 1250 : 625))
  }

  function lowerShield () {
    if (!shielding) return
    shielding = false
    bot.deactivateItem()
    shieldRetryAt = tickNumber + 2
  }

  function holdShield (target, distance, charge, combo, opponent, now, aim) {
    const offhand = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]
    if (combo || charge >= 0.95 || offhand?.name !== SHIELD || distance > 3.5 || now < shieldDisabledUntil ||
        handBusy || bot.currentWindow || (shielding && tickNumber >= shieldUntil)) {
      lowerShield()
      return false
    }
    const bait = charge >= 0.3 && charge <= 0.6 && opponentCharge(target, now) >= 0.6 && !opponent.eating
    if (!shielding && bait && !bot.usingHeldItem && tickNumber >= Math.max(shieldRetryAt, shieldBaitAt)) {
      bot.activateItem(true)
      shielding = true
      shieldUntil = tickNumber + 4 + Math.floor(random() * 4)
      shieldBaitAt = tickNumber + 60
    }
    if (!shielding) return false
    bot.clearControlStates()
    pointAt(aim)
    return true
  }

  function dodgeDive (entity, target, gap, dx, dz, vertical) {
    const height = target.position.y - entity.position.y
    const held = target.heldItem?.name
    const offhand = target.equipment?.[1]?.name
    if (height >= 3 && gap <= 3.5 && vertical < -0.3 &&
        (held === 'mace' || offhand === 'mace' || held?.endsWith('_spear') || offhand?.endsWith('_spear'))) {
      if (tickNumber >= dodgeUntil - 5) dodgeUntil = tickNumber + 10
    }
    if (tickNumber >= dodgeUntil) return false
    lowerShield()
    stopPath()
    controlling = true
    sprintHitTarget = null
    critUntil = null
    setAdvance(false, false)
    if (gap >= 0.01) {
      const feet = entity.position.offset(-dx / gap, 0, -dz / gap).floored()
      const floor = bot.blockAt(feet.offset(0, -1, 0), false)
      const room = [0, 1].every(y => bot.blockAt(feet.offset(0, y, 0), false)?.shapes.length === 0)
      if (room && floor?.shapes.length && !['magma_block', 'campfire', 'soul_campfire', 'cactus'].includes(floor.name)) {
        bot.setControlState('back', true)
      }
    }
    pointAt(target.position.offset(0, target.height * 0.5, 0))
    return true
  }

  function tryJumpReset (entity, target, now, charge, distance, dx, dz, gap) {
    if (charge >= 0.7 || !entity.onGround || entity.isInWater || entity.isInWeb || entity.isInLava ||
        handBusy || bot.usingHeldItem || bot.jumpQueued || tickNumber < jumpResetAt ||
        distance > 3.5 || gap < 0.01 || opponentCharge(target, now) < 0.85) return
    const yaw = target.yaw
    const facing = (Math.sin(yaw) * dx + Math.cos(yaw) * dz) / distance
    const headroom = bot.blockAt(entity.position.offset(0, entity.height + 0.5, 0), false)
    if (facing >= 0.7 && headroom?.shapes.length === 0) {
      jumpResetAt = tickNumber + 15
      jumpOnce()
    }
  }

  function tick () {
    tickNumber++
    if (mode === 'loot' || attackQueued) return
    const entity = bot.entity
    if (!entity || bot.health <= 0) return release()
    if (recovery) {
      if (!retreatMovement?.()) finishSprint?.()
      return
    }
    if (!upkeep && !handBusy && !bot.currentWindow && bot.health < HEALING_HEALTH && clock() >= nextHealAt) {
      const apple = healingApple(bot.inventory.items())
      if (apple) {
        startHealing(apple).catch(error => bot.emit('error', error))
        return
      }
    }
    const now = clock()
    const maxReach = swingReach.serverReach(entity)
    const { target, distance, following, nearby, ping } = findTarget(now, maxReach)
    if (!target) return release()
    if (following) {
      if (targetEntity) release()
      return follow(target, distance, true)
    }
    const feetY = entity.position.y
    const falling = previousFeetY !== null && feetY < previousFeetY && !entity.onGround && entity.velocity.y < 0
    previousFeetY = feetY
    if (target !== targetEntity) {
      targetEntity = target
      sprintHitTarget = null
      comboHitsLeft = 0
      wTap.onAttack()
      sample = null
      critUntil = null
      dodgeUntil = 0
      read = { blocking: false, swing: swings.get(target) ?? -Infinity, hold: 0, punishUntil: 0, answerUntil: 0 }
    }
    const weapon = bot.heldItem?.name ?? ''
    const sword = weapon.endsWith('_sword')
    const axe = weapon.endsWith('_axe')
    const readyIn = now - Math.max(lastAttack, lastSwap)
    const charge = Math.min(1, readyIn / 625)
    const { x, z } = target.position
    const dx = x - entity.position.x
    const dz = z - entity.position.z
    const gap = Math.hypot(dx, dz)
    const opponent = readOpponent(target, now, dx, dz, gap)
    if (!bot.currentWindow && dodgeDive(entity, target, gap, dx, dz, opponent.vertical)) return
    const strikeReach = sword ? swingReach.tick(charge, maxReach) : maxReach
    const strikeAim = swingReach.aim(entity, target, strikeReach)
    const aim = strikeAim ?? (strikeReach < maxReach ? swingReach.aim(entity, target, maxReach) : null)
    if (!aim) return follow(target, distance)
    const webbed = !entity.isInWeb && bot.blockAt(target.position, false)?.name === 'cobweb'

    const wasSprinting = bot.getControlState('sprint')
    stopPath()
    controlling = true
    const { velocity } = entity
    const knockedBack = now - (hurts.get(entity) ?? -Infinity) < 500 &&
      Math.hypot(velocity.x, velocity.z) > 0.15 && velocity.x * dx + velocity.z * dz < 0
    if (sword && knockedBack && charge < 0.92) {
      lowerShield()
      sprintHitTarget = null
      read.hold = 0
      setAdvance(false, false)
      pointAt(aim)
      return
    }
    const sinceAttack = now - lastAttack
    const combo = !webbed && sprintHitTarget === target && comboHitsLeft > 0 && sinceAttack <= 1000
    const swingCharge = combo && ping > 100 ? 0.98 : 0.95
    if (!webbed && (sword || axe) && holdShield(target, distance, axe ? Math.min(1, readyIn / 1250) : charge, combo, opponent, now, aim)) return
    lowerShield()
    if (sword && !webbed && !bot.currentWindow) tryJumpReset(entity, target, now, charge, distance, dx, dz, gap)
    const tap = sword && combo && wTap.shouldStopSprint(charge)
    // Leave sprint off for a physics frame if charge jumped past the release window.
    const stopForTap = tap && wasSprinting
    const holdingSprint = combo && entity.onGround && sinceAttack < SPRINT_HOLD
    const { fleeing, advancing } = opponent
    const holding = holdingSprint && !advancing && distance >= BACKSTEP
    const releasing = tap || (sinceAttack < (combo ? SPRINT_HOLD + SPRINT_RELEASE : SPRINT_RELEASE) && !holding && !fleeing)
    const still = webbed || critUntil !== null
    const forward = !still && !releasing && (holding || fleeing || !strikeAim || distance > APPROACH)
    const back = !still && (releasing ? advancing : distance < BACKSTEP && !forward)
    const sideways = !still && !releasing && !forward
    const offset = strafe.yawOffset(combo ? 34 : 18)
    const left = offset > 0
    const slope = Math.tan(offset)
    const movementAim = forward && !fleeing && !holding
      ? aim.offset(-dz * slope, 0, dx * slope)
      : aim

    bot.setControlState('forward', forward)
    bot.setControlState('back', back)
    bot.setControlState('left', sideways && left)
    bot.setControlState('right', sideways && !left)
    bot.setControlState('sprint', forward && !releasing)

    const attackReady = sword ? wTap.canAttack(charge) && charge >= swingCharge : readyIn >= (axe ? 1250 : 1000)
    const barStart = bot.QUICK_BAR_START ?? 36
    const axeSlot = sword && opponent.shieldRead && Number.isInteger(bot.quickBarSlot)
      ? bot.inventory.slots.slice(barStart, barStart + 9).findIndex(item => item?.name.endsWith('_axe'))
      : -1
    const shieldDisable = opponent.shieldRead && (axeSlot >= 0 || axe) && attackReady
    const recentHurt = now - (hurts.get(target) ?? -Infinity)
    const forceCrit = sword && (webbed || (entity.onGround && tickNumber < shieldPunishUntil))
    const groundSword = sword && entity.onGround && !forceCrit && critUntil === null
    const punish = groundSword && (tickNumber < read.punishUntil || tickNumber < read.answerUntil || opponent.eating)
    const sweep = groundSword && !combo && !punish && nearby >= 2 &&
      !Object.entries(bot.players).some(([name, player]) => name !== bot.username && excluded.has(name) &&
        player.entity?.position?.distanceTo(target.position) <= 2)
    const pin = groundSword && !punish && opponent.finishable && fleeing
    const waitForLanding = !still && !falling && !shieldDisable && !punish && !pin && opponent.descending && read.hold < 6
    if (handBusy || bot.usingHeldItem || bot.currentWindow || !strikeAim || !attackReady || (sweep && charge < 1)) {
      critUntil = null
    } else if (waitForLanding) {
      read.hold++
    } else if ((!opponent.blocking || shieldDisable) && (!stopForTap || shieldDisable) &&
        (shieldDisable ? recentHurt >= 500
          : !sword || punish || sweep || pin || prepareSwordStrike(entity, gap, now, forward, falling, forceCrit, webbed))) {
      if (shieldDisable || punish) setAdvance(true, true)
      if (sweep || pin || (sword && falling)) setAdvance(pin, false)
      const sprintHit = sword && entity.onGround && bot.getControlState('sprint')
      pointAt(strikeAim)
      // Mineflayer sends this physics frame's position and look after emitting physicsTick.
      const swing = () => {
        if (attackQueued !== swing) return
        attackQueued = null
        critUntil = null
        if (handBusy || bot.usingHeldItem || bot.currentWindow || bot.health <= 0 || target.isValid === false) return
        const originalSlot = bot.quickBarSlot
        if (axeSlot >= 0) bot.setQuickBarSlot(axeSlot)
        try {
          bot.attack(target)
        } finally {
          if (axeSlot >= 0) bot.setQuickBarSlot(originalSlot)
        }
        lastAttack = now
        sprintHitTarget = sprintHit && !shieldDisable ? target : null
        comboHitsLeft = !sprintHitTarget || ping > 200 ? 0 : combo ? comboHitsLeft - 1 : 3 + Math.floor(random() * 4)
        read.hold = 0
        read.punishUntil = read.answerUntil = 0
        wTap.onAttack()
        swingReach.onAttack()
        strafe.onAttack()
      }
      attackQueued = swing
      queueMicrotask(() => {
        try { swing() } catch (error) { bot.emit('error', error) }
      })
      return
    }
    pointAt(movementAim)
  }

  function pointAt (aim) {
    bot.lookAt(aim, true).catch(error => bot.emit('error', error))
  }

  function setAdvance (forward, sprint) {
    bot.setControlState('forward', forward)
    bot.setControlState('back', false)
    bot.setControlState('left', false)
    bot.setControlState('right', false)
    bot.setControlState('sprint', sprint)
  }

  function jumpOnce () {
    bot.setControlState('jump', true)
    bot.setControlState('jump', false)
  }

  function prepareSwordStrike (entity, distance, now, pursuing, falling, forceCrit, webbed) {
    if ((critUntil !== null || forceCrit || (distance <= 2.2 && !pursuing)) &&
        !entity.isInWater && !entity.isInLava && !entity.isInWeb && !entity.elytraFlying) {
      if (falling) return true
      if (webbed && Math.hypot(entity.velocity.x, entity.velocity.z) >= 0.05) return false
      if (critUntil === null && entity.onGround && bot.blockAt(entity.position.offset(0, entity.height + 0.5, 0))?.shapes.length === 0) {
        critUntil = now + 450
        shieldPunishUntil = 0
        setAdvance(false, false)
        jumpOnce()
        return false
      }
      if (critUntil !== null && now < critUntil) return false
    }
    if (!webbed && entity.onGround && distance >= BACKSTEP) {
      bot.setControlState('forward', true)
      bot.setControlState('sprint', true)
    }
    return true
  }

  async function withHand (action) {
    handBusy = true
    try {
      await action()
    } finally {
      handBusy = false
    }
  }

  async function consumeHeld () {
    try {
      await bot.consume()
    } catch (error) {
      if (bot.usingHeldItem) bot.deactivateItem()
      throw error
    }
  }

  async function heal (apple) {
    try {
      release()
      if (bot.pathfinder.goal) bot.pathfinder.setGoal(null)
      bot.clearControlStates()
      if (mode === 'combat') {
        const retreat = createHealingRetreat(bot)
        retreatMovement = () => retreat(findTarget().target, finishSprint !== null)
        controlling = true
        retreatMovement()
      }
      await bot.equip(apple, 'hand')
      if (retreatMovement && bot.health > 0 && !ended) {
        await new Promise(resolve => {
          finishSprint = () => {
            clearTimeout(timer)
            finishSprint = null
            resolve()
          }
          const timer = setTimeout(finishSprint, bot.health <= 6 ? 200 : HEALING_SPRINT_MS)
          if (!retreatMovement()) finishSprint()
        })
        if (!ended) bot.setControlState('sprint', false)
      }
      if (!ended && bot.health > 0) await consumeHeld()
    } finally {
      finishSprint?.()
      retreatMovement = null
      lastSwap = clock()
      nextHealAt = lastSwap + 2000
      release()
    }
  }

  function healingApple (items) {
    return items.find(item => item.name === HEALING_APPLES[0]) ?? items.find(item => item.name === HEALING_APPLES[1])
  }

  function startHealing (apple) {
    recovery = withHand(() => heal(apple)).finally(() => { recovery = null })
    return recovery
  }

  async function maintainInventory (foodNames, weaponKeywords) {
    const alreadyHealing = recovery !== null
    if (alreadyHealing) await recovery
    if (!bot.entity || bot.health <= 0 || bot.currentWindow || ended) return
    const items = bot.inventory.items()
    if (mode === 'combat' || mode === 'follow') {
      const preferred = items.find(item => item.name === TOTEM) ?? items.find(item => item.name === SHIELD)
      const offhand = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]
      if (preferred && preferred.name !== offhand?.name && offhand?.name !== TOTEM) {
        try {
          lowerShield()
          await withHand(() => bot.equip(preferred, 'off-hand'))
        } catch (error) {
          bot.emit('error', error)
        }
      }
    }

    if (ended || bot.health <= 0 || bot.currentWindow) return
    const apple = !alreadyHealing && bot.health < HEALING_HEALTH && clock() >= nextHealAt && healingApple(items)
    if (apple) {
      await startHealing(apple)
    } else if (!alreadyHealing && bot.food <= 14) {
      const food = items.find(item => foodNames.includes(item.name))
      if (food) {
        lowerShield()
        await withHand(async () => {
          await bot.equip(food, 'hand')
          lastSwap = clock()
          await consumeHeld()
        })
      }
    }

    if (ended || bot.health <= 0 || bot.currentWindow) return
    const weapons = []
    for (const item of items) {
      const armor = ARMOR_SLOTS.find(([name]) => item.name.includes(name))
      if (armor) {
        const [, destination] = armor
        if (!bot.inventory.slots[bot.getEquipmentDestSlot(destination)]) await bot.equip(item, destination)
      } else if (weaponKeywords.some(keyword => item.name.includes(keyword))) {
        weapons.push(item)
      }
    }
    let weapon = weapons.at(-1)
    if (mode === 'combat') {
      let bestRank = -2
      for (const item of weapons) {
        if (!item.name.endsWith('_sword')) continue
        const rank = SWORD_MATERIALS.indexOf(item.name.slice(0, -6))
        if (rank <= bestRank) continue
        bestRank = rank
        weapon = item
      }
    }
    if (weapon && weapon.name !== bot.heldItem?.name) {
      lowerShield()
      await withHand(async () => {
        await bot.equip(weapon, 'hand')
        lastSwap = clock()
      })
    }
  }

  function onTick () {
    try { tick() } catch (error) { bot.emit('error', error) }
  }

  function onSwing (entity) {
    if (entity && entity !== bot.entity) swings.set(entity, clock())
  }

  function onHurt (entity, source) {
    if (!entity) return
    const now = clock()
    hurts.set(entity, now)
    if (entity !== bot.entity || !source || mode === 'loot') return
    for (const [name, player] of Object.entries(bot.players)) {
      if (player.entity === source && isAttackable(name, player)) {
        recentAttacker = { entity: source, until: now + 5000 }
        break
      }
    }
  }

  function onCooldown ({ cooldownGroup, cooldownTicks }) {
    if (cooldownGroup !== 'minecraft:shield' && cooldownGroup !== 'shield') return
    shieldDisabledUntil = clock() + cooldownTicks * 50
    if (shielding && cooldownTicks > 0) shieldPunishUntil = tickNumber + 8
  }

  bot.on('physicsTick', onTick)
  bot.on('entitySwingArm', onSwing)
  bot.on('entityHurt', onHurt)
  bot._client?.on('set_cooldown', onCooldown)
  bot.once('end', () => {
    ended = true
    retreatMovement = null
    finishSprint?.()
    bot.removeListener('physicsTick', onTick)
    bot.removeListener('entitySwingArm', onSwing)
    bot.removeListener('entityHurt', onHurt)
    bot._client?.removeListener('set_cooldown', onCooldown)
    shielding = false
    attackQueued = null
  })
  return {
    setMode (nextMode, name) {
      retreatMovement = null
      finishSprint?.()
      release()
      recentAttacker = null
      mode = nextMode
      playerName = name ?? null
    },
    upkeep (foodNames, weaponKeywords) {
      upkeep ??= maintainInventory(foodNames, weaponKeywords).finally(() => { upkeep = null })
      return upkeep
    }
  }
}
