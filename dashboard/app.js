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
    tr.innerHTML = '<td>' + c.name + '</td><td class="addr">' + addr + '</td><td>' + c.role + '</td><td class="code" data-code="' + c.address + '">UNKNOWN</td>';
    tbody.appendChild(tr);
  });

  var ad = document.getElementById('adapters');
  (cfg.adapters || []).forEach(function (a) {
    var p = document.createElement('p');
    p.innerHTML = '<span class="tag">' + a.status + '</span> <b>' + a.name + '</b> — ' + a.kind + '<br><span class="small">' + a.note + '</span>';
    ad.appendChild(p);
  });

  var Laws = window.SHADDAI_ELYSIUM_LAWS;
  var refusalLog = Laws.createRefusalLog();
  var killSwitch = Laws.createKillSwitch();
  var chainRead = 'unknown';

  function renderRefusals() {
    var el = document.getElementById('refusalLog');
    if (!el) return;
    el.textContent = refusalLog.entries.length
      ? refusalLog.entries.map(function (e) { return '#' + e.seq + ' ' + e.at + ' ' + e.code + ' — ' + e.reason; }).join('\n')
      : 'No refusals logged.';
  }
  function renderKillSwitch() {
    var el = document.getElementById('ksState');
    if (el) el.textContent = killSwitch.engaged ? 'ENGAGED (' + killSwitch.reason + ')' : 'clear';
  }

  function setLive(text, cls) {
    ['liveTag', 'protoTag'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) { el.textContent = text; el.className = cls; }
    });
  }
  function refresh() {
    rpcCall('eth_chainId').then(function (hex) {
      var id = parseInt(hex, 16);
      if (id === net.chainId) {
        chainRead = 'ok';
        document.getElementById('chainId').textContent = id + ' ✓';
        setLive('LIVE read: ok', 'tag ok');
      } else {
        chainRead = 'mismatch';
        document.getElementById('chainId').textContent = id + ' (MISMATCH — fail closed)';
        setLive('LIVE read: MISMATCH — fail closed', 'tag bad');
      }
    }).catch(function () {
      chainRead = 'unknown';
      document.getElementById('chainId').textContent = 'UNKNOWN';
      setLive('LIVE read: UNKNOWN', 'tag bad');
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

  function quote() {
    var amt = parseFloat(document.getElementById('amt').value);
    var pc = cfg.poolConfig || {};
    var laneEl = document.getElementById('laneCost'), pubEl = document.getElementById('pubCost'), savEl = document.getElementById('saving');
    if (!(amt > 0) || !(pc.baseFeePips > 0) || !(pc.agentFeePips >= 0)) {
      // Fail closed in the display too: an unprovable cost reads UNKNOWN,
      // never a stale or invented number.
      laneEl.textContent = 'UNKNOWN'; pubEl.textContent = 'UNKNOWN'; savEl.textContent = 'UNKNOWN';
      return;
    }
    var lane = Laws.laneFeeUsd(amt, pc.agentFeePips), pub = Laws.laneFeeUsd(amt, pc.baseFeePips);
    laneEl.textContent = '$' + lane.toFixed(4);
    pubEl.textContent = '$' + pub.toFixed(4);
    savEl.textContent = '$' + (pub - lane).toFixed(4);
  }
  document.getElementById('amt').addEventListener('input', quote); quote();

  document.getElementById('prep').addEventListener('click', function () {
    var result = Laws.evaluatePrepare({
      amountUsd: parseFloat(document.getElementById('amt').value),
      leverage: parseFloat(document.getElementById('lev').value),
      priceImpactPct: parseFloat(document.getElementById('impact').value),
      costAcknowledged: document.getElementById('costAck').checked === true,
    }, {
      killSwitchEngaged: killSwitch.engaged,
      killSwitchReason: killSwitch.reason,
      laneFeePips: (cfg.poolConfig || {}).agentFeePips,
      network: netName,
      chainId: net.chainId,
      chainRead: chainRead,
      log: refusalLog,
    });
    renderRefusals();
    document.getElementById('intentOut').textContent = JSON.stringify(
      result.ok ? result.intent : { status: result.status, code: result.code, reason: result.reason, refusal: result.refusal }, null, 2);
  });

  document.getElementById('ksEngage').addEventListener('click', function () {
    Laws.engageKillSwitch(killSwitch, 'engaged from dashboard');
    renderKillSwitch();
  });
  document.getElementById('ksRelease').addEventListener('click', function () {
    var r = Laws.releaseKillSwitch(killSwitch, document.getElementById('ksOwnerConfirm').checked === true, null, refusalLog);
    if (r.ok) document.getElementById('ksOwnerConfirm').checked = false;
    renderKillSwitch();
    renderRefusals();
  });
  renderKillSwitch();
  renderRefusals();
})();
