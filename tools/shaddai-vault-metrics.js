'use strict';
// Shaddai vault risk metrics for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only: no keys, no signing, no
// execution, no network. A vault dashboard lives or dies on whether
// its risk numbers describe the NAV series that was actually
// supplied — the deepest peak-to-trough loss, how violently the NAV
// moves period to period, and what the trailing windows really
// earned. This tool computes those deterministically from a supplied
// series: max drawdown, volatility (sample standard deviation of
// simple returns), Sharpe ratio at a zero risk-free rate, and APR
// over trailing 7/30/90-day windows. There is no forecasting and no
// model anywhere in it — every number is arithmetic on the input.
// A short series, a time gap, a non-positive NAV, or a disordered
// timestamp fails closed as UNKNOWN; a metric that cannot be
// computed from the series (a window the series does not span, a
// Sharpe ratio at zero volatility) reads null, never invented.

const MIN_POINTS = 10; // fewer points than this cannot support risk metrics
const MAX_GAP_MULTIPLE = 2; // an interval over 2x the median interval is a gap
const MS_PER_DAY = 86400000;
const DAYS_PER_YEAR = 365.25;
const WINDOW_DAYS = [7, 30, 90];
const MIN_VOLATILITY_FOR_SHARPE = 1e-12; // below this, return variation is numerical noise, not risk

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round6(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function unknownWindows(detail) {
  return WINDOW_DAYS.map((days) => ({
    days, status: 'unknown', apr: null, startTimestampMs: null, elapsedDays: null, detail,
  }));
}

function computeVaultMetrics(args) {
  const a = args || {};
  const series = Array.isArray(a.series) ? a.series : null;
  const findings = [];

  const present = series !== null && series.length > 0;
  findings.push(finding('series-present', present,
    present ? 'NAV series supplied with ' + series.length + ' points.'
      : 'NAV series missing or empty; fail closed.'));

  const enoughPoints = present && series.length >= MIN_POINTS;
  findings.push(finding('min-points', enoughPoints,
    enoughPoints ? 'Series has at least ' + MIN_POINTS + ' points.'
      : 'Series has fewer than ' + MIN_POINTS + ' points; risk metrics cannot be supported.'));

  const wellFormed = present && series.every((p) => p !== null && typeof p === 'object'
    && isFiniteNumber(p.timestampMs) && isFiniteNumber(p.nav));
  findings.push(finding('points-well-formed', wellFormed,
    wellFormed ? 'Every point carries a finite timestampMs and nav.'
      : 'A point is missing a finite timestampMs or nav; fail closed.'));

  const navPositive = wellFormed && series.every((p) => p.nav > 0);
  findings.push(finding('nav-positive', navPositive,
    navPositive ? 'Every NAV is positive.'
      : 'A NAV is zero or negative; returns and drawdown cannot be computed.'));

  const increasing = wellFormed
    && series.every((p, i) => i === 0 || p.timestampMs > series[i - 1].timestampMs);
  findings.push(finding('timestamps-increasing', increasing,
    increasing ? 'Timestamps strictly increase.'
      : 'Timestamps are duplicated or out of order; fail closed.'));

  let medianIntervalMs = null;
  let maxIntervalMs = null;
  if (increasing && series.length >= 2) {
    const intervals = [];
    for (let i = 1; i < series.length; i += 1) {
      intervals.push(series[i].timestampMs - series[i - 1].timestampMs);
    }
    medianIntervalMs = median(intervals.slice().sort((x, y) => x - y));
    maxIntervalMs = Math.max.apply(null, intervals);
  }
  const noGaps = increasing && medianIntervalMs !== null && medianIntervalMs > 0
    && maxIntervalMs <= MAX_GAP_MULTIPLE * medianIntervalMs;
  findings.push(finding('no-gaps', noGaps,
    noGaps ? 'Widest interval ' + maxIntervalMs + 'ms is within ' + MAX_GAP_MULTIPLE
        + 'x the median interval ' + medianIntervalMs + 'ms.'
      : 'Series has a time gap (widest interval ' + maxIntervalMs + 'ms, median '
        + medianIntervalMs + 'ms); metrics over a gap would be invented.'));

  const blockers = findings.filter((f) => !f.pass);
  const graded = blockers.length === 0;

  let metrics = {
    totalReturn: null, maxDrawdown: null, maxDrawdownBps: null,
    drawdownPeakTimestampMs: null, drawdownTroughTimestampMs: null,
    meanReturn: null, volatility: null, annualizedVolatility: null,
    sharpe: null, sharpePerPeriod: null, periodsPerYear: null,
  };
  let windows = unknownWindows('Series failed validation; window APR cannot be computed.');
  const unavailableMetrics = [];
  const unavailableWindows = [];

  if (graded) {
    const returns = [];
    for (let i = 1; i < series.length; i += 1) {
      returns.push(series[i].nav / series[i - 1].nav - 1);
    }
    const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
    const variance = returns.reduce((sum, r) => sum + (r - mean) * (r - mean), 0)
      / (returns.length - 1);
    const stdev = Math.sqrt(variance);
    const periodsPerYear = DAYS_PER_YEAR * MS_PER_DAY / medianIntervalMs;
    const annualizer = Math.sqrt(periodsPerYear);

    let peakNav = series[0].nav;
    let peakTs = series[0].timestampMs;
    let maxDrawdown = 0;
    let ddPeakTs = series[0].timestampMs;
    let ddTroughTs = series[0].timestampMs;
    for (let i = 1; i < series.length; i += 1) {
      if (series[i].nav > peakNav) {
        peakNav = series[i].nav;
        peakTs = series[i].timestampMs;
      }
      const drawdown = (peakNav - series[i].nav) / peakNav;
      if (drawdown > maxDrawdown) {
        maxDrawdown = drawdown;
        ddPeakTs = peakTs;
        ddTroughTs = series[i].timestampMs;
      }
    }

    let sharpe = null;
    let sharpePerPeriod = null;
    if (stdev > MIN_VOLATILITY_FOR_SHARPE) {
      sharpePerPeriod = mean / stdev;
      sharpe = sharpePerPeriod * annualizer;
    } else {
      unavailableMetrics.push('sharpe');
    }

    metrics = {
      totalReturn: round6(series[series.length - 1].nav / series[0].nav - 1),
      maxDrawdown: round6(maxDrawdown),
      maxDrawdownBps: Math.round(maxDrawdown * 10000),
      drawdownPeakTimestampMs: ddPeakTs,
      drawdownTroughTimestampMs: ddTroughTs,
      meanReturn: round6(mean),
      volatility: round6(stdev),
      annualizedVolatility: round6(stdev * annualizer),
      sharpe: sharpe === null ? null : round6(sharpe),
      sharpePerPeriod: sharpePerPeriod === null ? null : round6(sharpePerPeriod),
      periodsPerYear: round6(periodsPerYear),
    };

    const last = series[series.length - 1];
    windows = WINDOW_DAYS.map((days) => {
      const cutoff = last.timestampMs - days * MS_PER_DAY;
      let start = null;
      for (let i = series.length - 1; i >= 0; i -= 1) {
        if (series[i].timestampMs <= cutoff) { start = series[i]; break; }
      }
      if (start === null) {
        unavailableWindows.push(days);
        return {
          days, status: 'unknown', apr: null, startTimestampMs: null, elapsedDays: null,
          detail: 'Series does not span ' + days + ' days; window APR cannot be computed.',
        };
      }
      const elapsedDays = (last.timestampMs - start.timestampMs) / MS_PER_DAY;
      const apr = Math.pow(last.nav / start.nav, DAYS_PER_YEAR / elapsedDays) - 1;
      return {
        days, status: 'computed', apr: round6(apr),
        startTimestampMs: start.timestampMs, elapsedDays: round6(elapsedDays),
        detail: 'APR over the trailing ' + days + '-day window from the last point at or before the cutoff.',
      };
    });
  } else {
    unavailableWindows.push.apply(unavailableWindows, WINDOW_DAYS);
  }

  return {
    ok: graded,
    status: graded ? 'metrics-computed' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only metrics over a supplied series; no keys, no signing, no execution',
    pointCount: present ? series.length : 0,
    returnCount: graded ? series.length - 1 : null,
    spanDays: graded
      ? round6((series[series.length - 1].timestampMs - series[0].timestampMs) / MS_PER_DAY) : null,
    startTimestampMs: graded ? series[0].timestampMs : null,
    endTimestampMs: graded ? series[series.length - 1].timestampMs : null,
    startNav: graded ? series[0].nav : null,
    endNav: graded ? series[series.length - 1].nav : null,
    medianIntervalMs: graded ? medianIntervalMs : null,
    totalReturn: metrics.totalReturn,
    maxDrawdown: metrics.maxDrawdown,
    maxDrawdownBps: metrics.maxDrawdownBps,
    drawdownPeakTimestampMs: metrics.drawdownPeakTimestampMs,
    drawdownTroughTimestampMs: metrics.drawdownTroughTimestampMs,
    meanReturn: metrics.meanReturn,
    volatility: metrics.volatility,
    annualizedVolatility: metrics.annualizedVolatility,
    sharpe: metrics.sharpe,
    sharpePerPeriod: metrics.sharpePerPeriod,
    periodsPerYear: metrics.periodsPerYear,
    windows,
    unavailableMetrics,
    unavailableWindows,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = {
  computeVaultMetrics, MIN_POINTS, MAX_GAP_MULTIPLE, WINDOW_DAYS, DAYS_PER_YEAR,
  MIN_VOLATILITY_FOR_SHARPE,
};
