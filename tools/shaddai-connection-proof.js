'use strict';
// Read-only Elysium connection proof for Troy address-book entries.
// This script performs only eth_chainId and eth_getCode. It does not call
// contract methods, sign, send transactions, or prove oracle/mandate reads.
const fs = require('fs');
const path = require('path');
const verified = require('../../../troy-elysium-fork-2026-12-01/verified-addresses.json');
const { validateAddressBook } = require('./shaddai-mandate-health');

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(method + ' HTTP ' + res.status);
  const body = await res.json();
  if (body.error) throw new Error(method + ' RPC error: ' + JSON.stringify(body.error));
  return body.result;
}

function byteLength(hex) {
  if (!hex || hex === '0x') return 0;
  if (!/^0x([0-9a-fA-F]{2})+$/.test(hex)) return 0;
  return (hex.length - 2) / 2;
}

// A proof passes only when the chain matches, the address book is
// consistent, and every checked contract still has code of the
// expected size — present-but-resized code is a changed deployment.
function proofPassed(proof) {
  if (!proof || proof.chainIdMatches99901 !== true) return false;
  if (!proof.addressBook || proof.addressBook.ok !== true) return false;
  const entries = Object.values(proof.bytecode || {});
  if (entries.length === 0) return false;
  return entries.every((x) => x.present === true && x.matchesExpectedBytes === true);
}

async function main() {
  const rpcUrl = verified.chain.rpc;
  const addressBook = validateAddressBook(verified);
  const chainIdHex = await rpc(rpcUrl, 'eth_chainId', []);
  const chainId = Number.parseInt(chainIdHex, 16);
  const bytecode = {};
  for (const name of Object.keys(verified.bytecodeCheckedViaEthGetCode)) {
    const code = await rpc(rpcUrl, 'eth_getCode', [verified.addresses[name], 'latest']);
    bytecode[name] = {
      address: verified.addresses[name],
      bytes: byteLength(code),
      expectedBytesFrom2026_12_01: verified.bytecodeCheckedViaEthGetCode[name],
      present: byteLength(code) > 0,
      matchesExpectedBytes: byteLength(code) === verified.bytecodeCheckedViaEthGetCode[name],
    };
  }
  const proof = {
    label: 'LOCAL/SIM connection proof — read-only RPC only',
    checkedAt: new Date().toISOString(),
    rpc: rpcUrl,
    chainIdHex,
    chainId,
    chainIdMatches99901: chainId === 99901,
    addressBook,
    bytecode,
    proven: [
      'RPC responds for Elysium chain ID',
      'bytecode presence for the previously bytecode-checked Troy address subset',
      'static address-book consistency against the local verified record',
    ],
    notProven: [
      'oracle price read round-trip',
      'TWAP/PriceHistory method read round-trip',
      'mandate account read round-trip',
      'agent-lane quote read round-trip',
      'any execution path',
    ],
    execution: 'none — eth_chainId and eth_getCode only; no eth_call, no signing, no transactions',
  };
  const out = path.join(__dirname, '..', '..', 'evidence', 'connection-proof.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify(proof, null, 2));
  if (!proofPassed(proof)) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}

module.exports = { byteLength, proofPassed };
