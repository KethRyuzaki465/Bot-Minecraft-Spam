'use strict'

const PLUS = new Map([
  ['stab', [12, 96, 40]], ['nuke', [48, 96, 100]], ['railgun', [8, 64, 0]], ['wolf', [0, 24, 0]]
])
const CANNON = new Map([
  ['Nuke Shot', [32, 64, 110, true]], ['Law-Nuke Shot', [32, 64, 110, true]],
  ['Wither Nuke Shot', [32, 64, 80]], ['Stab Shot', [12, 64, 40, true]],
  ['Arrow Shot', [6, 48, 0, true]], ['Wolf Rod', [6, 48, 0, true]]
])

function text (tag) {
  if (typeof tag === 'string') return tag
  if (tag?.type === 'string') return tag.value
  const nested = (tag?.value ?? tag)?.text
  return nested ? text(nested) : undefined
}

function orbitalRod (item) {
  if (item?.name !== 'fishing_rod') return null
  const nbt = item.componentMap?.get('custom_data')?.data ?? item.nbt
  const data = nbt?.value
  if (!data || typeof data !== 'object') return null
  const mode = text(data.OrbitalMode)
  if (PLUS.has(mode)) return { range: PLUS.get(mode), aim: mode === 'railgun' ? 'entity' : 'ground', tagged: true }
  if (Object.hasOwn(data, 'Orbital_Cannon') || Object.hasOwn(data, 'wolf_cannon')) {
    const name = text(item.customName)
    if (CANNON.has(name)) return { range: CANNON.get(name), aim: 'ground', tagged: true }
  }
  const keys = Object.keys(data).map(key => key.toLowerCase())
  if (!keys.some(key => /^(stab|nuke|c_nuke)/.test(key))) return null
  const aimed = keys.some(key => key.includes('aim'))
  return { range: [0, aimed ? 40 : 10, 0], aim: aimed ? 'ground' : 'forward', tagged: false }
}

module.exports = orbitalRod
