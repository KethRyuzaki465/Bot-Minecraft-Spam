'use strict'

module.exports = async function openLootWindow (bot, block) {
  const current = bot.blockAt(block.position)
  if (!current || current.type !== block.type) return null

  let window
  try {
    window = await bot.openContainer(current)
  } catch (error) {
    if (error.message.startsWith('Event windowOpen did not fire within timeout of ')) return null
    throw error
  }

  const isOpen = () => bot.currentWindow === window
  if (!isOpen()) return null

  return {
    containerItems () {
      return isOpen() ? window.containerItems() : null
    },
    async withdraw (...args) {
      if (!isOpen()) return false
      try {
        await window.withdraw(...args)
      } catch (error) {
        if (isOpen()) throw error
        return false
      }
      return isOpen()
    },
    close () {
      if (isOpen()) return window.close()
    }
  }
}
