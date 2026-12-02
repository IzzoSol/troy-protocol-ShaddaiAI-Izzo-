'use strict';

/**
 * Elixir launch-curve planners — paper-only simulators (SIM / PROPOSAL).
 * Bonding-curve graduation + LBP weight-decay. No execution path exists
 * in either module: nothing launches, deploys, signs, or moves funds.
 */

const { simulateBondingCurve } = require('./bonding-curve');
const { simulateLbp } = require('./lbp');

module.exports = { simulateBondingCurve, simulateLbp };
