'use strict'

module.exports = class WTapController {
  sprintStopped = false

  shouldStopSprint (charge) {
    if (charge < 0.15) this.sprintStopped = false
    if (charge >= 0.85) this.sprintStopped = true
    return this.sprintStopped
  }

  canAttack (charge) {
    return charge >= 0.95
  }

  onAttack () {
    this.sprintStopped = false
  }
}
