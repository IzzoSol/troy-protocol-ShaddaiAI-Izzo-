'use strict';
// Shaddai freshness grader for Troy/Elysium read bundles.
//
// Original Shaddai code. Read-only: no keys, no signing, no
// execution. Individual freshness checks answer pass/fail for one
// read; dashboards and agents also need one honest grade for a
// bundle of reads — which read is oldest, how close is it to its
// limit, and is the bundle usable at all? This grader gives every
// required read a grade (A: well inside its limit, B: inside its
// limit) and lets the worst required read set the bundle grade.
// A stale, future, unanchored, or missing required read makes the
// whole bundle UNKNOWN with a null score — a numeric score is
// never used to average a dead read into looking alive. Optional
// reads are graded and reported but cannot block or lift the
// bundle grade.

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function parseTime(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

const DEFAULT_MAX_AGE_MS = 60000;

// reads: [{ name, asOf, block?, maxAgeMs?, required? (default true) }]
function assessFreshnessGrade(args) {
  const a = args || {};
  const nowParsed = parseTime(a.now);
  const now = nowParsed != null ? nowParsed : Date.now();
  const defaultLimitKnown = a.defaultMaxAgeMs === undefined
    || (isFiniteNumber(a.defaultMaxAgeMs) && a.defaultMaxAgeMs > 0);
  const defaultMaxAgeMs = isFiniteNumber(a.defaultMaxAgeMs) && a.defaultMaxAgeMs > 0
    ? a.defaultMaxAgeMs : DEFAULT_MAX_AGE_MS;
  const requireBlock = a.requireBlock !== false;
  const reads = Array.isArray(a.reads) ? a.reads : null;
  const findings = [];

  findings.push(finding('now-known', a.now === undefined || nowParsed != null,
    a.now === undefined || nowParsed != null ? 'Evaluation time known.' : 'Evaluation time unparseable; fail closed.'));
  findings.push(finding('default-age-limit-known', defaultLimitKnown,
    defaultLimitKnown ? 'Default age limit known.' : 'Default age limit present but invalid; fail closed instead of defaulting.'));

  const readsKnown = !!reads && reads.length >= 1
    && reads.every((r) => r && typeof r.name === 'string' && r.name.length > 0);
  findings.push(finding('reads-known', readsKnown,
    readsKnown ? reads.length + ' read(s) to grade.' : 'At least one named read is required; fail closed.'));

  const graded = readsKnown ? reads.map((r) => {
    // A per-read limit that is present but invalid (0, negative, NaN)
    // blocks the read; silently widening it to the default would
    // grade a read fresh against a limit its caller never set.
    const maxAgeValid = r.maxAgeMs === undefined || (isFiniteNumber(r.maxAgeMs) && r.maxAgeMs > 0);
    const maxAgeMs = isFiniteNumber(r.maxAgeMs) && r.maxAgeMs > 0 ? r.maxAgeMs : defaultMaxAgeMs;
    const asOf = parseTime(r.asOf);
    const ageMs = asOf == null ? null : now - asOf;
    const required = r.required !== false;
    const blockKnown = Number.isInteger(r.block) && r.block >= 0;
    let grade = 'unknown';
    let blocker = null;
    if (asOf == null) blocker = 'timestamp-missing';
    else if (ageMs < 0) blocker = 'timestamp-in-future';
    else if (requireBlock && !blockKnown) blocker = 'block-missing';
    else if (!maxAgeValid) blocker = 'max-age-invalid';
    else if (ageMs > maxAgeMs) blocker = 'stale';
    else grade = ageMs <= maxAgeMs / 2 ? 'A' : 'B';
    return {
      name: r.name,
      required,
      ageMs,
      maxAgeMs,
      ageRatioBps: ageMs == null || ageMs < 0 ? null : Math.round(ageMs / maxAgeMs * 10000),
      block: blockKnown ? r.block : null,
      grade,
      blocker,
    };
  }) : [];

  const requiredGraded = graded.filter((g) => g.required);
  const requiredKnown = readsKnown && requiredGraded.length >= 1;
  findings.push(finding('required-reads-present', requiredKnown,
    requiredKnown ? requiredGraded.length + ' required read(s).'
      : 'A bundle with no required reads proves nothing; fail closed.'));

  const requiredBlockers = requiredGraded.filter((g) => g.blocker != null);
  findings.push(finding('required-reads-fresh', requiredKnown && requiredBlockers.length === 0,
    requiredBlockers.length === 0 && requiredKnown
      ? 'Every required read is fresh and anchored.'
      : 'Required read(s) blocked: ' + requiredBlockers.map((g) => g.name + ' (' + g.blocker + ')').join(', ') + '; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ok = blockers.length === 0;
  // Worst required grade wins; score is the mean headroom of
  // required reads and exists only when the bundle is usable.
  let overallGrade = 'unknown';
  let score = null;
  if (ok) {
    overallGrade = requiredGraded.some((g) => g.grade === 'B') ? 'B' : 'A';
    score = Math.round(requiredGraded.reduce((s, g) => s + (10000 - g.ageRatioBps), 0) / requiredGraded.length) / 100;
  }
  const oldest = requiredGraded.filter((g) => g.ageMs != null)
    .sort((x, y) => y.ageMs - x.ageMs)[0] || null;
  return {
    ok,
    status: ok ? 'freshness-graded' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only freshness grading; no keys, no signing, no execution',
    overallGrade,
    score,
    oldestRequiredRead: oldest ? { name: oldest.name, ageMs: oldest.ageMs, maxAgeMs: oldest.maxAgeMs } : null,
    reads: graded,
    findings,
    blockers: blockers.map((f) => f.name),
    checkedAt: new Date(now).toISOString(),
  };
}

module.exports = { assessFreshnessGrade, DEFAULT_MAX_AGE_MS };
