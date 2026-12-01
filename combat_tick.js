'use strict'

const { GoalFollow } = require('mineflayer-pathfinder').goals
const createHealingRetreat = require('./healing_retreat')

const REACH = 4
const APPROACH = 3
const BACKSTEP = 2
const STRAFE_SLOPE = Math.tan(18 * Math.PI / 180)
const SPRINT_HOLD = 150
const SPRINT_RELEASE = 170
const HEALING_HEALTH = 10
const HEALING_SPRINT_MS = 600
const HEALING_APPLES = ['enchanted_golden_apple', 'golden_apple']
const TOTEM = 'totem_of_undying'
const SWORD_MATERIALS = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite']
const ARMOR_SLOTS = [['helmet', 'head'], ['chestplate', 'torso'], ['leggings', 'legs'], ['boots', 'feet']]

module.exports = function installCombat (bot, excludedNames, travel, clock = () => performance.now(), random = Math.random) {
  const excluded = new Set([...excludedNames, bot.username])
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
  let strafe = -1
  let strafeChange = -Infinity

  function flipStrafe (now) {
    strafe *= -1
    strafeChange = now + (8 + Math.floor(random() * 11)) * 50
  }

  function stopPath () {
    const pathfinder = bot.pathfinder
    if (ownedGoal && pathfinder.goal === ownedGoal) {
      pathfinder.setGoal(null)
    }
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
    if (controlling) bot.clearControlStates()
    controlling = false
    targetEntity = null
    sprintHitTarget = null
    previousFeetY = null
    sample = null
    attackQueued = null
    critUntil = null
  }

  function follow (target) {
    critUntil = null
    controlling = false
    moveTo(target, () => new GoalFollow(target, 1), travel, true)
  }

  function findTarget () {
    let target = null
    let distance = Infinity
    for (const [name, player] of Object.entries(bot.players)) {
      if (name === bot.username || (mode === 'combat' && excluded.has(name))) continue
      if (playerName !== null && name.toLowerCase() !== playerName) continue
      if (!player.entity?.position || player.entity.isValid === false || player.gamemode === 3 || player.gamemode === 'spectator') continue
      const gap = bot.entity.position.distanceTo(player.entity.position)
      if (gap < distance) {
        target = player.entity
        distance = gap
      }
    }
    return { target, distance }
  }

  function swingAim (entity, target) {
    const eye = entity.position.offset(0, entity.eyeHeight, 0)
    const torso = target.position.offset(0, target.height * 0.85, 0)
    const maxReach = serverReach(entity)
    function visible (aim) {
      const ray = aim.minus(eye)
      const length = ray.norm()
      return length <= maxReach && (length === 0 || !bot.world.raycast(eye, ray.scaled(1 / length), length))
    }
    const { x, y, z } = target.position
    const halfWidth = (target.width ?? 0.6) / 2 - 0.01
    const dx = Math.max(-halfWidth, Math.min(halfWidth, eye.x - x))
    const dz = Math.max(-halfWidth, Math.min(halfWidth, eye.z - z))
    const height = Math.max(0.01, Math.min(target.height - 0.01, eye.y - y))
    const nearest = target.position.offset(dx, height, dz)
    if (visible(nearest)) return nearest
    if (visible(torso)) return torso
    const lowerBody = target.position.offset(dx, target.height * 0.45, dz)
    return visible(lowerBody) ? lowerBody : null
  }

  function serverReach (entity) {
    const reach = entity.attributes?.['player.entity_interaction_range'] ?? entity.attributes?.['minecraft:entity_interaction_range']
    if (!reach) return Math.min(REACH, 3)
    const modifiers = reach.modifiers ?? []
    const sum = operation => modifiers.reduce((total, modifier) => (
      total + (modifier.operation === operation ? modifier.amount : 0)
    ), 0)
    const base = reach.value + sum(0)
    const range = modifiers.reduce((value, modifier) => (
      modifier.operation === 2 ? value * (1 + modifier.amount) : value
    ), base * (1 + sum(1)))
    return Math.min(REACH, Math.max(0, range))
  }

  function tick () {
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
    const { target, distance } = findTarget()
    if (!target) return release()
    if (mode === 'follow') return follow(target)
    const feetY = entity.position.y
    const falling = previousFeetY !== null && feetY < previousFeetY && !entity.onGround && entity.velocity.y < 0
    previousFeetY = feetY
    if (target !== targetEntity) {
      targetEntity = target
      sample = null
      critUntil = null
    }
    const aim = swingAim(entity, target)
    if (!aim) return follow(target)

    stopPath()
    controlling = true
    const now = clock()
    const sinceAttack = now - lastAttack
    const combo = sprintHitTarget === target
    const holdingSprint = combo && entity.onGround && sinceAttack < SPRINT_HOLD
    const { x, z } = target.position
    const dx = x - entity.position.x
    const dz = z - entity.position.z
    const gap = Math.hypot(dx, dz)
    let fleeing = false
    let advancing = false
    if (sample && gap > 0.01 && now > sample.now && now - sample.now <= 250) {
      const scale = 50 / (now - sample.now)
      const vx = (x - sample.x) * scale
      const vz = (z - sample.z) * scale
      const speed = Math.hypot(vx, vz)
      const outward = (vx * dx + vz * dz) / gap
      fleeing = speed >= 0.12 && outward > 0.5 * speed
      advancing = outward < -0.05
    }
    sample = { x, z, now }
    const holding = holdingSprint && !advancing && distance >= BACKSTEP
    const releasing = sinceAttack < (combo ? SPRINT_HOLD + SPRINT_RELEASE : SPRINT_RELEASE) && !holding && !fleeing
    const forward = holding || (!releasing && (fleeing || distance > Math.min(APPROACH, REACH - 0.15)))
    const back = releasing ? advancing : distance < BACKSTEP && !forward
    const sideways = !releasing && !forward
    if (now >= strafeChange) flipStrafe(now)
    const left = strafe > 0
    const movementAim = forward && !fleeing && !holding
      ? aim.offset(-dz * strafe * STRAFE_SLOPE, 0, dx * strafe * STRAFE_SLOPE)
      : aim

    bot.setControlState('forward', forward)
    bot.setControlState('back', back)
    bot.setControlState('left', sideways && left)
    bot.setControlState('right', sideways && !left)
    bot.setControlState('sprint', forward && !releasing)

    const weapon = bot.heldItem?.name ?? ''
    const sword = weapon.endsWith('_sword')
    const cooldown = sword ? 625 * 0.95 : weapon.endsWith('_axe') ? 1250 : 1000
    if (handBusy || bot.usingHeldItem || now - Math.max(lastAttack, lastSwap) < cooldown) {
      critUntil = null
    } else if (!sword || prepareSwordStrike(entity, gap, now, forward, falling)) {
      const sprintHit = sword && entity.onGround && bot.getControlState('sprint')
      pointAt(aim)
      // Mineflayer sends this physics frame's position and look after emitting physicsTick.
      const swing = () => {
        if (attackQueued !== swing) return
        attackQueued = null
        critUntil = null
        if (handBusy || bot.usingHeldItem || bot.health <= 0 || target.isValid === false) return
        bot.attack(target)
        lastAttack = now
        sprintHitTarget = sprintHit ? target : null
        flipStrafe(now)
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

  function prepareSwordStrike (entity, distance, now, pursuing, falling) {
    if (distance <= 2.2 && !pursuing && !entity.isInWater && !entity.isInLava && !entity.isInWeb && !entity.elytraFlying) {
      if (falling) return true
      if (critUntil === null && entity.onGround && bot.blockAt(entity.position.offset(0, entity.height + 0.5, 0))?.shapes.length === 0) {
        critUntil = now + 450
        bot.setControlState('jump', true)
        bot.setControlState('jump', false)
        return false
      }
      if (critUntil !== null && now < critUntil) return false
    }
    if (entity.onGround && distance >= BACKSTEP) {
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
    if (mode === 'combat') {
      const totem = items.find(item => item.name === TOTEM)
      const offhand = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]
      if (totem && offhand?.name !== TOTEM) {
        try {
          await withHand(() => bot.equip(totem, 'off-hand'))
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
      await withHand(async () => {
        await bot.equip(weapon, 'hand')
        lastSwap = clock()
      })
    }
  }

  function onTick () {
    try { tick() } catch (error) { bot.emit('error', error) }
  }

  bot.on('physicsTick', onTick)
  bot.once('end', () => {
    ended = true
    retreatMovement = null
    finishSprint?.()
    bot.removeListener('physicsTick', onTick)
    attackQueued = null
  })
  return {
    setMode (nextMode, name) {
      retreatMovement = null
      finishSprint?.()
      release()
      mode = nextMode
      playerName = name ?? null
    },
    upkeep (foodNames, weaponKeywords) {
      upkeep ??= maintainInventory(foodNames, weaponKeywords).finally(() => { upkeep = null })
      return upkeep
    }
  }
}
