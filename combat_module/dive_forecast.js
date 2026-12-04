'use strict'

module.exports = function createDiveForecast (bot, groundOf) {
  const tracks = new WeakMap()

  function velocityOf (entity) {
    return tracks.get(entity)?.velocity ?? entity.velocity ?? entity.position.scaled(0)
  }

  function update (isAttackable, tick) {
    const self = bot.entity
    let soonest = null
    for (const [name, player] of Object.entries(bot.players)) {
      if (!isAttackable(name, player)) continue
      const diver = player.entity
      const ground = groundOf(diver)
      const previous = tracks.get(diver)
      const position = diver.position.clone()
      const elapsed = previous ? tick - previous.tick : 0
      const step = elapsed > 0 && elapsed <= 10 ? position.minus(previous.position).scaled(1 / elapsed) : null
      let velocity = position.scaled(0)
      let peak = position.y
      if (step && step.norm() <= 3) {
        velocity = previous.velocity.scaled(0.35).plus(step.scaled(0.65))
        if (!ground) peak = Math.max(position.y, previous.peak)
      } else if (!previous && diver.velocity) velocity = diver.velocity.clone()
      tracks.set(diver, { position: position.clone(), velocity, peak, tick })

      const weapons = [diver.heldItem?.name, diver.equipment?.[1]?.name]
      const mace = weapons.includes('mace')
      if (ground || (!mace && !weapons.some(name => name?.endsWith('_spear'))) ||
          position.y - self.position.y < 1.5 || position.distanceTo(self.position) > 24 ||
          diver.effects?.[bot.registry?.effectsByName?.SlowFalling?.id] || (velocity.y >= 0 && diver.elytraFlying)) continue
      let fall = peak - position.y
      let vy = velocity.y
      for (let eta = 0; eta <= 6; eta++) {
        if (position.y < self.position.y - 1) break
        const dy = position.y + (diver.eyeHeight ?? 1.62) - self.position.y - self.height * 0.5
        const horizontal = Math.max(0, Math.hypot(position.x - self.position.x, position.z - self.position.z) -
          (diver.elytraFlying ? 0.05 : 0.015) * eta * eta)
        if (vy < -0.05 && horizontal ** 2 + dy ** 2 <= 3.3 ** 2 && (!mace || fall > 1.5)) {
          const raw = mace ? 6 + 4 * Math.min(fall, 3) + 2 * Math.max(0, Math.min(fall - 3, 5)) + Math.max(0, fall - 8) : 10
          const attributes = self.attributes ?? {}
          const armor = attributes['minecraft:armor']?.value ?? 0
          const toughness = attributes['minecraft:armor_toughness']?.value ?? 0
          const reduction = Math.min(20, Math.max(armor * 0.2, armor - raw / (2 + toughness / 4))) / 25
          const resistance = self.effects?.[bot.registry?.effectsByName?.Resistance?.id]
          const damage = raw * (1 - reduction) * (resistance ? Math.max(0, 1 - 0.2 * (resistance.amplifier + 1)) : 1)
          if (!soonest || eta < soonest.eta || (eta === soonest.eta && damage > soonest.damage)) soonest = { eta, damage }
          break
        }
        if (!diver.elytraFlying) vy = (vy - 0.08) * 0.98
        position.translate(velocity.x, vy, velocity.z)
        fall += Math.max(0, -vy)
      }
    }
    return soonest
  }

  return { update, velocityOf }
}
