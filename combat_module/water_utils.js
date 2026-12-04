'use strict'

const WATER = new Set(['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])
const waterlogged = block => block?.getProperties?.().waterlogged === true
const water = block => Boolean(block && (WATER.has(block.name) || waterlogged(block)))
const source = block => waterlogged(block) ||
  (block?.name === 'water' && Number(block.getProperties?.().level ?? block.metadata ?? 0) === 0)
const solid = block => Boolean(block?.shapes?.length)
const free = block => block?.shapes?.length === 0 && !['lava', 'flowing_lava'].includes(block.name)

function temporaryHand (bot) {
  const selected = bot.quickBarSlot
  const original = bot.heldItem
  return {
    async equip (item) {
      if (bot.heldItem === item) return
      const start = bot.QUICK_BAR_START ?? 36
      if (bot.moveSlotItem && Number.isInteger(selected) && item.slot < start) {
        const spare = bot.inventory.slots.slice(start, start + 9)
          .findIndex((stack, slot) => !stack && slot !== selected)
        const slot = spare < 0 ? (selected + 1) % 9 : spare
        await bot.moveSlotItem(item.slot, start + slot)
        bot.setQuickBarSlot(slot)
      } else await bot.equip(item, 'hand')
    },
    async restore () {
      if (bot.health <= 0 || bot.currentWindow) return
      if (Number.isInteger(selected)) bot.setQuickBarSlot(selected)
      else if (original && bot.heldItem !== original) await bot.equip(original, 'hand')
    }
  }
}

module.exports = { water, source, solid, free, temporaryHand }
