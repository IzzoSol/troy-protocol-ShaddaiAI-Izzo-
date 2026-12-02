'use strict';
// Shaddai contract-code presence checker for Troy/Elysium reads.
//
// Original Shaddai code. Read-only: this module grades eth_getCode
// results a caller already fetched — it performs no network calls,
// holds no keys, and signs nothing. Presence is graded, never
// assumed: the chain must match, every address must be well-formed,
// every code payload must be non-empty valid hex, and an expected
// byte size that no longer matches means the deployment changed
// and the check fails closed instead of blessing the new code.
//
// Labels are earned, not claimed. A result is LIVE only when the
// caller declares a live-RPC source AND supplies a block anchor and
// a fresh timestamp; a LIVE claim without that provenance fails
// closed. Dated evidence is SNAPSHOT. Anything else is SIM.

const EXPECTED_CHAIN_ID = 99901; // Elysium
const DEFAULT_MAX_AGE_MS = 120000;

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

function isValidAddress(address) {
  return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address)
    && !/^0x0+$/.test(address);
}

// Byte length of an eth_getCode hex payload; null when malformed.
function byteLengthFromHex(hex) {
  if (typeof hex !== 'string') return null;
  if (hex === '0x') return 0;
  if (!/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  const digits = hex.length - 2;
  if (digits % 2 !== 0) return null;
  return digits / 2;
}

function contractBytes(contract) {
  if (contract.codeHex !== undefined) return byteLengthFromHex(contract.codeHex);
  // A byte count is a non-negative integer; 12.5 bytes is malformed
  // evidence, not a present contract.
  if (Number.isInteger(contract.codeBytes) && contract.codeBytes >= 0) return contract.codeBytes;
  return null;
}

// contracts: [{ name, address, codeHex | codeBytes, expectedBytes? }]
// source: 'live-rpc' | 'snapshot' | 'sim' (default 'sim')
function assessCodePresence(args) {
  const a = args || {};
  const expectedChainId = isFiniteNumber(a.expectedChainId) ? a.expectedChainId : EXPECTED_CHAIN_ID;
  const source = a.source === 'live-rpc' || a.source === 'snapshot' ? a.source : 'sim';
  const nowParsed = parseTime(a.now);
  const now = nowParsed != null ? nowParsed : Date.now();
  const checkedAt = parseTime(a.checkedAt);
  const ageLimitKnown = a.maxAgeMs === undefined || (isFiniteNumber(a.maxAgeMs) && a.maxAgeMs > 0);
  const maxAgeMs = isFiniteNumber(a.maxAgeMs) && a.maxAgeMs > 0 ? a.maxAgeMs : DEFAULT_MAX_AGE_MS;
  const contracts = Array.isArray(a.contracts) ? a.contracts : null;
  const findings = [];

  findings.push(finding('now-known', a.now === undefined || nowParsed != null,
    a.now === undefined || nowParsed != null ? 'Evaluation time known.' : 'Evaluation time unparseable; fail closed.'));
  findings.push(finding('age-limit-known', ageLimitKnown,
    ageLimitKnown ? 'Freshness age limit known.' : 'Age limit present but invalid; fail closed instead of defaulting.'));
  findings.push(finding('checked-at-not-future', checkedAt == null || checkedAt <= now,
    checkedAt == null || checkedAt <= now ? 'Evidence timestamp is not in the future.' : 'Evidence is dated in the future; provenance is dishonest, fail closed.'));

  findings.push(finding('chain-matches', Number(a.chainId) === expectedChainId,
    Number(a.chainId) === expectedChainId
      ? 'Chain ' + expectedChainId + ' confirmed.'
      : 'Chain ' + a.chainId + ' does not match expected ' + expectedChainId + '; fail closed.'));

  findings.push(finding('block-anchored', Number.isInteger(a.block) && a.block >= 0,
    Number.isInteger(a.block) ? 'Reads anchored at block ' + a.block + '.' : 'Block anchor missing; reads are unanchored, fail closed.'));

  const contractsKnown = !!contracts && contracts.length >= 1
    && contracts.every((c) => c && typeof c.name === 'string' && c.name.length > 0);
  findings.push(finding('contracts-known', contractsKnown,
    contractsKnown ? contracts.length + ' contract(s) to grade.' : 'At least one named contract is required; fail closed.'));

  const addressesValid = contractsKnown && contracts.every((c) => isValidAddress(c.address));
  findings.push(finding('addresses-valid', addressesValid,
    addressesValid ? 'Every address is well-formed.' : 'At least one address is malformed; fail closed.'));

  const graded = contractsKnown ? contracts.map((c) => {
    const bytes = contractBytes(c);
    // An expected size, when supplied, must itself be a valid byte
    // count; NaN or a fraction is malformed evidence, not "no check".
    const expectedBytes = c.expectedBytes === undefined ? null : c.expectedBytes;
    return { name: c.name, address: c.address, bytes, expectedBytes };
  }) : [];
  const codePresent = contractsKnown && graded.every((g) => g.bytes != null && g.bytes > 0);
  findings.push(finding('code-present', codePresent,
    codePresent ? 'Code present at every address.'
      : 'At least one address has no code, malformed code, or an unknown payload; fail closed.'));

  const sizesMatch = contractsKnown && graded.every((g) => g.expectedBytes == null
    || (Number.isInteger(g.expectedBytes) && g.expectedBytes >= 0 && g.bytes === g.expectedBytes));
  findings.push(finding('expected-sizes-match', sizesMatch,
    sizesMatch ? 'Every expected byte size still matches.'
      : 'A deployed size changed versus expectation; the deployment is not the one that was verified, fail closed.'));

  // Label provenance: LIVE must be earned with block + fresh time.
  const fresh = checkedAt != null && checkedAt <= now && now - checkedAt <= maxAgeMs;
  let label = 'SIM';
  if (source === 'snapshot') label = 'SNAPSHOT';
  if (source === 'live-rpc') label = fresh && Number.isInteger(a.block) ? 'LIVE' : 'SIM';
  findings.push(finding('label-provenance-honest', source !== 'live-rpc' || label === 'LIVE',
    source === 'live-rpc'
      ? (label === 'LIVE' ? 'Live-RPC provenance carries a block anchor and a fresh timestamp.'
        : 'Live-RPC claimed without a block anchor or fresh timestamp; a LIVE label cannot be earned, fail closed.')
      : 'Label ' + label + ' matches the declared source.'));

  const blockers = findings.filter((f) => !f.pass);
  const ok = blockers.length === 0;
  return {
    ok,
    status: ok ? 'code-presence-proven' : 'unknown',
    label: ok ? label : (source === 'snapshot' ? 'SNAPSHOT' : 'SIM'),
    execution: 'none — read-only presence grading; no keys, no signing, no execution',
    chainId: isFiniteNumber(Number(a.chainId)) ? Number(a.chainId) : null,
    block: Number.isInteger(a.block) ? a.block : null,
    contracts: graded.map((g) => ({
      name: g.name,
      address: g.address,
      bytes: g.bytes,
      present: g.bytes != null && g.bytes > 0,
      sizeMatchesExpectation: g.expectedBytes == null ? null : g.bytes === g.expectedBytes,
    })),
    findings,
    blockers: blockers.map((f) => f.name),
    checkedAt: checkedAt == null ? null : new Date(checkedAt).toISOString(),
  };
}

module.exports = { assessCodePresence, byteLengthFromHex, isValidAddress, EXPECTED_CHAIN_ID };
