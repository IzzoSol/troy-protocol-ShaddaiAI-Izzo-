'use strict';
// Shaddai funding-rate extremes monitor for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only: no keys, no signing, no
// execution, no network. Perpetuals funding is the crowd's confession:
// a strongly positive rate means longs are paying to stay crowded,
// a strongly negative rate means shorts are. This monitor grades each
// supplied market's funding rate (bps per hour) against fixed
// crowded/elevated thresholds, annualizes the carry, and refuses to
// grade any feed older than one hour — a stale extreme is not an
// extreme, it is a guess. Missing rates, missing or future
// timestamps, duplicate markets, and an unknown "now" all fail
// closed as UNKNOWN with named blockers; a fresh market is never
// graded from another market's data.

const STALE_MS = 3600000; // a feed older than 1h is stale
const ELEVATED_BPS_PER_HOUR = 1; // |rate| at or above this reads elevated
const CROWDED_BPS_PER_HOUR = 5; // |rate| at or above this reads crowded
const HOURS_PER_YEAR = 8766; // 365.25 days * 24 hours

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round4(value) {
  const rounded = Math.round(value * 1e4) / 1e4;
  return rounded === 0 ? 0 : rounded;
}

function gradeRate(rateBpsPerHour) {
  if (rateBpsPerHour >= CROWDED_BPS_PER_HOUR) return 'crowded-long';
  if (rateBpsPerHour <= -CROWDED_BPS_PER_HOUR) return 'crowded-short';
  if (rateBpsPerHour >= ELEVATED_BPS_PER_HOUR) return 'elevated-long';
  if (rateBpsPerHour <= -ELEVATED_BPS_PER_HOUR) return 'elevated-short';
  return 'neutral';
}

function monitorFunding(args) {
  const a = args || {};
  const markets = Array.isArray(a.markets) ? a.markets : null;
  const findings = [];

  const nowKnown = isFiniteNumber(a.nowMs);
  findings.push(finding('now-known', nowKnown,
    nowKnown ? 'Reference time supplied; staleness can be judged.'
      : 'Reference time unknown; staleness cannot be judged, fail closed.'));

  const marketsPresent = markets !== null && markets.length > 0;
  findings.push(finding('markets-present', marketsPresent,
    marketsPresent ? markets.length + ' market feed(s) supplied.'
      : 'No market feeds supplied; fail closed.'));

  const entries = marketsPresent ? markets : [];
  const names = entries.map((m) => (m !== null && typeof m === 'object'
    && typeof m.market === 'string' && m.market.length > 0 ? m.market : null));
  const allNamed = marketsPresent && names.every((n) => n !== null);
  findings.push(finding('markets-named', allNamed,
    allNamed ? 'Every market feed carries a name.'
      : 'A market feed has no name; its grade cannot be attributed.'));

  const seen = {};
  let hasDuplicate = false;
  names.forEach((n) => {
    if (n !== null) {
      if (seen[n]) hasDuplicate = true;
      seen[n] = true;
    }
  });
  findings.push(finding('no-duplicate-markets', marketsPresent && !hasDuplicate,
    marketsPresent && !hasDuplicate ? 'No market appears twice.'
      : 'A market appears more than once; which feed is authoritative is unknown.'));

  const gradedMarkets = entries.map((m, i) => {
    const entry = m !== null && typeof m === 'object' ? m : {};
    const name = names[i];
    const tag = name === null ? '#' + i : name;
    const duplicated = name !== null && names.filter((n) => n === name).length > 1;

    const rateKnown = isFiniteNumber(entry.fundingRateBpsPerHour);
    findings.push(finding('rate-known:' + tag, rateKnown,
      rateKnown ? 'Funding rate ' + entry.fundingRateBpsPerHour + ' bps/hour for ' + tag + '.'
        : 'Funding rate unknown for ' + tag + '; fail closed.'));

    const timestampSane = isFiniteNumber(entry.timestampMs)
      && (!nowKnown || entry.timestampMs <= a.nowMs);
    findings.push(finding('timestamp-known:' + tag, timestampSane,
      timestampSane ? 'Feed timestamp present for ' + tag + '.'
        : 'Feed timestamp missing or in the future for ' + tag + '; fail closed.'));

    const ageMs = nowKnown && isFiniteNumber(entry.timestampMs)
      ? a.nowMs - entry.timestampMs : null;
    const fresh = nowKnown && timestampSane && ageMs <= STALE_MS;
    findings.push(finding('stale-feed:' + tag, fresh,
      fresh ? 'Feed for ' + tag + ' is ' + ageMs + 'ms old (limit ' + STALE_MS + 'ms).'
        : 'Feed for ' + tag + ' is stale or its age is unknown; extremes cannot be graded.'));

    const gradable = rateKnown && fresh && name !== null && !duplicated;
    const grade = gradable ? gradeRate(entry.fundingRateBpsPerHour) : 'unknown';
    const annualizedCarryBps = gradable
      ? round4(entry.fundingRateBpsPerHour * HOURS_PER_YEAR) : null;
    return {
      market: name,
      grade,
      fundingRateBpsPerHour: rateKnown ? entry.fundingRateBpsPerHour : null,
      annualizedCarryBps,
      annualizedCarryPct: annualizedCarryBps === null ? null : round4(annualizedCarryBps / 100),
      ageMs,
      stale: ageMs === null ? null : ageMs > STALE_MS,
    };
  });

  const blockers = findings.filter((f) => !f.pass);
  const graded = blockers.length === 0;

  const summary = {
    total: gradedMarkets.length,
    graded: gradedMarkets.filter((m) => m.grade !== 'unknown').length,
    crowdedLong: gradedMarkets.filter((m) => m.grade === 'crowded-long').length,
    crowdedShort: gradedMarkets.filter((m) => m.grade === 'crowded-short').length,
    elevatedLong: gradedMarkets.filter((m) => m.grade === 'elevated-long').length,
    elevatedShort: gradedMarkets.filter((m) => m.grade === 'elevated-short').length,
    neutral: gradedMarkets.filter((m) => m.grade === 'neutral').length,
    unknown: gradedMarkets.filter((m) => m.grade === 'unknown').length,
  };

  return {
    ok: graded,
    status: graded ? 'funding-graded' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only funding grades over supplied feeds; no keys, no signing, no execution',
    nowMs: nowKnown ? a.nowMs : null,
    markets: gradedMarkets,
    summary,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = {
  monitorFunding, gradeRate, STALE_MS, ELEVATED_BPS_PER_HOUR, CROWDED_BPS_PER_HOUR, HOURS_PER_YEAR,
};
