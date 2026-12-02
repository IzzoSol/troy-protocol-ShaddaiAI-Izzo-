'use strict';
// Shaddai read round-trip verifier for Troy / Elysium interfaces.
//
// Original Shaddai code. Read-only: eth_chainId, eth_blockNumber, eth_call
// and eth_getLogs only. No signing, no keys, no transactions, no execution
// path. Every link is fail-closed: a revert, a missing feed, a linkage
// mismatch or an undecodable reply leaves that link `unknown`, never
// "probably fine". A link is `proven` only when its checks pass against
// chain state at one pinned block.
//
// Interface signatures are taken from Troy's MIT-licensed interface files
// (IPoseidonFeed, IMandate) and the public read surface documented in the
// Troy repo. Troy production code (BSL 1.1) is not copied here; this tool
// only encodes calls and decodes replies.

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- keccak
// Keccak-256 (Ethereum variant) over BigInt lanes. Rate 1088, suffix 0x01.
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const RHO = [
  [0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56], [27, 20, 39, 8, 14],
];
const MASK64 = (1n << 64n) - 1n;
function rotl(x, n) { return n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64; }
function keccakF(state) {
  for (let round = 0; round < 24; round++) {
    const c = [];
    for (let x = 0; x < 5; x++) c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 5; y++) state[x + 5 * y] ^= d;
    }
    const b = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
      b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(state[x + 5 * y], RHO[x][y]);
    }
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
      state[x + 5 * y] = b[x + 5 * y] ^ ((~b[((x + 1) % 5) + 5 * y] & MASK64) & b[((x + 2) % 5) + 5 * y]);
    }
    state[0] ^= RC[round];
  }
}
function keccak256(data) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  const rate = 136;
  const state = new Array(25).fill(0n);
  let offset = 0;
  while (offset + rate <= bytes.length) {
    for (let i = 0; i < rate; i++) state[(i >> 3)] ^= BigInt(bytes[offset + i]) << BigInt(8 * (i & 7));
    keccakF(state);
    offset += rate;
  }
  const block = Buffer.alloc(rate);
  bytes.copy(block, 0, offset);
  block[bytes.length - offset] ^= 0x01;
  block[rate - 1] ^= 0x80;
  for (let i = 0; i < rate; i++) state[(i >> 3)] ^= BigInt(block[i]) << BigInt(8 * (i & 7));
  keccakF(state);
  const out = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) out[i] = Number((state[i >> 3] >> BigInt(8 * (i & 7))) & 0xffn);
  return out;
}
function selector(sig) { return '0x' + keccak256(sig).subarray(0, 4).toString('hex'); }
function topic(sig) { return '0x' + keccak256(sig).toString('hex'); }

// ------------------------------------------------------------------- ABI
function word(value) { // uint256 word from BigInt/number
  const v = BigInt(value);
  if (v < 0n || v >= (1n << 256n)) throw new Error('uint256 out of range: ' + value);
  return v.toString(16).padStart(64, '0');
}
function encodeCall(sig, args) {
  // args: [{t:'uint'|'address'|'bytes32'|'bool', v}]
  let data = selector(sig).slice(2);
  for (const a of args || []) {
    if (a.t === 'uint') data += word(a.v);
    else if (a.t === 'address') {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(a.v))) throw new Error('invalid address arg: ' + a.v);
      data += String(a.v).toLowerCase().replace(/^0x/, '').padStart(64, '0');
    } else if (a.t === 'bytes32') {
      if (!/^0x[0-9a-fA-F]{64}$/.test(String(a.v))) throw new Error('invalid bytes32 arg: ' + a.v);
      data += String(a.v).toLowerCase().replace(/^0x/, '').padStart(64, '0');
    } else if (a.t === 'bool') data += word(a.v ? 1 : 0);
    else throw new Error('unsupported arg type ' + a.t);
  }
  return '0x' + data;
}
function words(hex) {
  const h = String(hex || '0x').replace(/^0x/, '');
  const out = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(h.slice(i, i + 64));
  return out;
}
function decUint(w) { return BigInt('0x' + w); }
function decInt(w) {
  const v = BigInt('0x' + w);
  return v >= (1n << 255n) ? v - (1n << 256n) : v;
}
function decAddr(w) { return '0x' + w.slice(24).toLowerCase(); }
function decBool(w) {
  const v = BigInt('0x' + w);
  if (v > 1n) throw new Error('invalid bool word: ' + w);
  return v !== 0n;
}
function decAddressArray(hex) {
  const ws = words(hex);
  if (ws.length < 2) throw new Error('address array returndata too short');
  const offRaw = decUint(ws[0]);
  if (offRaw % 32n !== 0n) throw new Error('address array offset not word-aligned');
  const off = Number(offRaw / 32n);
  if (off < 1 || off >= ws.length) throw new Error('address array offset out of range');
  const len = Number(decUint(ws[off]));
  if (!Number.isFinite(len) || off + 1 + len > ws.length) throw new Error('address array length exceeds returndata');
  const out = [];
  for (let i = 0; i < len; i++) out.push(decAddr(ws[off + 1 + i]));
  return out;
}
function sameAddr(a, b) { return String(a).toLowerCase() === String(b).toLowerCase(); }

// ------------------------------------------------------------------ RPC
function makeRpc(url, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  return async function rpc(method, params) {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw new Error(method + ' HTTP ' + res.status);
    const body = await res.json();
    if (body.error) {
      const err = new Error(method + ' RPC error: ' + JSON.stringify(body.error));
      err.rpcError = body.error;
      throw err;
    }
    return body.result;
  };
}

// ------------------------------------------------------------- verifier
const HYPE_ASSET = 159; // Troy Oracle asset id for HYPE (Troy docs).
const FACTORY_DEPLOY_BLOCK = 13725752; // MandateFactory deploy block (Troy docs).

function section(name) { return { name, status: 'unknown', checks: [], values: {} }; }
function check(sec, name, pass, detail) {
  sec.checks.push({ name, pass: !!pass, detail: String(detail) });
  return !!pass;
}
function finish(sec) {
  sec.status = sec.checks.length > 0 && sec.checks.every((c) => c.pass) ? 'proven' : 'unknown';
  return sec;
}

async function call(rpc, to, sig, args, blockTag) {
  const data = encodeCall(sig, args);
  const result = await rpc('eth_call', [{ to, data }, blockTag]);
  if (!result || result === '0x') throw new Error(sig + ' returned empty data');
  // Every return read here is ABI words: reject truncated or non-hex
  // returndata instead of decoding a partial word as if it were whole.
  if (!/^0x([0-9a-fA-F]{64})+$/.test(result)) throw new Error(sig + ' returned malformed data');
  return result;
}

async function verifyOracle(rpc, book, blockTag) {
  const sec = section('oracle-price');
  const feed = book.poseidonFeed;
  const reader = book.poseidonFeedReader;
  try {
    const maxAge = Number(decUint(words(await call(rpc, feed, 'maxAge()', [], blockTag))[0]));
    sec.values.maxAgeSeconds = maxAge;
    check(sec, 'feed-maxAge-readable', maxAge > 0, 'maxAge() = ' + maxAge + 's');
    const oraclePx = decUint(words(await call(rpc, feed, 'oraclePx(uint32)', [{ t: 'uint', v: HYPE_ASSET }], blockTag))[0]);
    const markPx = decUint(words(await call(rpc, feed, 'markPx(uint32)', [{ t: 'uint', v: HYPE_ASSET }], blockTag))[0]);
    const fresh = decBool(words(await call(rpc, feed, 'fresh(uint32)', [{ t: 'uint', v: HYPE_ASSET }], blockTag))[0]);
    sec.values.hypeOraclePx1e8 = oraclePx.toString();
    sec.values.hypeMarkPx1e8 = markPx.toString();
    sec.values.hypeFresh = fresh;
    check(sec, 'oraclePx-nonzero', oraclePx > 0n, 'oraclePx(159) = ' + oraclePx.toString() + ' (1e8 USD)');
    check(sec, 'markPx-nonzero', markPx > 0n, 'markPx(159) = ' + markPx.toString() + ' (1e8 USD)');
    check(sec, 'fresh-true', fresh === true, 'fresh(159) = ' + fresh);
    const tickWs = words(await call(rpc, feed, 'ticks(uint32)', [{ t: 'uint', v: HYPE_ASSET }], blockTag));
    const tickOracle = decUint(tickWs[1]);
    const tickAt = Number(decUint(tickWs[4]));
    sec.values.tickOracle1e8 = tickOracle.toString();
    sec.values.tickAt = tickAt;
    check(sec, 'ticks-agree-with-oraclePx', tickOracle === oraclePx, 'ticks(159).oracle = ' + tickOracle.toString());
    const readerFeed = decAddr(words(await call(rpc, reader, 'feed()', [], blockTag))[0]);
    check(sec, 'reader-points-at-feed', sameAddr(readerFeed, feed), 'PoseidonFeedReader.feed() = ' + readerFeed);
    const readerPx = decUint(words(await call(rpc, reader, 'oraclePx(uint32)', [{ t: 'uint', v: HYPE_ASSET }], blockTag))[0]);
    check(sec, 'reader-agrees-with-feed', readerPx === oraclePx, 'reader.oraclePx(159) = ' + readerPx.toString());
  } catch (e) {
    check(sec, 'oracle-roundtrip', false, 'read failed: ' + e.message);
  }
  return finish(sec);
}

async function discoverCoreFeed(rpc, ph, latestBlock) {
  // FeedCreated(bytes32 indexed feedId, Kind indexed kind, bytes32 key,
  // uint16 minInterval, uint24 maxTickMove). Core feeds carry
  // key = bytes32(uint256(asset)). Prefer CoreOracle (kind 1) over
  // CoreMark (kind 2); both record Troy Oracle prices through the reader.
  const createdTopic = topic('FeedCreated(bytes32,uint8,bytes32,uint16,uint24)');
  const wantKey = word(HYPE_ASSET);
  const found = [];
  const chunk = 200000;
  const from0 = Math.max(0, latestBlock - 4000000);
  for (let from = from0; from <= latestBlock; from += chunk) {
    const to = Math.min(latestBlock, from + chunk - 1);
    const logs = await rpc('eth_getLogs', [{
      address: ph, topics: [createdTopic],
      fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16),
    }]);
    for (const log of logs || []) {
      if (!log.topics || log.topics.length < 3) continue;
      const kind = Number(BigInt(log.topics[2]));
      const dataWs = words(log.data);
      if ((kind === 1 || kind === 2) && dataWs[0] === wantKey) {
        found.push({ feedId: log.topics[1], kind, minInterval: Number(decUint(dataWs[1])) });
      }
    }
  }
  const byId = new Map();
  for (const f of found) if (!byId.has(f.feedId)) byId.set(f.feedId, f);
  const unique = [...byId.values()];
  unique.sort((a, b) => (a.kind - b.kind) || (a.minInterval - b.minInterval));
  return unique;
}

async function verifyPriceHistory(rpc, book, blockTag, oracleSec, latestBlock) {
  const sec = section('pricehistory-twap');
  const ph = book.priceHistory;
  try {
    const reader = decAddr(words(await call(rpc, ph, 'reader()', [], blockTag))[0]);
    check(sec, 'history-reader-is-feed-reader', sameAddr(reader, book.poseidonFeedReader), 'PriceHistory.reader() = ' + reader);
    const pm = decAddr(words(await call(rpc, ph, 'poolManager()', [], blockTag))[0]);
    check(sec, 'history-poolmanager-matches', sameAddr(pm, book.poolManager), 'PriceHistory.poolManager() = ' + pm);
    let feedId = '0x' + words(await call(rpc, ph, 'coreFeedId(uint8,uint32)', [{ t: 'uint', v: 1 }, { t: 'uint', v: HYPE_ASSET }], blockTag))[0];
    sec.values.hypeCoreOracleFeedId = feedId;
    let feedWs = words(await call(rpc, ph, 'getFeed(bytes32)', [{ t: 'bytes32', v: feedId }], blockTag));
    if (Number(decUint(feedWs[0])) === 0 && latestBlock) {
      const discovered = await discoverCoreFeed(rpc, ph, latestBlock);
      sec.values.discoveredFeeds = discovered;
      if (discovered.length) {
        feedId = discovered[0].feedId;
        sec.values.hypeCoreOracleFeedId = feedId;
        feedWs = words(await call(rpc, ph, 'getFeed(bytes32)', [{ t: 'bytes32', v: feedId }], blockTag));
      }
    }
    const kind = Number(decUint(feedWs[0]));
    const cardinality = Number(decUint(feedWs[2]));
    const asset = Number(decUint(feedWs[4]));
    const value = decInt(feedWs[8]);
    sec.values.feedKind = kind;
    sec.values.feedCardinality = cardinality;
    sec.values.feedAsset = asset;
    sec.values.feedValue1e8 = value.toString();
    check(sec, 'hype-feed-exists', (kind === 1 || kind === 2) && asset === HYPE_ASSET && cardinality > 0,
      'getFeed(HYPE core feed): kind=' + kind + ' asset=' + asset + ' cardinality=' + cardinality);
    if (kind !== 1 && kind !== 2) return finish(sec);
    const latestWs = words(await call(rpc, ph, 'latestPrice(bytes32)', [{ t: 'bytes32', v: feedId }], blockTag));
    const latestPrice = decUint(latestWs[0]);
    const latestAt = Number(decUint(latestWs[1]));
    sec.values.latestPrice1e8 = latestPrice.toString();
    sec.values.latestAt = latestAt;
    check(sec, 'latestPrice-nonzero', latestPrice > 0n, 'latestPrice = ' + latestPrice.toString() + ' at ' + latestAt);
    const age = Number(decUint(words(await call(rpc, ph, 'age(bytes32)', [{ t: 'bytes32', v: feedId }], blockTag))[0]));
    sec.values.ageSeconds = age;
    check(sec, 'age-readable', Number.isFinite(age) && age >= 0, 'age() = ' + age + 's');
    const oldest = Number(decUint(words(await call(rpc, ph, 'oldestTimestamp(bytes32)', [{ t: 'bytes32', v: feedId }], blockTag))[0]));
    sec.values.oldestTimestamp = oldest;
    const nowApprox = latestAt + age;
    const maxWindow = nowApprox - oldest;
    const window = Math.min(3600, maxWindow);
    sec.values.twapWindowSeconds = window;
    if (window <= 0) {
      check(sec, 'twap-window-available', false, 'no readable window: oldest=' + oldest + ' latest=' + latestAt + ' age=' + age);
      return finish(sec);
    }
    const twap = decUint(words(await call(rpc, ph, 'twap(bytes32,uint32)', [{ t: 'bytes32', v: feedId }, { t: 'uint', v: window }], blockTag))[0]);
    sec.values.twap1e8 = twap.toString();
    check(sec, 'twap-nonzero', twap > 0n, 'twap(' + window + 's) = ' + twap.toString() + ' (1e8 USD)');
    if (oracleSec && oracleSec.values.hypeOraclePx1e8) {
      const oraclePx = BigInt(oracleSec.values.hypeOraclePx1e8);
      const diff = twap > oraclePx ? twap - oraclePx : oraclePx - twap;
      const diffBps = oraclePx > 0n ? Number((diff * 10000n) / oraclePx) : Infinity;
      sec.values.twapVsOracleBps = diffBps;
      // Exact comparison: integer-divided bps would floor 500.9 bps
      // to 500 and pass a deviation the tolerance actually excludes.
      const withinTolerance = oraclePx > 0n && diff * 10000n <= 500n * oraclePx;
      check(sec, 'twap-near-oracle', withinTolerance, 'TWAP vs live oracle differs by ' + diffBps + ' bps (tolerance 500)');
    }
  } catch (e) {
    check(sec, 'pricehistory-roundtrip', false, 'read failed: ' + e.message);
  }
  return finish(sec);
}

async function discoverAccounts(rpc, factory, latestBlock) {
  const createdTopic = topic('AccountCreated(address,address,uint256)');
  const chunk = 200000;
  const accounts = [];
  for (let from = FACTORY_DEPLOY_BLOCK; from <= latestBlock; from += chunk) {
    const to = Math.min(latestBlock, from + chunk - 1);
    const logs = await rpc('eth_getLogs', [{
      address: factory, topics: [createdTopic],
      fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16),
    }]);
    for (const log of logs || []) {
      if (log.topics && log.topics[2]) accounts.push(decAddr(log.topics[2].replace(/^0x/, '')));
    }
  }
  return accounts;
}

async function verifyMandate(rpc, book, blockTag, latestBlock) {
  const sec = section('mandate-account');
  const factory = book.mandateFactory;
  try {
    const feeBps = Number(decUint(words(await call(rpc, factory, 'feeBps()', [], blockTag))[0]));
    const treasury = decAddr(words(await call(rpc, factory, 'treasury()', [], blockTag))[0]);
    const pm = decAddr(words(await call(rpc, factory, 'pm()', [], blockTag))[0]);
    const oracle = decAddr(words(await call(rpc, factory, 'oracle()', [], blockTag))[0]);
    sec.values.feeBps = feeBps;
    sec.values.treasury = treasury;
    check(sec, 'factory-fee-within-cap', feeBps <= 10, 'feeBps() = ' + feeBps + ' (cap 10)');
    check(sec, 'factory-pm-matches', sameAddr(pm, book.poolManager), 'factory.pm() = ' + pm);
    check(sec, 'factory-oracle-is-feed', sameAddr(oracle, book.poseidonFeed), 'factory.oracle() = ' + oracle);
    const accounts = await discoverAccounts(rpc, factory, latestBlock);
    sec.values.accountsDiscovered = accounts.length;
    if (!accounts.length) {
      check(sec, 'mandate-account-exists', false, 'no AccountCreated logs found; account read cannot be proven');
      return finish(sec);
    }
    const account = accounts[accounts.length - 1];
    sec.values.account = account;
    const isAcc = decBool(words(await call(rpc, factory, 'isAccount(address)', [{ t: 'address', v: account }], blockTag))[0]);
    check(sec, 'factory-recognizes-account', isAcc === true, 'isAccount(' + account + ') = ' + isAcc);
    const owner = decAddr(words(await call(rpc, account, 'owner()', [], blockTag))[0]);
    const agent = decAddr(words(await call(rpc, account, 'agent()', [], blockTag))[0]);
    const paused = decBool(words(await call(rpc, account, 'paused()', [], blockTag))[0]);
    const halted = decBool(words(await call(rpc, account, 'halted()', [], blockTag))[0]);
    const limWs = words(await call(rpc, account, 'limits()', [], blockTag));
    const limits = {
      maxTradeUsd1e6: decUint(limWs[0]).toString(),
      maxDailyUsd1e6: decUint(limWs[1]).toString(),
      maxSlippageBps: Number(decUint(limWs[2])),
      maxDrawdownBps: Number(decUint(limWs[3])),
      cooldownSeconds: Number(decUint(limWs[4])),
      expiry: Number(decUint(limWs[5])),
    };
    const dailyUsed = decUint(words(await call(rpc, account, 'dailyUsedUsd()', [], blockTag))[0]);
    const highWater = decUint(words(await call(rpc, account, 'highWater()', [], blockTag))[0]);
    const tokenCount = Number(decUint(words(await call(rpc, account, 'tokenCount()', [], blockTag))[0]));
    sec.values.accountOwner = owner;
    sec.values.accountAgent = agent;
    sec.values.accountPaused = paused;
    sec.values.accountHalted = halted;
    sec.values.accountLimits = limits;
    sec.values.dailyUsedUsd1e6 = dailyUsed.toString();
    sec.values.highWaterUsd1e6 = highWater.toString();
    sec.values.tokenCount = tokenCount;
    check(sec, 'account-owner-readable', /^0x[0-9a-f]{40}$/.test(owner) && !/^0x0+$/.test(owner), 'owner() = ' + owner);
    check(sec, 'account-limits-decode', limWs.length >= 6, 'limits() decoded: ' + JSON.stringify(limits));
    check(sec, 'account-dailyUsed-readable', dailyUsed >= 0n, 'dailyUsedUsd() = ' + dailyUsed.toString());
    try {
      const value = decUint(words(await call(rpc, account, 'accountValue()', [], blockTag))[0]);
      sec.values.accountValueUsd1e6 = value.toString();
      check(sec, 'account-value-readable', value >= 0n, 'accountValue() = ' + value.toString() + ' (USD 1e6)');
    } catch (e) {
      check(sec, 'account-value-readable', false, 'accountValue() reverted (stale priced token is a documented revert): ' + e.message);
    }
    const mine = decAddressArray(await call(rpc, factory, 'accountsOf(address)', [{ t: 'address', v: owner }], blockTag));
    check(sec, 'accountsOf-contains-account', mine.some((a) => sameAddr(a, account)), 'accountsOf(owner) lists ' + mine.length + ' account(s)');
  } catch (e) {
    check(sec, 'mandate-roundtrip', false, 'read failed: ' + e.message);
  }
  return finish(sec);
}

async function verifyLane(rpc, book, blockTag, latestBlock, mandateSec) {
  const sec = section('agent-lane-quote');
  const lane = book.agentLaneHook;
  try {
    const registry = decAddr(words(await call(rpc, lane, 'registry()', [], blockTag))[0]);
    const oracle = decAddr(words(await call(rpc, lane, 'oracle()', [], blockTag))[0]);
    check(sec, 'lane-registry-is-factory', sameAddr(registry, book.mandateFactory), 'registry() = ' + registry);
    check(sec, 'lane-oracle-is-feed', sameAddr(oracle, book.poseidonFeed), 'oracle() = ' + oracle);
    const factoryIsMandate = decBool(words(await call(rpc, lane, 'isMandateAccount(address)', [{ t: 'address', v: book.mandateFactory }], blockTag))[0]);
    check(sec, 'factory-is-not-mandate-account', factoryIsMandate === false, 'isMandateAccount(factory) = ' + factoryIsMandate);
    if (mandateSec && mandateSec.values.account) {
      const accIsMandate = decBool(words(await call(rpc, lane, 'isMandateAccount(address)', [{ t: 'address', v: mandateSec.values.account }], blockTag))[0]);
      check(sec, 'account-is-mandate-account', accIsMandate === true, 'isMandateAccount(account) = ' + accIsMandate);
    }
    const configuredTopic = topic('Configured(bytes32,(uint32,bool,uint8,uint8,uint24,uint24,uint24,uint16,uint16,uint16))');
    let poolId = null;
    const chunk = 200000;
    for (let from = FACTORY_DEPLOY_BLOCK; from <= latestBlock && !poolId; from += chunk) {
      const to = Math.min(latestBlock, from + chunk - 1);
      const logs = await rpc('eth_getLogs', [{
        address: lane, topics: [configuredTopic],
        fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16),
      }]);
      if (logs && logs.length && logs[0].topics && logs[0].topics[1]) poolId = logs[0].topics[1];
    }
    if (!poolId) {
      check(sec, 'lane-pool-configured', false, 'no Configured logs found; per-pool fee quote cannot be proven');
      return finish(sec);
    }
    sec.values.poolId = poolId;
    const cfgWs = words(await call(rpc, lane, 'configs(bytes32)', [{ t: 'bytes32', v: poolId }], blockTag));
    const cfg = {
      asset: Number(decUint(cfgWs[0])),
      baseIs0: decBool(cfgWs[1]),
      dec0: Number(decUint(cfgWs[2])),
      dec1: Number(decUint(cfgWs[3])),
      baseFeePips: Number(decUint(cfgWs[4])),
      agentFeePips: Number(decUint(cfgWs[5])),
      maxFeePips: Number(decUint(cfgWs[6])),
      calmBps: Number(decUint(cfgWs[7])),
      captureBps: Number(decUint(cfgWs[8])),
      guardBps: Number(decUint(cfgWs[9])),
    };
    sec.values.config = cfg;
    check(sec, 'lane-config-decodes', cfgWs.length >= 10 && cfg.baseFeePips > 0, 'configs(poolId) = ' + JSON.stringify(cfg));
    check(sec, 'agent-fee-not-above-base', cfg.agentFeePips <= cfg.baseFeePips && cfg.agentFeePips > 0,
      'agentFee ' + cfg.agentFeePips + ' pips vs baseFee ' + cfg.baseFeePips + ' pips');
    check(sec, 'base-fee-within-max-fee', cfg.maxFeePips > 0 && cfg.baseFeePips <= cfg.maxFeePips,
      'baseFee ' + cfg.baseFeePips + ' pips vs maxFee ' + cfg.maxFeePips + ' pips');
    check(sec, 'lane-fees-within-100pct', cfg.baseFeePips <= 1_000_000 && cfg.agentFeePips <= 1_000_000,
      'lane fees must not exceed 1,000,000 pips (100% of notional): base ' + cfg.baseFeePips + ', agent ' + cfg.agentFeePips);
    sec.values.quoteExample = {
      amountUsd: 1000,
      mandateFeeUsd: (1000 * cfg.agentFeePips) / 1e6,
      publicFeeUsd: (1000 * cfg.baseFeePips) / 1e6,
      note: 'fee math from onchain config pips (1e6 pips = 100%); gap surcharge not quoted',
    };
    check(sec, 'lane-quote-math', sec.values.quoteExample.mandateFeeUsd < sec.values.quoteExample.publicFeeUsd,
      '$1000 mandate fee $' + sec.values.quoteExample.mandateFeeUsd + ' vs public $' + sec.values.quoteExample.publicFeeUsd);
  } catch (e) {
    check(sec, 'lane-roundtrip', false, 'read failed: ' + e.message);
  }
  return finish(sec);
}

async function runVerification(rpc, book) {
  const chainId = Number.parseInt(await rpc('eth_chainId', []), 16);
  const latestBlock = Number.parseInt(await rpc('eth_blockNumber', []), 16);
  const blockTag = '0x' + latestBlock.toString(16);
  const result = {
    label: 'LOCAL/SIM read round-trip proof — read-only RPC only',
    checkedAt: new Date().toISOString(),
    chainId,
    chainIdMatches99901: chainId === 99901,
    pinnedBlock: latestBlock,
    sections: {},
    execution: 'none — eth_chainId, eth_blockNumber, eth_call, eth_getLogs only; no signing, no transactions',
  };
  if (!result.chainIdMatches99901) {
    result.sections.oracle = section('oracle-price');
    check(result.sections.oracle, 'chain-id', false, 'chainId ' + chainId + ' != 99901');
    finish(result.sections.oracle);
    result.proven = [];
    result.notProven = ['oracle-price', 'pricehistory-twap', 'mandate-account', 'agent-lane-quote', 'any execution path'];
    return result;
  }
  result.sections.oracle = await verifyOracle(rpc, book, blockTag);
  result.sections.priceHistory = await verifyPriceHistory(rpc, book, blockTag, result.sections.oracle, latestBlock);
  result.sections.mandate = await verifyMandate(rpc, book, blockTag, latestBlock);
  result.sections.lane = await verifyLane(rpc, book, blockTag, latestBlock, result.sections.mandate);
  result.proven = Object.values(result.sections).filter((s) => s.status === 'proven').map((s) => s.name);
  result.notProven = Object.values(result.sections).filter((s) => s.status !== 'proven').map((s) => s.name);
  result.notProven.push('any execution path');
  return result;
}

async function main() {
  const verified = require('../../../troy-elysium-fork-2026-12-01/verified-addresses.json');
  const rpc = makeRpc(verified.chain.rpc);
  const result = await runVerification(rpc, verified.addresses);
  result.rpc = verified.chain.rpc;
  const out = path.join(__dirname, '..', '..', 'evidence', 'read-roundtrip.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  // The evidence file is written either way, but the exit code must
  // not read as success while any link is still unknown.
  const anyUnproven = Object.values(result.sections).some((s) => s.status !== 'proven');
  if (!result.chainIdMatches99901 || anyUnproven) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}

module.exports = {
  keccak256, selector, topic, encodeCall, words, decUint, decInt, decAddr, decBool,
  decAddressArray, makeRpc, runVerification, verifyOracle, verifyPriceHistory,
  verifyMandate, verifyLane, HYPE_ASSET,
};
