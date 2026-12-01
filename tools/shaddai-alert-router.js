'use strict';
// Shaddai alert router for Troy/Elysium integrations.
//
// Original Shaddai code. Prepare-only: it classifies findings into
// severities and prepares a notification manifest — it sends
// nothing, holds no credentials, and opens no network connections.
// Monitoring stacks pair condition checks with a severity model so
// a stale feed and a breached daily cap do not page the same way.
// This router takes the named blockers our other tools already
// produce, grades each one, and dedupes repeat alerts inside a
// cooldown window. Unknown conditions fail closed as high severity
// rather than being silently dropped.

const SEVERITY = {
  'stale-feed': 'high',
  'deviation-breach': 'high',
  'wide-confidence': 'medium',
  'daily-circuit-breaker': 'high',
  'leverage-within-laws': 'critical',
  'liquidation-buffer': 'critical',
  'heartbeat-live': 'high',
  'account-exists-onchain': 'medium',
  'lane-authorized': 'medium',
  'not-revoked': 'high',
  'not-expired': 'medium',
  'within-remaining-budget': 'medium',
  'fee-within-venue-cap': 'medium',
  'fee-within-user-approval': 'medium',
  'builder-value-floor': 'low',
  'slice-impact-within-laws': 'high',
  'deviation-guard-clear': 'medium',
};

const RANK = { low: 1, medium: 2, high: 3, critical: 4, unknown: 3 };

function classifyBlocker(name) {
  return Object.prototype.hasOwnProperty.call(SEVERITY, name) ? SEVERITY[name] : 'unknown';
}

function routeAlerts(args) {
  const a = args || {};
  const events = Array.isArray(a.events) ? a.events : null;
  const cooldown = typeof a.cooldownSeconds === 'number' && a.cooldownSeconds >= 0
    ? a.cooldownSeconds : 300;
  const now = typeof a.nowSeconds === 'number' ? a.nowSeconds : null;
  const findings = [];

  findings.push({ name: 'events-known', pass: events !== null,
    detail: events !== null ? events.length + ' event(s) supplied.' : 'Events missing; fail closed.' });
  findings.push({ name: 'clock-known', pass: now !== null,
    detail: now !== null ? 'Routing at t=' + now + 's.' : 'Current time unknown; cooldown cannot be graded.' });

  const alerts = [];
  const suppressed = [];
  if (events !== null && now !== null) {
    const lastSeen = {};
    for (const ev of events) {
      const name = ev && typeof ev.blocker === 'string' ? ev.blocker : 'unnamed';
      const at = ev && typeof ev.atSeconds === 'number' ? ev.atSeconds : null;
      if (at === null) {
        alerts.push({ blocker: name, severity: 'unknown', atSeconds: null, reason: 'event time unknown; fail closed' });
        continue;
      }
      if (lastSeen[name] !== undefined && at - lastSeen[name] < cooldown) {
        suppressed.push({ blocker: name, atSeconds: at, reason: 'inside ' + cooldown + 's cooldown' });
        continue;
      }
      lastSeen[name] = at;
      alerts.push({ blocker: name, severity: classifyBlocker(name), atSeconds: at });
    }
  }
  alerts.sort((x, y) => (RANK[y.severity] || 0) - (RANK[x.severity] || 0));
  const blockers = findings.filter((f) => !f.pass);
  const routed = blockers.length === 0;
  return {
    ok: routed,
    status: routed ? 'alerts-routed' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only manifest; nothing is sent and no credentials are held',
    highestSeverity: alerts.length > 0 ? alerts[0].severity : 'none',
    alerts,
    suppressed,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { routeAlerts, classifyBlocker, SEVERITY };
