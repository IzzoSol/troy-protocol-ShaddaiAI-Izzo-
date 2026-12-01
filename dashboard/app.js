// Troy/Elysium dashboard logic. Fail-closed: any failed read renders
// UNKNOWN. No keys, no signing, no custody — intent prep is unsigned.
(function () {
  var cfg = window.SHADDAI_ELYSIUM_CONFIG || {};
  var q = new URLSearchParams(location.search);
  var netName = q.get('network') || cfg.network || 'mainnet';
  var net = (cfg.networks || {})[netName] || {};
  var rpc = q.get('rpc') || net.rpc || '';
  var explorer = q.get('explorer') || net.explorer || '';
  document.getElementById('netTag').textContent = (net.label || netName) + ' · chain ' + (net.chainId || '?');

  function rpcCall(method, params) {
    if (!rpc) return Promise.reject(new Error('no rpc configured'));
    return fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: method, params: params || [] }) })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j.error) throw new Error(j.error.message || 'rpc error'); return j.result; });
  }

  var tbody = document.getElementById('contracts');
  (cfg.contracts || []).forEach(function (c) {
    var tr = document.createElement('tr');
    var addr = explorer ? '<a href="' + explorer + '/address/' + c.address + '">' + c.address + '</a>' : c.address;
    tr.innerHTML = '<td>' + c.name + '</td><td>' + addr + '</td><td>' + c.role + '</td><td data-code="' + c.address + '">UNKNOWN</td>';
    tbody.appendChild(tr);
  });

  var ad = document.getElementById('adapters');
  (cfg.adapters || []).forEach(function (a) {
    var p = document.createElement('p');
    p.innerHTML = '<span class="tag">' + a.status + '</span> <b>' + a.name + '</b> — ' + a.kind + '<br><span class="small">' + a.note + '</span>';
    ad.appendChild(p);
  });

  function refresh() {
    rpcCall('eth_chainId').then(function (hex) {
      var id = parseInt(hex, 16);
      document.getElementById('chainId').textContent = id + (id === net.chainId ? ' ✓' : ' (MISMATCH — fail closed)');
      document.getElementById('liveTag').textContent = 'LIVE read: ok';
      document.getElementById('liveTag').className = 'tag ok';
    }).catch(function () {
      document.getElementById('chainId').textContent = 'UNKNOWN';
      document.getElementById('liveTag').textContent = 'LIVE read: UNKNOWN';
      document.getElementById('liveTag').className = 'tag bad';
    });
    rpcCall('eth_blockNumber').then(function (hex) {
      document.getElementById('blockNum').textContent = parseInt(hex, 16);
    }).catch(function () { document.getElementById('blockNum').textContent = 'UNKNOWN'; });
    (cfg.contracts || []).forEach(function (c) {
      rpcCall('eth_getCode', [c.address, 'latest']).then(function (code) {
        var el = document.querySelector('[data-code="' + c.address + '"]');
        if (el) el.textContent = code && code !== '0x' ? 'deployed ✓' : 'NO CODE';
      }).catch(function () {});
    });
  }
  document.getElementById('refresh').addEventListener('click', refresh);
  refresh();

  function fee(amt, pips) { return amt * pips * 1e-6; }
  function quote() {
    var amt = parseFloat(document.getElementById('amt').value);
    var pc = cfg.poolConfig || {};
    if (!(amt > 0) || !(pc.baseFeePips > 0)) return;
    var lane = fee(amt, pc.agentFeePips), pub = fee(amt, pc.baseFeePips);
    document.getElementById('laneCost').textContent = '$' + lane.toFixed(4);
    document.getElementById('pubCost').textContent = '$' + pub.toFixed(4);
    document.getElementById('saving').textContent = '$' + (pub - lane).toFixed(4);
  }
  document.getElementById('amt').addEventListener('input', quote); quote();

  document.getElementById('prep').addEventListener('click', function () {
    var amt = parseFloat(document.getElementById('amt').value);
    var intent = { type: 'unsigned-intent', network: netName, chainId: net.chainId, amountUsd: amt,
      laneFeePips: (cfg.poolConfig || {}).agentFeePips, status: 'paper-prepared-awaiting-user-approval',
      laws: { maxLeverage: 3, maxPriceImpactPct: 5, killSwitch: true, refusalLog: true, costBeforeCharge: true },
      signing: 'user wallet only — Shaddai holds no keys', preparedAt: new Date().toISOString() };
    document.getElementById('intentOut').textContent = JSON.stringify(intent, null, 2);
  });
})();
