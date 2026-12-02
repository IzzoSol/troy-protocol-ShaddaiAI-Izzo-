'use strict';
// Shaddai hook security checker for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only validation: no keys, no signing,
// no execution, no network. Hook permissions live in a 14-bit bitmap:
// ten lifecycle callbacks plus four return-delta bits, and a deployed
// hook's address must encode that same bitmap in its low 14 bits or
// the pool manager will call callbacks the hook never declared (or
// skip ones it did). This checker cross-checks three sources that
// must agree exactly — the declared callbacks, any stated flag
// bitmap, and the address low bits — and enforces that every
// return-delta bit is paired with its callback bit. Any mismatch,
// unknown name, or missing input fails closed as UNKNOWN. A pass is
// structural consistency only, never a safety approval of the hook.

// Permission bits, highest to lowest. Callback bits occupy 13..4;
// return-delta bits occupy 3..0 and are meaningless without the
// callback that returns the delta.
const PERMISSION_BITS = {
  beforeInitialize: 1 << 13,
  afterInitialize: 1 << 12,
  beforeAddLiquidity: 1 << 11,
  afterAddLiquidity: 1 << 10,
  beforeRemoveLiquidity: 1 << 9,
  afterRemoveLiquidity: 1 << 8,
  beforeSwap: 1 << 7,
  afterSwap: 1 << 6,
  beforeDonate: 1 << 5,
  afterDonate: 1 << 4,
  beforeSwapReturnDelta: 1 << 3,
  afterSwapReturnDelta: 1 << 2,
  afterAddLiquidityReturnDelta: 1 << 1,
  afterRemoveLiquidityReturnDelta: 1 << 0,
};

const CALLBACKS = [
  'beforeInitialize', 'afterInitialize',
  'beforeAddLiquidity', 'afterAddLiquidity',
  'beforeRemoveLiquidity', 'afterRemoveLiquidity',
  'beforeSwap', 'afterSwap',
  'beforeDonate', 'afterDonate',
];

// Each return-delta permission requires its callback permission.
const DELTA_PAIRS = {
  beforeSwapReturnDelta: 'beforeSwap',
  afterSwapReturnDelta: 'afterSwap',
  afterAddLiquidityReturnDelta: 'afterAddLiquidity',
  afterRemoveLiquidityReturnDelta: 'afterRemoveLiquidity',
};

// Accept the plural spelling as an alias for the same permission.
const ALIASES = {
  beforeSwapReturnsDelta: 'beforeSwapReturnDelta',
  afterSwapReturnsDelta: 'afterSwapReturnDelta',
  afterAddLiquidityReturnsDelta: 'afterAddLiquidityReturnDelta',
  afterRemoveLiquidityReturnsDelta: 'afterRemoveLiquidityReturnDelta',
};

const FLAG_MASK = 0x3fff; // low 14 bits
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function canonicalName(name) {
  if (typeof name !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(PERMISSION_BITS, name)) return name;
  if (Object.prototype.hasOwnProperty.call(ALIASES, name)) return ALIASES[name];
  return null;
}

// Normalize declared callbacks given as an array of names or as a
// permissions object ({ beforeSwap: true, ... }). Returns
// { names, unknown } or null when no declaration was supplied.
function normalizeDeclared(declared) {
  if (Array.isArray(declared)) {
    const names = [];
    const unknown = [];
    for (const raw of declared) {
      const name = canonicalName(raw);
      if (name === null) unknown.push(String(raw));
      else if (!names.includes(name)) names.push(name);
    }
    return { names, unknown };
  }
  if (declared && typeof declared === 'object') {
    const names = [];
    const unknown = [];
    for (const key of Object.keys(declared)) {
      if (declared[key] !== true) continue;
      const name = canonicalName(key);
      if (name === null) unknown.push(key);
      else if (!names.includes(name)) names.push(name);
    }
    return { names, unknown };
  }
  return null;
}

function encodeFlags(names) {
  let flags = 0;
  for (const name of names || []) {
    const canonical = canonicalName(name);
    if (canonical === null) return null;
    flags |= PERMISSION_BITS[canonical];
  }
  return flags;
}

function decodeFlags(flags) {
  if (!Number.isInteger(flags) || flags < 0 || flags > FLAG_MASK) return null;
  return Object.keys(PERMISSION_BITS).filter((name) => (flags & PERMISSION_BITS[name]) !== 0);
}

function addressLowBits(address) {
  if (typeof address !== 'string' || !ADDRESS_RE.test(address)) return null;
  return Number(BigInt(address) & BigInt(FLAG_MASK));
}

function checkHook(args) {
  const a = args || {};
  const findings = [];

  const addressOk = typeof a.address === 'string' && ADDRESS_RE.test(a.address);
  findings.push(finding('address-shape', addressOk,
    addressOk ? 'Hook address well-formed.' : 'Hook address missing or malformed; fail closed.'));

  const declared = normalizeDeclared(a.declaredCallbacks !== undefined ? a.declaredCallbacks : a.declared);
  findings.push(finding('declared-present', declared !== null,
    declared !== null ? 'Declared callbacks supplied.' : 'No declared callbacks supplied; fail closed.'));
  findings.push(finding('declared-known', declared !== null && declared.unknown.length === 0,
    declared === null ? 'Declared callbacks unknown; fail closed.'
      : declared.unknown.length === 0 ? 'Every declared name is a known permission.'
        : 'Unknown permission name(s): ' + declared.unknown.join(', ') + '; fail closed.'));

  const declaredCallbacks = declared === null ? [] : declared.names.filter((n) => CALLBACKS.includes(n));
  findings.push(finding('callback-declared', declaredCallbacks.length > 0,
    declaredCallbacks.length > 0
      ? 'Declared callback(s): ' + declaredCallbacks.join(', ') + '.'
      : 'No lifecycle callback declared; a hook that handles nothing fails closed.'));

  const encodedFlags = declared === null || declared.unknown.length > 0 ? null : encodeFlags(declared.names);

  const statedFlagsKnown = a.flags === undefined || (Number.isInteger(a.flags) && a.flags >= 0 && a.flags <= FLAG_MASK);
  findings.push(finding('flags-within-bitmap', statedFlagsKnown,
    a.flags === undefined ? 'No stated bitmap; the declared callbacks are the source of truth.'
      : statedFlagsKnown ? 'Stated flags within the 14-bit bitmap.'
        : 'Stated flags outside the 14-bit bitmap; fail closed.'));
  findings.push(finding('flags-match-declared',
    a.flags === undefined || (encodedFlags !== null && a.flags === encodedFlags),
    a.flags === undefined ? 'No stated bitmap to cross-check.'
      : encodedFlags === null ? 'Declared callbacks cannot be encoded; fail closed.'
        : a.flags === encodedFlags ? 'Stated bitmap matches the declared callbacks.'
          : 'Stated bitmap ' + a.flags + ' does not match declared encoding ' + encodedFlags + '; fail closed.'));

  // Return-delta bits must pair with their callback bits, in the
  // declaration itself — an unpaired delta bit claims a return value
  // from a callback the hook does not implement.
  for (const delta of Object.keys(DELTA_PAIRS)) {
    const required = DELTA_PAIRS[delta];
    const declaredDelta = declared !== null && declared.names.includes(delta);
    findings.push(finding('delta-paired-' + delta,
      !declaredDelta || declared.names.includes(required),
      !declaredDelta ? delta + ' not declared; no pairing required.'
        : declared.names.includes(required)
          ? delta + ' paired with ' + required + '.'
          : delta + ' declared without ' + required + '; fail closed.'));
  }

  const addressFlags = addressOk ? addressLowBits(a.address) : null;
  findings.push(finding('address-encodes-flags',
    addressFlags !== null && encodedFlags !== null && addressFlags === encodedFlags,
    addressFlags === null ? 'Address low bits unreadable; fail closed.'
      : encodedFlags === null ? 'Declared callbacks cannot be encoded; fail closed.'
        : addressFlags === encodedFlags
          ? 'Address low 14 bits encode the declared bitmap (' + encodedFlags + ').'
          : 'Address low 14 bits (' + addressFlags + ') do not encode the declared bitmap ('
            + encodedFlags + '); fail closed.'));

  // The address is what the pool manager actually reads, so its bits
  // must also satisfy the pairing rule on their own.
  const addressNames = addressFlags === null ? null : decodeFlags(addressFlags);
  const addressPaired = addressNames !== null
    && Object.keys(DELTA_PAIRS).every((delta) =>
      !addressNames.includes(delta) || addressNames.includes(DELTA_PAIRS[delta]));
  findings.push(finding('address-delta-paired', addressPaired,
    addressNames === null ? 'Address bits unreadable; fail closed.'
      : addressPaired ? 'Address-encoded delta bits are all paired.'
        : 'Address encodes an unpaired return-delta bit; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ok = blockers.length === 0;
  return {
    ok,
    status: ok ? 'hook-flags-consistent' : 'unknown',
    label: 'SIM',
    execution: 'none — structural flag check only; consistency is not a safety approval',
    encodedFlags,
    statedFlags: a.flags === undefined ? null : a.flags,
    addressFlags,
    declared: declared === null ? null : declared.names,
    addressPermissions: addressNames,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = {
  checkHook, encodeFlags, decodeFlags, addressLowBits, normalizeDeclared,
  PERMISSION_BITS, CALLBACKS, DELTA_PAIRS, FLAG_MASK,
};
