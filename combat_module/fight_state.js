'use strict'

module.exports = class FightState {
  target = null
  incoming = 0
  outgoing = 0
  lastHit = -Infinity
  lastHurt = -Infinity

  select (target) {
    if (this.target === target) return
    this.target = target
    this.incoming = this.outgoing = 0
    this.lastHit = this.lastHurt = -Infinity
  }

  hurt (bot, victim, source, tick) {
    if (!this.target) return
    if (victim === bot && source === this.target) {
      this.outgoing = 0
      this.incoming = tick - this.lastHurt <= 20 ? this.incoming + 1 : 1
      this.lastHurt = tick
    } else if (victim === this.target && source === bot) {
      this.incoming = 0
      this.outgoing = tick - this.lastHit <= 20 ? this.outgoing + 1 : 1
      this.lastHit = tick
    }
  }

  inCombo (tick) {
    return (this.incoming >= 2 && tick - this.lastHurt <= 20) ||
      (this.outgoing >= 2 && tick - this.lastHit <= 20)
  }
}
