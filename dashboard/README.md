# Troy on Elysium — dashboard (Built by Shaddai)

Open-source, GitHub Pages-compatible dashboard for the Troy protocol on Elysium. Static files, no build step, no paid dependencies, no private keys.

## Run locally

```sh
cd dashboard
python3 -m http.server 8080   # then open http://localhost:8080
```

Or open `index.html` directly in a browser.

## Docker

```sh
docker build -t troy-elysium-dashboard .
docker run -p 8080:80 troy-elysium-dashboard
```

## Configuration

Endpoints live in `config.js` and can be overridden by URL query:

```
index.html?network=testnet&rpc=https://your-rpc&explorer=https://your-explorer
```

Mainnet (chain 99901) and testnet (chain 99801) are labelled on every panel. If a read fails, the panel shows **UNKNOWN** — never a fake live value.

## What it shows

- Protocol status (live `eth_chainId` / `eth_blockNumber`)
- Oracle freshness evidence (snapshot-labelled, block 14794725, 2026-12-01)
- Deployed-contract table with live `eth_getCode` checks and explorer links when configured
- Pool / Hermes / Poseidon summary (mandate lane 1500 vs public 3000 pips, proven config read)
- Unsigned intent preparation with mandate Laws enforced in `laws.js`, mirroring the mandate paper desk (consistency audit 2026-12-01): leverage above 3× refused (never clamped), price impact above 5% blocked, kill switch halts preparation with owner-confirmed release, every refusal logged under the paper desk's named codes, and cost shown before charge with explicit acknowledgement required. Unknown inputs fail closed. Slippage is labelled unknown (snapshot dashboard, no live oracle price) and excluded from the lane-fee estimate — never invented. You sign in your own wallet; Shaddai holds no keys
- Adapter slots (sh-ui, Hyperframes motion, ZEROX/0x public API, Asimov MCP) — each labelled LIVE/SIM/PROPOSAL; the page works without them

## Tests

```sh
node dashboard.test.js
```

## Security & readiness

Upstream Troy contracts are unaudited per their README and licensed BSL-1.1 (non-production use; change date 2028-11-27). This dashboard is **not production-ready** and is not financial advice. Verify addresses independently before trusting any read.

Upstream: https://github.com/troy-protocol/troy-protocol — attribution and license preserved. Dashboard code: original Shaddai contribution.
