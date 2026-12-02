'use strict';
// Offline tests for shaddai-read-roundtrip: keccak/ABI vectors and
// fail-closed section logic against a canned transport. No network.
const assert = require('assert');
const {
  keccak256, selector, topic, encodeCall, words, decUint, decInt, decAddr,
  decBool, decAddressArray, runVerification,
} = require('./shaddai-read-roundtrip');

let passed = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log('ok -', name); });
}
function w(v) { return BigInt(v).toString(16).padStart(64, '0'); }
function aw(a) { return a.toLowerCase().replace(/^0x/, '').padStart(64, '0'); }

const BOOK = {
  poseidonFeed: '0x289eCEa47D1342EF099c1E46a3501b74B488dB22',
  poseidonFeedReader: '0xe89b77b4271cf0d5605dbb7189d5914db1fb7a74',
  priceHistory: '0x48de455540928f19e152cc15136da9b1f666bd63',
  mandateFactory: '0x6f043507729D617c78235dE20Bd4812b44be5E46',
  agentLaneHook: '0x98e560081FE827BB718160a0fe5530E87331E0C4',
  poolManager: '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1',
};
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const OWNER = '0x2222222222222222222222222222222222222222';
const FEED_ID = '0x' + 'ab'.repeat(32);
const POOL_ID = '0x' + 'cd'.repeat(32);
const NOW = 1765000000;

function cannedRpc(overrides) {
  const o = overrides || {};
  const px = 250000000n; // $2.50 at 1e8
  return async function rpc(method, params) {
    if (method === 'eth_chainId') return '0x1863d';
    if (method === 'eth_blockNumber') return '0x' + (14000000).toString(16);
    if (method === 'eth_getLogs') {
      const t0 = params[0].topics[0];
      if (t0 === topic('FeedCreated(bytes32,uint8,bytes32,uint16,uint24)')) {
        if (!o.discoverFeed) return [];
        return [{ topics: [t0, FEED_ID, '0x' + w(1)], data: '0x' + w(159) + w(60) + w(0) }];
      }
      if (t0 === topic('AccountCreated(address,address,uint256)')) {
        if (o.noAccounts) return [];
        return [{ topics: [t0, '0x' + aw(OWNER), '0x' + aw(ACCOUNT)] }];
      }
      if (t0 === topic('Configured(bytes32,(uint32,bool,uint8,uint8,uint24,uint24,uint24,uint16,uint16,uint16))')) {
        if (o.noPools) return [];
        return [{ topics: [t0, POOL_ID] }];
      }
      return [];
    }
    if (method !== 'eth_call') throw new Error('unexpected ' + method);
    const { to, data } = params[0];
    const sel = data.slice(0, 10);
    const S = (sig) => selector(sig);
    if (o.revertOn && sel === S(o.revertOn)) throw new Error('eth_call RPC error: execution reverted');
    if (sel === S('maxAge()')) return '0x' + w(30);
    if (sel === S('oraclePx(uint32)')) return o.malformedOraclePx ? '0x' + w(px) + 'abcd' : '0x' + w(px);
    if (sel === S('markPx(uint32)')) return '0x' + w(px + 100000n);
    if (sel === S('fresh(uint32)')) return '0x' + w(1);
    if (sel === S('ticks(uint32)')) return '0x' + w(px + 100000n) + w(px) + w(1000) + w(2000) + w(NOW - 5);
    if (sel === S('feed()')) return '0x' + aw(BOOK.poseidonFeed);
    if (sel === S('reader()')) return '0x' + aw(BOOK.poseidonFeedReader);
    if (sel === S('poolManager()')) return '0x' + aw(BOOK.poolManager);
    if (sel === S('pm()')) return '0x' + aw(BOOK.poolManager);
    if (sel === S('oracle()')) return '0x' + aw(BOOK.poseidonFeed);
    if (sel === S('registry()')) return '0x' + aw(BOOK.mandateFactory);
    if (sel === S('coreFeedId(uint8,uint32)')) return FEED_ID;
    if (sel === S('getFeed(bytes32)')) {
      if (o.discoverFeed && !o._feedSeen) { o._feedSeen = true; return '0x' + w(0).repeat(12); }
      if (o.noFeed) return '0x' + w(0).repeat(12);
      return '0x' + w(1) + w(5) + w(128) + w(128) + w(159) + w(0) + w(0) + w(0) + w(px) + w(1) + w(0) + w(0);
    }
    if (sel === S('latestPrice(bytes32)')) return '0x' + w(px) + w(NOW - 10);
    if (sel === S('age(bytes32)')) return '0x' + w(10);
    if (sel === S('oldestTimestamp(bytes32)')) return '0x' + w(NOW - 7200);
    if (sel === S('twap(bytes32,uint32)')) return '0x' + w(o.twapPx !== undefined ? o.twapPx : px + 500000n);
    if (sel === S('feeBps()')) return '0x' + w(0);
    if (sel === S('treasury()')) return '0x' + aw('0x0000000000000000000000000000000000000000');
    if (sel === S('isAccount(address)')) return '0x' + w(1);
    if (sel === S('owner()')) return '0x' + aw(OWNER);
    if (sel === S('agent()')) return '0x' + aw('0x3333333333333333333333333333333333333333');
    if (sel === S('paused()')) return '0x' + w(0);
    if (sel === S('halted()')) return '0x' + w(0);
    if (sel === S('limits()')) return '0x' + w(100000000) + w(500000000) + w(100) + w(2000) + w(60) + w(NOW + 86400);
    if (sel === S('dailyUsedUsd()')) return '0x' + w(0);
    if (sel === S('highWater()')) return '0x' + w(1000000000);
    if (sel === S('tokenCount()')) return '0x' + w(2);
    if (sel === S('accountValue()')) return '0x' + w(1000000000);
    if (sel === S('accountsOf(address)')) return '0x' + w(32) + w(1) + aw(ACCOUNT);
    if (sel === S('isMandateAccount(address)')) {
      const who = decAddr(data.slice(10, 74));
      return '0x' + w(who === ACCOUNT ? 1 : 0);
    }
    if (sel === S('configs(bytes32)')) {
      return '0x' + w(159) + w(1) + w(18) + w(6) + w(3000) + w(1500) + w(10000) + w(50) + w(5000) + w(0);
    }
    throw new Error('unhandled selector ' + sel + ' to ' + to);
  };
}

(async () => {
  await t('keccak256 empty vector', () => {
    assert.strictEqual(keccak256('').toString('hex'),
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  });
  await t('keccak256 abc vector', () => {
    assert.strictEqual(keccak256('abc').toString('hex'),
      '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  });
  await t('selector transfer vector', () => {
    assert.strictEqual(selector('transfer(address,uint256)'), '0xa9059cbb');
  });
  await t('selector oraclePx stable', () => {
    assert.strictEqual(selector('oraclePx(uint32)'), selector('oraclePx(uint32)'));
    assert.notStrictEqual(selector('oraclePx(uint32)'), selector('markPx(uint32)'));
  });
  await t('encodeCall uint+address', () => {
    const d = encodeCall('isAccount(address)', [{ t: 'address', v: ACCOUNT }]);
    assert.strictEqual(d.length, 2 + 8 + 64);
    assert.strictEqual(decAddr(d.slice(10)), ACCOUNT);
  });
  await t('decode int negative', () => {
    const neg = (2n ** 256n - 5n).toString(16).padStart(64, '0');
    assert.strictEqual(decInt(neg), -5n);
  });
  await t('decode address array', () => {
    const hex = '0x' + w(32) + w(2) + aw(ACCOUNT) + aw(OWNER);
    assert.deepStrictEqual(decAddressArray(hex), [ACCOUNT, OWNER]);
  });
  await t('decode bool/uint words', () => {
    const ws = words('0x' + w(1) + w(42));
    assert.strictEqual(decBool(ws[0]), true);
    assert.strictEqual(decUint(ws[1]), 42n);
  });
  await t('full canned run proves all four links', async () => {
    const r = await runVerification(cannedRpc(), BOOK);
    assert.strictEqual(r.chainIdMatches99901, true);
    assert.deepStrictEqual(r.proven.sort(),
      ['agent-lane-quote', 'mandate-account', 'oracle-price', 'pricehistory-twap']);
    assert.strictEqual(r.sections.lane.values.quoteExample.mandateFeeUsd, 1.5);
    assert.strictEqual(r.sections.lane.values.quoteExample.publicFeeUsd, 3);
  });
  await t('missing feed fails closed', async () => {
    const r = await runVerification(cannedRpc({ noFeed: true }), BOOK);
    assert.strictEqual(r.sections.priceHistory.status, 'unknown');
    assert.strictEqual(r.sections.oracle.status, 'proven');
  });
  await t('discovered feed proves history link', async () => {
    const r = await runVerification(cannedRpc({ discoverFeed: true }), BOOK);
    assert.strictEqual(r.sections.priceHistory.status, 'proven');
    assert.strictEqual(r.sections.priceHistory.values.discoveredFeeds.length, 1);
  });
  await t('no mandate accounts fails closed', async () => {
    const r = await runVerification(cannedRpc({ noAccounts: true }), BOOK);
    assert.strictEqual(r.sections.mandate.status, 'unknown');
  });
  await t('no configured pools fails closed', async () => {
    const r = await runVerification(cannedRpc({ noPools: true }), BOOK);
    assert.strictEqual(r.sections.lane.status, 'unknown');
  });
  await t('reverting oracle read fails closed', async () => {
    const r = await runVerification(cannedRpc({ revertOn: 'oraclePx(uint32)' }), BOOK);
    assert.strictEqual(r.sections.oracle.status, 'unknown');
  });
  await t('wrong chain fails closed', async () => {
    const rpc = async (m) => (m === 'eth_chainId' ? '0x1' : '0x0');
    const r = await runVerification(rpc, BOOK);
    assert.strictEqual(r.chainIdMatches99901, false);
    assert.strictEqual(r.sections.oracle.status, 'unknown');
    assert.deepStrictEqual(r.proven, []);
    assert.ok(r.notProven.includes('oracle-price'));
    assert.ok(r.notProven.includes('any execution path'));
  });
  await t('encodeCall rejects out-of-range args', () => {
    assert.throws(() => encodeCall('f(uint32)', [{ t: 'uint', v: -1 }]));
    assert.throws(() => encodeCall('f(address)', [{ t: 'address', v: '0x123' }]));
    assert.throws(() => encodeCall('f(bytes32)', [{ t: 'bytes32', v: '0x1234' }]));
  });
  await t('bool word above 1 is rejected', () => {
    assert.throws(() => decBool(w(2)));
    assert.strictEqual(decBool(w(0)), false);
  });
  await t('malformed address array is rejected', () => {
    assert.throws(() => decAddressArray('0x' + w(1) + w(0)));
    assert.throws(() => decAddressArray('0x' + w(32) + w(5) + aw(ACCOUNT)));
    assert.throws(() => decAddressArray('0x' + w(32)));
  });
  await t('truncated returndata fails the oracle link closed', async () => {
    const r = await runVerification(cannedRpc({ malformedOraclePx: true }), BOOK);
    assert.strictEqual(r.sections.oracle.status, 'unknown');
  });
  await t('TWAP tolerance boundary is exact, not floored', async () => {
    // 500.4 bps of deviation floors to 500 in integer bps but must fail.
    const r = await runVerification(cannedRpc({ twapPx: 250000000n + 12510000n }), BOOK);
    assert.strictEqual(r.sections.priceHistory.values.twapVsOracleBps, 500);
    assert.strictEqual(r.sections.priceHistory.status, 'unknown');
    const exact = await runVerification(cannedRpc({ twapPx: 250000000n + 12500000n }), BOOK);
    assert.strictEqual(exact.sections.priceHistory.status, 'proven');
  });
  console.log(passed + ' passed, 0 failed');
})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
