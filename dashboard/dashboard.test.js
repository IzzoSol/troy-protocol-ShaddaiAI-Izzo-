'use strict';
// Dashboard static checks: config integrity + fail-closed surfaces present.
const fs = require('fs'); const path = require('path');
let pass = 0, fail = 0;
function t(name, ok) { if (ok) { pass++; } else { fail++; console.log('FAIL', name); } }
const dir = __dirname;
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
const lawsSrc = fs.readFileSync(path.join(dir, 'laws.js'), 'utf8');
const cfgSrc = fs.readFileSync(path.join(dir, 'config.js'), 'utf8');
const Laws = require(path.join(dir, 'laws.js'));
const sandbox = { window: {} };
new Function('window', cfgSrc)(sandbox.window);
const cfg = sandbox.window.SHADDAI_ELYSIUM_CONFIG;
t('config exists', !!cfg);
t('mainnet chain 99901', cfg.networks.mainnet.chainId === 99901);
t('testnet labelled', cfg.networks.testnet.chainId === 99801);
t('9 contracts', cfg.contracts.length === 9);
t('all addresses valid', cfg.contracts.every(c => /^0x[0-9a-fA-F]{40}$/.test(c.address)));
t('pool config proven', cfg.poolConfig.baseFeePips === 3000 && cfg.poolConfig.agentFeePips === 1500);
t('no private key material', !/private_?key|mnemonic|seed phrase/i.test(html + app + lawsSrc + cfgSrc.replace(/No keys[^\n]*/g, '')));
t('fail-closed UNKNOWN in UI', html.includes('UNKNOWN') && app.includes('UNKNOWN'));
t('Built by Shaddai', html.includes('Built by Shaddai'));
t('upstream attribution', html.includes('troy-protocol/troy-protocol'));
t('BSL disclaimer', html.includes('BSL-1.1') && html.includes('not production-ready'));
t('unsigned intent only', lawsSrc.includes('unsigned-intent') && lawsSrc.includes('holds no keys') && app.includes('evaluatePrepare'));
t('laws shown', lawsSrc.includes('maxLeverage') && html.includes('kill switch'));
t('laws script loaded before app', html.indexOf('laws.js') > -1 && html.indexOf('laws.js') < html.indexOf('app.js'));
t('law inputs present', html.includes('id="lev"') && html.includes('id="impact"') && html.includes('id="costAck"'));
t('kill switch controls present', html.includes('id="ksEngage"') && html.includes('id="ksRelease"') && html.includes('id="ksOwnerConfirm"'));
t('refusal log surface present', html.includes('id="refusalLog"') && app.includes('renderRefusals'));
t('adapters labelled', cfg.adapters.every(a => ['LIVE', 'SIM', 'PROPOSAL'].includes(a.status)));
t('rpc from config', app.includes('net.rpc'));
t('snapshot labelled', html.includes('SNAPSHOT'));
t('mainnet snapshot qualified', html.includes('Mainnet snapshot'));
t('mobile table scroll wrap', html.includes('tablewrap') && app.includes('class="addr"'));
t('mismatch fail-closed tag', app.includes('MISMATCH — fail closed') && app.includes('protoTag'));
t('paper intent labelled', html.includes('PAPER'));

// --- Laws unit tests (2026-12-01 consistency audit): semantics mirror the
// mandate paper desk — 3x hard cap, >5% impact blocked, kill switch halts
// preparation, owner-confirmed release, named refusals, cost-before-charge.
const AT = '2026-12-01T20:00:00.000Z';
function prep(input, ctx) {
  const log = Laws.createRefusalLog();
  const r = Laws.evaluatePrepare(
    Object.assign({ amountUsd: 1000, leverage: 1, priceImpactPct: 0.5, costAcknowledged: true }, input || {}),
    Object.assign({ killSwitchEngaged: false, laneFeePips: 1500, network: 'mainnet', chainId: 99901, chainRead: 'ok', atIso: AT, log }, ctx || {}));
  return { r, log };
}
t('law constants match paper desk (3x / 5% / $0.01)', Laws.LAWS.MAX_LEVERAGE === 3 && Laws.LAWS.MAX_PRICE_IMPACT_PCT === 5 && Laws.LAWS.MIN_AMOUNT_USD === 0.01);
t('refusal codes use paper-desk names', ['AMOUNT_INVALID', 'LEVERAGE_EXCEEDED', 'IMPACT_EXCEEDED', 'KILL_SWITCH', 'KILL_SWITCH_RELEASE_UNAUTHORIZED', 'LANE_FEE_UNKNOWN', 'COST_NOT_ACKNOWLEDGED'].every(c => Laws.REFUSAL_CODES[c] === c));
t('happy path prepares unsigned intent with cost shown', (() => { const { r } = prep(); return r.ok && r.intent.unsigned === true && r.intent.kind === 'mandate-paper-intent' && r.intent.costEstimate.shownBeforeCharge === true; })());
t('lane cost math: $1000 at 1500 pips = $1.50 = 15 bps', (() => { const { r } = prep(); return r.intent.costEstimate.laneFeeUsd === 1.5 && r.intent.costEstimate.laneFeeBps === 15 && r.intent.costEstimate.totalEstimatedCostUsd === 1.5; })());
t('slippage labelled unknown, never invented', (() => { const { r } = prep(); return r.intent.costEstimate.slippageCostUsd === null && /unknown/.test(r.intent.costEstimate.slippage); })());
t('leverage exactly 3x allowed, above refused as hard law', prep({ leverage: 3 }).r.ok && prep({ leverage: 3.000001 }).r.code === 'LEVERAGE_EXCEEDED' && /3x hard law/.test(prep({ leverage: 3.5 }).r.reason));
t('leverage below 1x or non-numeric refused', prep({ leverage: 0.5 }).r.code === 'LEVERAGE_EXCEEDED' && prep({ leverage: NaN }).r.code === 'LEVERAGE_EXCEEDED');
t('impact exactly 5% allowed, above blocked as hard law', prep({ priceImpactPct: 5 }).r.ok && prep({ priceImpactPct: 5.01 }).r.code === 'IMPACT_EXCEEDED' && /5% hard law/.test(prep({ priceImpactPct: 6 }).r.reason));
t('missing impact fails closed', prep({ priceImpactPct: NaN }).r.code === 'IMPACT_EXCEEDED' && prep({ priceImpactPct: -1 }).r.code === 'IMPACT_EXCEEDED');
t('amount below minimum / non-finite refused', prep({ amountUsd: 0.009 }).r.code === 'AMOUNT_INVALID' && prep({ amountUsd: Infinity }).r.code === 'AMOUNT_INVALID' && prep({ amountUsd: 0 }).r.code === 'AMOUNT_INVALID');
t('kill switch beats every other gate', prep({ amountUsd: -5, leverage: 99 }, { killSwitchEngaged: true, killSwitchReason: 'test halt' }).r.code === 'KILL_SWITCH');
t('unknown lane fee fails closed (cost unprovable)', prep({}, { laneFeePips: undefined }).r.code === 'LANE_FEE_UNKNOWN' && prep({}, { laneFeePips: -1 }).r.code === 'LANE_FEE_UNKNOWN');
t('cost acknowledgement gates preparation, cost still shown', (() => { const { r } = prep({ costAcknowledged: false }); return r.code === 'COST_NOT_ACKNOWLEDGED' && r.refusal.costEstimate.laneFeeUsd === 1.5; })());
t('cost ack is strict boolean', prep({ costAcknowledged: 'true' }).r.code === 'COST_NOT_ACKNOWLEDGED' && prep({ costAcknowledged: 1 }).r.code === 'COST_NOT_ACKNOWLEDGED');
t('refusals are logged with sequence, code, reason', (() => { const { log } = prep({ leverage: 9 }); const e = log.entries[0]; return log.entries.length === 1 && e.seq === 1 && e.code === 'LEVERAGE_EXCEEDED' && !!e.reason && e.at === AT; })());
t('kill switch release needs owner confirmation', (() => { const ks = Laws.createKillSwitch(); const log = Laws.createRefusalLog(); Laws.engageKillSwitch(ks, 'halt', AT); const bad = Laws.releaseKillSwitch(ks, false, AT, log); const good = Laws.releaseKillSwitch(ks, true, AT, log); return bad.code === 'KILL_SWITCH_RELEASE_UNAUTHORIZED' && ks.engaged === false && good.ok === true && log.entries.length === 1; })());
t('intent laws object is unambiguous (no bare killSwitch flag)', (() => { const { r } = prep(); return r.intent.laws.killSwitchEngaged === false && r.intent.laws.killSwitchReleaseRequiresOwnerConfirmation === true && r.intent.laws.maxLeverage === 3 && r.intent.laws.maxPriceImpactPct === 5; })());
t('chain read carried honestly on intent', prep({}, { chainRead: 'unknown' }).r.intent.chainRead === 'unknown');
console.log('dashboard tests:', pass, 'passed,', fail, 'failed');
process.exit(fail ? 1 : 0);
