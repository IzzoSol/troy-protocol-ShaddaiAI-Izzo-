'use strict';
// Shaddai dynamic-fee simulator for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only simulation: no keys, no signing,
// no execution. Dynamic-fee pools quote a resting spread in calm
// markets and widen directionally when recent price moves signal
// volatility — the fee a swap sees is the fee the next swap pays.
// This simulator takes a proven base configuration (for Troy pools:
// 1500 pips mandate lane, 3000 pips public) plus recent price-move
// evidence and quotes the directional fee each side would face, so a
// pool creator can see the effect before creating anything. Fees are
// hard-capped; missing move evidence fails closed as UNKNOWN.

const FEE_CAP_PIPS = 999998; // venue hard cap
const CALM_MOVE_BPS = 10; // moves at or under this read as calm
const MAX_VOL_MULTIPLIER = 4; // directional fee never exceeds 4x resting

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function assessDynamicFee(args) {
  const a = args || {};
  const cfg = a.poolConfig || {};
  const moves = a.recentMoves || {};
  const findings = [];

  const restingKnown = isFiniteNumber(cfg.restingFeePips) && cfg.restingFeePips > 0
    && cfg.restingFeePips <= FEE_CAP_PIPS;
  findings.push(finding('resting-fee-known', restingKnown,
    restingKnown ? 'Resting fee ' + cfg.restingFeePips + ' pips.'
      : 'Resting fee unknown or above the ' + FEE_CAP_PIPS + ' pip cap; fail closed.'));
  findings.push(finding('config-proven', cfg.proven === true,
    cfg.proven === true ? 'Fee configuration proven by an onchain read.'
      : 'Fee configuration not proven by an onchain read; quote stays unknown.'));

  const upKnown = isFiniteNumber(moves.upMoveBps) && moves.upMoveBps >= 0;
  const downKnown = isFiniteNumber(moves.downMoveBps) && moves.downMoveBps >= 0;
  findings.push(finding('moves-known', upKnown && downKnown,
    upKnown && downKnown ? 'Recent moves: up ' + moves.upMoveBps + ' bps, down ' + moves.downMoveBps + ' bps.'
      : 'Recent price-move evidence missing; fail closed.'));
  const windowKnown = isFiniteNumber(moves.windowSeconds) && moves.windowSeconds > 0;
  findings.push(finding('window-known', windowKnown,
    windowKnown ? 'Move window ' + moves.windowSeconds + 's.' : 'Move window unknown; fail closed.'));

  const ready = findings.every((f) => f.pass);
  let upFeePips = null;
  let downFeePips = null;
  let regime = 'unknown';
  if (ready) {
    const widen = (moveBps) => {
      if (moveBps <= CALM_MOVE_BPS) return cfg.restingFeePips;
      const mult = Math.min(MAX_VOL_MULTIPLIER, 1 + (moveBps - CALM_MOVE_BPS) / 100);
      return Math.min(FEE_CAP_PIPS, Math.round(cfg.restingFeePips * mult));
    };
    upFeePips = widen(moves.upMoveBps);
    downFeePips = widen(moves.downMoveBps);
    regime = moves.upMoveBps <= CALM_MOVE_BPS && moves.downMoveBps <= CALM_MOVE_BPS ? 'calm' : 'volatile';
  }
  const blockers = findings.filter((f) => !f.pass);
  return {
    ok: ready,
    status: ready ? 'dynamic-fee-quoted' : 'unknown',
    regime,
    label: 'SIM',
    execution: 'none — read-only simulation; quoted fee equals the next swap fee by design',
    restingFeePips: restingKnown ? cfg.restingFeePips : null,
    upFeePips,
    downFeePips,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessDynamicFee, FEE_CAP_PIPS, CALM_MOVE_BPS, MAX_VOL_MULTIPLIER };
