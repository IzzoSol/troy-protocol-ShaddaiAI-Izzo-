'use strict';
// Dashboard static checks: config integrity + fail-closed surfaces present.
const fs = require('fs'); const path = require('path');
let pass = 0, fail = 0;
function t(name, ok) { if (ok) { pass++; } else { fail++; console.log('FAIL', name); } }
const dir = __dirname;
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
const cfgSrc = fs.readFileSync(path.join(dir, 'config.js'), 'utf8');
const sandbox = { window: {} };
new Function('window', cfgSrc)(sandbox.window);
const cfg = sandbox.window.SHADDAI_ELYSIUM_CONFIG;
t('config exists', !!cfg);
t('mainnet chain 99901', cfg.networks.mainnet.chainId === 99901);
t('testnet labelled', cfg.networks.testnet.chainId === 99801);
t('9 contracts', cfg.contracts.length === 9);
t('all addresses valid', cfg.contracts.every(c => /^0x[0-9a-fA-F]{40}$/.test(c.address)));
t('pool config proven', cfg.poolConfig.baseFeePips === 3000 && cfg.poolConfig.agentFeePips === 1500);
t('no private key material', !/private_?key|mnemonic|seed phrase/i.test(html + app + cfgSrc.replace(/No keys[^\n]*/g, '')));
t('fail-closed UNKNOWN in UI', html.includes('UNKNOWN') && app.includes('UNKNOWN'));
t('Built by Shaddai', html.includes('Built by Shaddai'));
t('upstream attribution', html.includes('troy-protocol/troy-protocol'));
t('BSL disclaimer', html.includes('BSL-1.1') && html.includes('not production-ready'));
t('unsigned intent only', app.includes('unsigned-intent') && app.includes('holds no keys'));
t('laws shown', app.includes('maxLeverage') && html.includes('kill switch'));
t('adapters labelled', cfg.adapters.every(a => ['LIVE', 'SIM', 'PROPOSAL'].includes(a.status)));
t('rpc from config', app.includes('net.rpc'));
console.log('dashboard tests:', pass, 'passed,', fail, 'failed');
process.exit(fail ? 1 : 0);
