'use strict'

const { Movements } = require('mineflayer-pathfinder')
const Move = require('mineflayer-pathfinder/lib/move')

const AVOIDED_BLOCKS = [
  'lava', 'magma_block', 'fire', 'soul_fire', 'cactus', 'sweet_berry_bush',
  'wither_rose', 'cobweb', 'sculk_shrieker', 'rail', 'powered_rail', 'detector_rail', 'activator_rail'
]

class VexMovements extends Movements {
  constructor (bot, sprint) {
    super(bot)
    this.canDig = false
    this.canOpenDoors = false
    this.scafoldingBlocks = []
    this.allow1by1towers = false
    this.allowParkour = sprint
    this.allowSprinting = sprint
    this.maxDropDown = 2
    for (const name of AVOIDED_BLOCKS) {
      const block = bot.registry.blocksByName[name]
      if (block) this.blocksToAvoid.add(block.id)
    }
  }

  getNeighbors (node) {
    return super.getNeighbors(node).filter(move => {
      const support = this.getBlock(move, 0, -1, 0)
      return !this.blocksToAvoid.has(support.type)
    })
  }

  getMoveParkourForward (node, dir, neighbors) {
    const blockAt = (step, dy) => this.getBlock(node, dir.x * step, dy, dir.z * step)
    const standable = block => block.physical && !this.blocksToAvoid.has(block.type)
    // Unloaded blocks and liquids cannot certify a clear client-side jump.
    const passable = (step, dy) => {
      const block = blockAt(step, dy)
      return block.shapes?.length === 0 && !block.liquid && !this.blocksToAvoid.has(block.type)
    }
    const adjacentFloor = blockAt(1, -1)
    if (!this.allowParkour || !standable(blockAt(0, -1)) || blockAt(0, 0).liquid ||
      !adjacentFloor.position || standable(adjacentFloor) || this.blocksToAvoid.has(adjacentFloor.type) ||
      !passable(1, 0) || !passable(1, 1) || !passable(0, 2)) return

    const addJump = (distance, rise) => {
      const cost = (0.6 * distance + (rise ? 1.5 : 0)) + 0.5
      neighbors.push(new Move(node.x + dir.x * distance, node.y + rise, node.z + dir.z * distance,
        node.remainingBlocks, cost, [], [], true))
    }

    // Moves.parkourCost looks for a level landing before considering an ascent.
    for (let distance = 2; distance <= 4; distance++) {
      if (!passable(distance, 0) || !passable(distance, 1) || !passable(distance, 2)) break
      if (standable(blockAt(distance, -1))) return addJump(distance, 0)
    }
    for (let distance = 2; distance <= 3; distance++) {
      if (!passable(distance - 1, 1) || !passable(distance - 1, 2)) break
      if (passable(distance, 1) && passable(distance, 2) && passable(distance, 3) &&
        standable(blockAt(distance, 0))) return addJump(distance, 1)
    }
  }
}

module.exports = function installMovement (bot, waterExitMining = true, waterBucketClutch = true) {
  let lastGoal
  let x
  let z
  let stuckTicks = 0

  function recover () {
    const goal = bot.pathfinder.goal
    const entity = bot.entity
    if (!goal || !entity || bot.health <= 0 || !bot.pathfinder.isMoving()) {
      lastGoal = null
      stuckTicks = 0
      return
    }
    const position = entity.position
    const horizontalSquared = (position.x - x) ** 2 + (position.z - z) ** 2
    stuckTicks = goal === lastGoal && horizontalSquared < 0.001 ? stuckTicks + 1 : 0
    lastGoal = goal
    x = position.x
    z = position.z
    if (stuckTicks === 50 && entity.onGround && !entity.isInWater && !bot.usingHeldItem && !bot.getControlState('jump')) {
      bot.setControlState('jump', true)
      bot.setControlState('jump', false)
    }
  }

  // Keep the takeoff and landing nodes available to Mineflayer's physics controller.
  bot.pathfinder.enablePathShortcut = false
  bot.on('physicsTick', recover)
  bot.once('end', () => bot.removeListener('physicsTick', recover))
  const travel = new VexMovements(bot, true)
  travel.waterExitMining = waterExitMining
  travel.waterBucketClutch = waterBucketClutch
  return { travel, walk: new VexMovements(bot, false) }
}
