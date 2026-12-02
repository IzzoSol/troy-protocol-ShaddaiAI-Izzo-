'use strict';
// Shaddai TWAP window reader for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only: no keys, no signing, no
// execution, and it never writes price updates. A TWAP number is
// only as honest as the observations behind it, so this reader
// computes the time-weighted average itself from caller-supplied
// observations and grades the window before quoting it: the window
// must be anchored at its start, covered without oversized gaps,
// and fresh at its end. Sparse, stale, or conflicting observations
// fail closed as UNKNOWN — a TWAP is never averaged out of partial
// coverage and presented as if the window were whole.

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

// Returns { now, known }: an explicit but invalid evaluation time is
// reported, never silently replaced with the wall clock.
function parseNowSeconds(a) {
  if (a.nowSeconds !== undefined) {
    return isFiniteNumber(a.nowSeconds) ? { now: a.nowSeconds, known: true } : { now: Date.now() / 1000, known: false };
  }
  if (a.now !== undefined) {
    const t = typeof a.now === 'string' ? Date.parse(a.now) : NaN;
    return Number.isFinite(t) ? { now: t / 1000, known: true } : { now: Date.now() / 1000, known: false };
  }
  return { now: Date.now() / 1000, known: true };
}

function observationSeconds(obs) {
  if (!obs) return null;
  if (isFiniteNumber(obs.timestampSeconds)) return obs.timestampSeconds;
  if (obs.at) {
    const t = Date.parse(obs.at);
    if (Number.isFinite(t)) return t / 1000;
  }
  return null;
}

// Grade one TWAP window over caller-supplied observations.
// observations: [{ price, timestampSeconds }] or [{ price, at }].
function assessTwapWindow(args) {
  const a = args || {};
  const windowSeconds = a.windowSeconds;
  const parsedNow = parseNowSeconds(a);
  const now = parsedNow.now;
  // `now` must also be representable as a Date, or checkedAt would
  // throw instead of failing closed.
  const nowKnown = parsedNow.known && Math.abs(now * 1000) <= 8.64e15;
  const limitsKnown = (a.maxGapSeconds === undefined || (isFiniteNumber(a.maxGapSeconds) && a.maxGapSeconds > 0))
    && (a.maxAgeSeconds === undefined || (isFiniteNumber(a.maxAgeSeconds) && a.maxAgeSeconds >= 0))
    && (a.maxDeviationBps === undefined || (isFiniteNumber(a.maxDeviationBps) && a.maxDeviationBps > 0));
  const maxGapSeconds = isFiniteNumber(a.maxGapSeconds) && a.maxGapSeconds > 0
    ? a.maxGapSeconds
    : (isFiniteNumber(windowSeconds) && windowSeconds > 0 ? Math.max(60, windowSeconds / 4) : 300);
  const maxAgeSeconds = isFiniteNumber(a.maxAgeSeconds) && a.maxAgeSeconds >= 0 ? a.maxAgeSeconds : maxGapSeconds;
  const maxDeviationBps = isFiniteNumber(a.maxDeviationBps) && a.maxDeviationBps > 0 ? a.maxDeviationBps : 50;
  const findings = [];

  findings.push(finding('now-known', nowKnown,
    nowKnown ? 'Evaluation time known.' : 'Evaluation time invalid or out of range; fail closed.'));
  findings.push(finding('limits-known', limitsKnown,
    limitsKnown ? 'Gap, age, and deviation limits known.' : 'A limit is present but invalid; fail closed instead of defaulting.'));

  const windowKnown = isFiniteNumber(windowSeconds) && windowSeconds > 0;
  findings.push(finding('window-known', windowKnown,
    windowKnown ? 'TWAP window ' + windowSeconds + 's.' : 'TWAP window missing; fail closed.'));

  const raw = Array.isArray(a.observations) ? a.observations : null;
  const parsed = raw ? raw.map((o) => ({ price: o && o.price, t: observationSeconds(o) })) : [];
  const observationsValid = !!raw && parsed.length >= 2
    && parsed.every((o) => isFiniteNumber(o.price) && o.price > 0 && o.t != null);
  findings.push(finding('observations-valid', observationsValid,
    observationsValid ? parsed.length + ' observations supplied.'
      : 'At least two observations with positive prices and timestamps are required; fail closed.'));

  const sorted = observationsValid ? parsed.slice().sort((x, y) => x.t - y.t) : [];
  const conflicting = observationsValid && sorted.some((o, i) => i > 0 && o.t === sorted[i - 1].t && o.price !== sorted[i - 1].price);
  findings.push(finding('observations-unconflicted', observationsValid && !conflicting,
    !observationsValid ? 'Observation conflicts cannot be graded; fail closed.'
      : conflicting ? 'Two prices share one timestamp; the window is ambiguous, fail closed.'
        : 'No conflicting timestamps.'));

  const windowStart = windowKnown ? now - windowSeconds : null;
  const anchored = observationsValid && !conflicting && windowKnown
    && sorted[0].t <= windowStart && sorted[sorted.length - 1].t >= windowStart;
  findings.push(finding('window-anchored', anchored,
    anchored ? 'An observation anchors the window start.'
      : 'No observation at or before the window start; the average would start mid-window, fail closed.'));

  // Clip segments to [windowStart, now] and track the largest gap.
  let twap = null;
  let maxGap = null;
  let coverageSeconds = 0;
  if (anchored) {
    let weighted = 0;
    maxGap = 0;
    for (let i = 0; i < sorted.length; i += 1) {
      const segStart = Math.max(sorted[i].t, windowStart);
      const segEnd = Math.min(i + 1 < sorted.length ? sorted[i + 1].t : now, now);
      // Gaps are measured inside the window only: a sparse stretch
      // before the window start is not a gap in this window.
      if (i + 1 < sorted.length && segEnd > segStart) maxGap = Math.max(maxGap, segEnd - segStart);
      if (segEnd > segStart) {
        weighted += sorted[i].price * (segEnd - segStart);
        coverageSeconds += segEnd - segStart;
      }
    }
    twap = coverageSeconds > 0 ? weighted / coverageSeconds : null;
  }
  findings.push(finding('coverage-complete', anchored && coverageSeconds >= windowSeconds - 1e-9,
    anchored ? 'Window coverage ' + Math.round(coverageSeconds) + 's of ' + windowSeconds + 's.'
      : 'Window coverage cannot be proven; fail closed.'));
  findings.push(finding('gaps-within-limit', anchored && maxGap != null && maxGap <= maxGapSeconds,
    anchored ? 'Largest observation gap ' + Math.round(maxGap) + 's (limit ' + Math.round(maxGapSeconds) + 's).'
      : 'Observation gaps cannot be graded; fail closed.'));

  const latestAge = observationsValid ? now - sorted[sorted.length - 1].t : null;
  findings.push(finding('latest-fresh', latestAge != null && latestAge >= 0 && latestAge <= maxAgeSeconds,
    latestAge == null ? 'Latest observation age unknown; fail closed.'
      : latestAge < 0 ? 'Latest observation is in the future; fail closed.'
        : 'Latest observation age ' + Math.round(latestAge) + 's (limit ' + Math.round(maxAgeSeconds) + 's).'));

  const spotKnown = isFiniteNumber(a.spotPrice) && a.spotPrice > 0;
  const deviationBps = spotKnown && twap != null ? Math.abs(a.spotPrice - twap) / twap * 10000 : null;
  if (a.spotPrice !== undefined) {
    findings.push(finding('spot-agrees-with-twap', deviationBps != null && deviationBps <= maxDeviationBps,
      deviationBps == null ? 'Spot/TWAP deviation cannot be computed; fail closed.'
        : 'Spot deviates ' + Math.round(deviationBps) + ' bps from TWAP (max ' + maxDeviationBps + ').'));
  }

  // Extreme prices overflow the weighted sum to Infinity, which JSON
  // would render as null beside ok:true; that window is not proven.
  const twapFinite = twap != null && Number.isFinite(twap) && Number.isFinite(twap * 1e8);
  findings.push(finding('twap-finite', twapFinite,
    twapFinite ? 'TWAP value is finite.' : 'TWAP arithmetic overflows or is uncomputed; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ok = blockers.length === 0 && twap != null;
  return {
    ok,
    status: ok ? 'twap-window-proven' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only window grading; no keys, no signing, no execution',
    twapPrice: ok ? Math.round(twap * 1e8) / 1e8 : null,
    windowSeconds: windowKnown ? windowSeconds : null,
    observationCount: observationsValid ? parsed.length : 0,
    coverageBps: ok ? 10000 : (windowKnown && coverageSeconds > 0 ? Math.round(coverageSeconds / windowSeconds * 10000) : null),
    maxGapSeconds: maxGap == null ? null : Math.round(maxGap),
    latestAgeSeconds: latestAge == null ? null : Math.round(latestAge),
    spotDeviationBps: deviationBps == null ? null : Math.round(deviationBps * 100) / 100,
    findings,
    blockers: blockers.map((f) => f.name),
    checkedAt: nowKnown ? new Date(now * 1000).toISOString() : null,
  };
}

// Grade several windows over the same observations. One failed
// window fails the set closed; per-window results are still named.
function assessTwapWindows(args) {
  const a = args || {};
  const windows = a.windowSecondsList;
  if (!Array.isArray(windows) || windows.length < 1 || windows.length > 8) {
    return {
      ok: false, status: 'unknown', label: 'SIM',
      execution: 'none — read-only window grading; no keys, no signing, no execution',
      windows: null, blockers: ['window-list-known'],
      findings: [finding('window-list-known', false, 'Provide 1-8 window sizes; fail closed.')],
    };
  }
  const results = windows.map((w) => Object.assign({ windowSeconds: w }, assessTwapWindow(Object.assign({}, a, { windowSeconds: w }))));
  const blockers = [];
  results.forEach((r) => { if (!r.ok) blockers.push('window-' + r.windowSeconds + 's'); });
  const ok = blockers.length === 0;
  return {
    ok,
    status: ok ? 'twap-windows-proven' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only window grading; no keys, no signing, no execution',
    windows: results.map((r) => ({ windowSeconds: r.windowSeconds, status: r.status, twapPrice: r.twapPrice, blockers: r.blockers })),
    blockers,
  };
}

module.exports = { assessTwapWindow, assessTwapWindows };
