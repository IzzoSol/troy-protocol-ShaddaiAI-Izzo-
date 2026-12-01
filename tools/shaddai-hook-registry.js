'use strict';
// Shaddai hook registry validator for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only validation: no keys, no signing,
// no execution. Hook ecosystems keep a public registry so builders
// can discover deployed hooks per chain — but a listing is never a
// safety approval. This validator checks registry entries for
// Elysium (chain 99901) before anyone trusts them: address shape,
// hook flag sanity, lane tags, and duplicate detection. Malformed
// or incomplete entries fail closed with named reasons; the
// validator grades structure only and never blesses a hook as safe.

const ELYSIUM_CHAIN_ID = 99901;
const KNOWN_LANES = ['mandate-lane', 'fee', 'twap', 'oracle', 'risk'];
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function validateHookEntry(entry) {
  const e = entry || {};
  const findings = [];
  findings.push(finding('chain-elysium', e.chainId === ELYSIUM_CHAIN_ID,
    e.chainId === ELYSIUM_CHAIN_ID ? 'Chain 99901 (Elysium).'
      : 'Entry is not for Elysium chain 99901; fail closed.'));
  const addressOk = typeof e.address === 'string' && ADDRESS_RE.test(e.address);
  findings.push(finding('address-shape', addressOk,
    addressOk ? 'Hook address well-formed.' : 'Hook address missing or malformed; fail closed.'));
  const nameOk = typeof e.name === 'string' && e.name.trim().length > 0;
  findings.push(finding('name-present', nameOk,
    nameOk ? 'Hook named "' + e.name.trim() + '".' : 'Hook name missing; fail closed.'));
  const flagsOk = Number.isInteger(e.flags) && e.flags >= 0 && e.flags <= 0x3fff;
  findings.push(finding('flags-sane', flagsOk,
    flagsOk ? 'Hook permission flags within the 14-bit bitmap.'
      : 'Hook flags missing or outside the permission bitmap; fail closed.'));
  const lanesOk = Array.isArray(e.lanes) && e.lanes.length > 0
    && e.lanes.every((l) => KNOWN_LANES.includes(l));
  findings.push(finding('lanes-known', lanesOk,
    lanesOk ? 'Lane tags recognized.' : 'Lane tags missing or unrecognized; fail closed.'));
  const blockers = findings.filter((f) => !f.pass);
  return {
    ok: blockers.length === 0,
    status: blockers.length === 0 ? 'entry-valid' : 'unknown',
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

function validateHookRegistry(entries) {
  const list = Array.isArray(entries) ? entries : null;
  const findings = [];
  findings.push(finding('registry-is-list', list !== null && list.length > 0,
    list === null ? 'Registry is not a list; fail closed.'
      : list.length === 0 ? 'Registry is empty; nothing to validate.'
        : 'Registry holds ' + list.length + ' entries.'));
  const results = list === null ? [] : list.map(validateHookEntry);
  const seen = new Set();
  let duplicates = 0;
  if (list !== null) {
    for (const e of list) {
      const key = e && typeof e.address === 'string' ? e.address.toLowerCase() : null;
      if (key !== null) {
        if (seen.has(key)) duplicates += 1;
        seen.add(key);
      }
    }
  }
  findings.push(finding('no-duplicate-hooks', list !== null && duplicates === 0,
    duplicates === 0 ? 'No duplicate hook addresses.' : duplicates + ' duplicate hook address(es); fail closed.'));
  const invalid = results.filter((r) => !r.ok).length;
  findings.push(finding('all-entries-valid', list !== null && list.length > 0 && invalid === 0,
    invalid === 0 && list !== null && list.length > 0 ? 'Every entry is structurally valid.'
      : invalid + ' entr(ies) invalid; fail closed.'));
  const blockers = findings.filter((f) => !f.pass);
  return {
    ok: blockers.length === 0,
    status: blockers.length === 0 ? 'registry-valid' : 'unknown',
    label: 'SIM',
    execution: 'none — structural validation only; a valid listing is not a safety approval',
    entryCount: list === null ? 0 : list.length,
    invalidCount: invalid,
    results,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { validateHookEntry, validateHookRegistry, ELYSIUM_CHAIN_ID, KNOWN_LANES };
