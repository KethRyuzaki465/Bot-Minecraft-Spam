'use strict'

const { water, solid, free, temporaryHand } = require('./water_utils')

const RAD = Math.PI / 180
const DIRECTIONS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const STEP_BLOCK = /^(?:dirt|coarse_dirt|rooted_dirt|grass_block|mud|clay|stone|cobblestone|mossy_cobblestone|cobbled_deepslate|deepslate|tuff|andesite|diorite|granite|netherrack|(?:\w+_)?(?:planks|terracotta|concrete|wool|bricks))$/
const PROTECTED_BLOCK = /(?:chest|shulker_box|barrel|furnace|smoker|hopper|dispenser|dropper|spawner|beehive|bee_nest|lectern|sign|banner|bed|jukebox|beacon|bookshelf|brewing_stand|vault|trial_spawner|decorated_pot|crafter|campfire|command_block)/
const UNSAFE_STEP = /(?:sand$|gravel|concrete_powder|anvil|dragon_egg|tnt|magma_block|slime_block|honey_block|cactus)/
const REFUSAL = /refused to place|did not answer the placement|digging aborted/i

module.exports = function createWaterExit (bot, claim, allowMining) {
  let exit = null
  let mining = null
  let pending = false
  let generation = 0
  let workingGeneration
  let ended = false
  let stuck = 0
  let retryAt = 0
  let lastSurface

  const at = position => bot.blockAt(position, false)
  const center = position => position.offset(0.5, 0, 0.5)
  const horizontal = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
  const headFree = cell => free(at(cell.offset(0, 1, 0))) && free(at(cell.offset(0, 2, 0)))
  const underWater = entity => water(at(entity.position.offset(0, entity.eyeHeight, 0)))

  function pause () {
    generation++
    if (mining?.block && bot.targetDigBlock?.position.equals(mining.block.position)) bot.stopDigging()
    mining = null
    exit = null
    stuck = 0
  }

  function run (action, failure) {
    pending = true
    const token = generation
    workingGeneration = token
    const current = () => !ended && generation === token && bot.health > 0 && !bot.currentWindow
    Promise.resolve().then(() => {
      if (current()) return action(current)
    }).catch(error => {
      if (current()) {
        failure()
        if (!REFUSAL.test(error.message)) bot.emit('error', error)
      }
    }).finally(() => { pending = false })
  }

  function surfaceAt (position) {
    let cell = position.floored().offset(0, -1, 0)
    for (let i = 0; i < 4; i++, cell = cell.offset(0, 1, 0)) {
      if (!water(at(cell))) continue
      for (let up = 0; up < 24 && water(at(cell.offset(0, 1, 0))); up++) cell = cell.offset(0, 1, 0)
      const block = at(cell)
      const level = Number(block.getProperties?.().level ?? block.metadata ?? 0)
      return cell.y + (level >= 8 ? 8 : 8 - level) / 9
    }
    return NaN
  }

  function landTop (column) {
    for (let dy = 0; dy <= 1; dy++) {
      const cell = column.offset(0, dy, 0)
      const block = at(cell)
      if (solid(block) && !water(block) && !bot.pathfinder.movements?.blocksToAvoid?.has(block.type) && headFree(cell)) {
        return center(cell).offset(0, Math.max(...block.shapes.map(shape => shape[4])), 0)
      }
    }
    return null
  }

  function findExit (start, position, goal, surface, anyDetour) {
    const queue = [{ cell: start, depth: 0, parent: null }]
    const seen = new Set([start.toString()])
    let best = null
    let score = anyDetour ? Infinity : horizontal(position, goal) + 8
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i]
      for (const [dx, dz] of DIRECTIONS) {
        const cell = node.cell.offset(dx, 0, dz)
        const key = cell.toString()
        if (seen.has(key) || Math.abs(cell.x - start.x) > 12 || Math.abs(cell.z - start.z) > 12) continue
        seen.add(key)
        if (water(at(cell)) && free(at(cell)) && free(at(cell.offset(0, 1, 0)))) {
          queue.push({ cell, depth: node.depth + 1, parent: node })
          continue
        }
        const top = landTop(cell)
        const cost = top && node.depth + 1 + horizontal(top, goal)
        if (top && top.y - surface <= 0.6 && cost <= score) {
          score = cost
          best = { top, node }
        }
      }
    }
    if (!best) return null
    const points = [best.top]
    for (let node = best.node; node.parent; node = node.parent) points.push(center(node.cell))
    return points.reverse()
  }

  function isStepBlock (item) {
    const name = item?.name
    if (!name || PROTECTED_BLOCK.test(name) || UNSAFE_STEP.test(name)) return false
    const registry = bot.registry
    const block = registry?.blocksByName?.[name]
    if (!block) return STEP_BLOCK.test(name)
    const collision = registry.blockCollisionShapes?.blocks[name]
    const shapeId = Array.isArray(collision) ? collision[block.defaultState - block.minStateId] : collision
    const shapes = registry.blockCollisionShapes?.shapes[shapeId]
    return Boolean(shapes?.some(shape => shape.every((value, index) => value === (index < 3 ? 0 : 1))))
  }

  function tryStep (start, position, dx, dz, now, onFailure) {
    const main = bot.inventory.items().find(isStepBlock)
    const off = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]
    const offhand = !main && isStepBlock(off)
    if ((!main && !offhand) || !bot.placeBlock) return false
    const candidates = []
    for (const side of [-1, 1]) {
      const cell = start.offset(-dz * side, 0, dx * side)
      const block = at(cell)
      const radius = (bot.entity.width ?? 0.6) / 2
      const intersects = position.x + radius > cell.x && position.x - radius < cell.x + 1 &&
        position.z + radius > cell.z && position.z - radius < cell.z + 1 &&
        position.y < cell.y + 1 && position.y + bot.entity.height > cell.y
      if (!block || (!water(block) && !/^(?:air|cave_air|void_air|short_grass|tall_grass)$/.test(block.name)) ||
          solid(block) || intersects || !headFree(cell)) continue
      const sideBlock = at(cell.offset(dx, 0, dz))
      const reference = solid(sideBlock) ? sideBlock : at(cell.offset(0, -1, 0))
      if (!solid(reference) || PROTECTED_BLOCK.test(reference.name) || (offhand && !bot._placeBlockWithOptions)) continue
      candidates.push({ cell, reference })
    }
    if (!candidates.length) return false
    claim(true)
    run(async current => {
      const hand = temporaryHand(bot)
      try {
        if (main) await hand.equip(main)
        for (const { cell, reference } of candidates) {
          if (!current()) return
          const face = cell.minus(reference.position)
          try {
            if (offhand) await bot._placeBlockWithOptions(reference, face, { offhand: true, forceLook: true, swingArm: 'left' })
            else await bot.placeBlock(reference, face)
          } catch (error) {
            if (!REFUSAL.test(error.message)) throw error
            continue
          }
          const top = current() && landTop(cell)
          if (top) {
            exit = { points: [top], until: now + 300 }
            return
          }
        }
        if (current()) onFailure()
      } finally {
        if (main && !ended) await hand.restore()
      }
    }, onFailure)
    return true
  }

  function toolFor (block) {
    if (!block?.diggable || block.hardness < 0 || PROTECTED_BLOCK.test(block.name) ||
        block.entity || bot.pathfinder.movements?.blocksCantBreak?.has(block.type) ||
        !bot.canDigBlock?.(block)) return undefined
    const tool = bot.pathfinder.bestHarvestTool?.(block)
    return tool ?? (block.hardness <= 1 ? null : undefined)
  }

  function tick (goal, now, available) {
    const entity = bot.entity
    if (pending) {
      if (workingGeneration === generation && entity?.isInWater && !ended && !bot.currentWindow) {
        claim(true)
        if (mining && underWater(entity)) bot.setControlState('jump', true)
      }
      if (mining && now >= mining.until) {
        pause()
        retryAt = now + 200
      }
      return true
    }
    if (!entity || ended || bot.currentWindow || (!entity.isInWater && (!exit || entity.onGround))) {
      if (exit || mining || stuck) pause()
      return false
    }
    if ((!goal && !exit && !mining) || !available) return false
    const position = entity.position
    const measured = surfaceAt(position)
    if (Number.isFinite(measured)) lastSurface = measured
    const surface = Number.isFinite(measured) ? measured : exit ? lastSurface : NaN
    if (!Number.isFinite(surface)) return false
    const start = position.floored().offset(0, Math.floor(surface - 0.01) - Math.floor(position.y), 0)
    if (exit && (now >= exit.until || !landTop(exit.points.at(-1).offset(0, -0.5, 0).floored()))) {
      exit = null
      retryAt = now + 60
    }
    while (exit?.points.length > 1 && horizontal(position, exit.points[0]) <= 0.45) exit.points.shift()
    const aim = exit?.points[0] ?? goal
    if (!aim) return false
    const angle = Math.atan2(-(aim.x - position.x), -(aim.z - position.z))
    const dx = Math.abs(Math.sin(angle)) > Math.abs(Math.cos(angle)) ? -Math.sign(Math.sin(angle)) : 0
    const dz = dx ? 0 : -Math.sign(Math.cos(angle))
    const ahead = [0.7, 1.3].map(step => {
      const cell = position.offset(-Math.sin(angle) * step, 0, -Math.cos(angle) * step).floored()
      return cell.offset(0, start.y - cell.y, 0)
    })
    const bank = ahead.find(cell => solid(at(cell.offset(0, 1, 0))) || landTop(cell)) ?? start.offset(dx, 0, dz)
    const high = solid(at(bank.offset(0, 1, 0))) && (landTop(bank)?.y ?? Infinity) - surface > 0.6
    const onLand = goal?.y >= surface - 0.6
    claim()

    if (mining) {
      const target = at(mining.column.offset(0, mining.layer, 0))
      const tool = toolFor(target)
      if (solid(target) && tool !== undefined && now < mining.until) {
        claim(true)
        const task = mining
        task.block = target
        if (underWater(entity)) bot.setControlState('jump', true)
        run(async current => {
          const hand = temporaryHand(bot)
          try {
            if (tool) await hand.equip(tool)
            if (!current()) return
            await bot.dig(target, true)
            if (current()) {
              task.layer++
              task.until = now + 200
            }
          } finally {
            if (!ended) await hand.restore()
          }
        }, () => { mining = null; retryAt = now + 200 })
        return true
      }
      const top = landTop(mining.column)
      if (top && top.y - surface <= 0.6) exit = { points: [top], until: now + 300 }
      else retryAt = now + 200
      mining = null
    }
    if (onLand && !exit && high) {
      stuck = entity.isCollidedHorizontally ? stuck + 1 : Math.max(0, stuck - 1)
      if (stuck >= 10 && now >= retryAt) {
        stuck = 0
        const setExit = points => { exit = { points, until: now + 300 } }
        const fallback = () => {
          const lip = at(bank.offset(0, 1, 0))
          if (allowMining && solid(lip) && toolFor(lip) !== undefined) {
            mining = { column: bank, layer: 1, until: now + 200 }
            return
          }
          const far = findExit(start, position, goal, surface, true)
          if (far) setExit(far)
          else retryAt = now + 100
        }
        const near = findExit(start, position, goal, surface, false)
        if (near) setExit(near)
        else if (tryStep(start, position, dx, dz, now, fallback)) return true
        else fallback()
        if (mining) {
          claim(true)
          return true
        }
      }
    } else stuck = 0

    const destination = exit?.points[0] ?? aim
    const lowAir = underWater(entity) && (bot.oxygenLevel ?? 300) < 80
    const bankTop = landTop(bank)
    const jump = lowAir || Boolean(onLand && bankTop && bankTop.y - surface <= 0.6) ||
      Boolean(exit && exit.points.length === 1 && horizontal(position, destination) < 1.6)
    const y = lowAir ? position.y + 5 : onLand ? surface - 0.5 : destination.y
    const eyes = position.offset(0, entity.eyeHeight, 0)
    const pitch = Math.atan2(y - eyes.y, Math.max(1, horizontal(position, destination)))
    const aimY = eyes.y + Math.tan(Math.max(-85 * RAD, Math.min(85 * RAD, pitch))) * Math.max(0.01, horizontal(position, destination))
    bot.lookAt(destination.offset(0, aimY - destination.y, 0), true).catch(error => bot.emit('error', error))
    bot.setControlState('forward', true)
    bot.setControlState('sprint', !jump)
    bot.setControlState('jump', jump)
    return true
  }

  return { tick, pause, busy: () => pending, end () { ended = true; pause() } }
}
