'use strict'

module.exports = class StrafeController {
  direction = 1

  constructor (random) {
    this.random = random
    this.remaining = this.interval()
  }

  interval () {
    return 8 + Math.floor(this.random() * 11)
  }

  yawOffset (baseAngle) {
    if (--this.remaining <= 0) this.onAttack()
    const jitter = (this.random() - 0.5) * 12
    return (this.direction * baseAngle + jitter) * Math.PI / 180
  }

  onAttack () {
    this.direction = -this.direction
    this.remaining = this.interval()
  }
}
