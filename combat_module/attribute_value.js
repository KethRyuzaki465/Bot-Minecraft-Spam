'use strict'

module.exports = function attributeValue (entity, name, fallback) {
  const attributes = entity.attributes
  const attribute = attributes?.[`minecraft:${name}`] ?? attributes?.[`generic.${name}`] ??
    attributes?.[`player.${name}`] ?? attributes?.[name]
  if (!attribute) return fallback
  const modifiers = attribute.modifiers ?? []
  const sum = operation => modifiers.reduce((total, modifier) =>
    total + (modifier.operation === operation ? modifier.amount : 0), 0)
  const base = attribute.value + sum(0)
  const value = modifiers.reduce((total, modifier) =>
    modifier.operation === 2 ? total * (1 + modifier.amount) : total, base * (1 + sum(1)))
  return Number.isFinite(value) ? value : fallback
}
