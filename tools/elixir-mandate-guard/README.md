# Elixir — Mandate Guard (catalog #1)

**Label: PAPER_ONLY / PROPOSAL.** No keys, signing, custody, deployment, or live execution. `APPROVE_PAPER` means a paper intent fits a paper mandate — it authorizes nothing on-chain.

## Proven source pattern (research catalog candidate 1, checked 2026-12-01)

Safe Smart Account modules/guards + ERC-4337 session-key validation: a human owner keeps majority control, an agent acts only inside a written mandate (allowlisted targets, per-trade and daily caps, expiry, price-deviation bound), checkable before signing. Sources: Safe docs (docs.safefoundation.org/smart-account/overview; docs.safe.global multi-agent setup — 2-of-4 propose/check pattern), ERC-4337 (docs.erc4337.io), OpenZeppelin account abstraction (docs.openzeppelin.com/contracts/5.x/account-abstraction).

## License verdict

Safe smart contracts are LGPL-3.0: **integrate unmodified / link under LGPL terms only — never fork-and-relicense Safe core.** ERC-4337 is a public standard; OpenZeppelin account-abstraction components are MIT. This lane's code (`mandate_guard.py`) is **original Shaddai code** implementing the documented mandate-checking pattern; no Safe/ERC-4337 implementation code is copied. Design note for a future build: deploy Safe unmodified, write the Troy mandate guard as an original module, pin/verify EntryPoint trust, audit before production (budget blocker, named in catalog).

## Troy fit

Highest per catalog: mandate accounts link by address only, Shaddai holds no keys, user keeps override (revocation + kill switch), agent operates only inside caps. Prerequisite for creator-reward routing and mandate-capped auto-trading (catalog Ranks 4/7 depend on it). TWAP deviation check here consumes Candidate 3's verdict: non-`live` TWAP fails closed.

## What the validator grades

**Config** (`grade_config`): required fields; owner address format/non-zero; integer minor-unit caps with `0 < per_tx <= daily`; validity window (`expires_at > valid_from`, ≤365 days, warning >90 days); non-empty allowlist with valid non-zero addresses, no wildcard targets/selectors, no `0x00000000` selector, no duplicates; non-wildcard scopes; boolean revocation/kill-switch flags; deviation bound 0–10000 bps; any secret-shaped field (`private_key`, `seed`, `mnemonic`, …) rejects outright.

**Paper intent** (`grade_intent`): config must grade clean first; revocation and kill switch reject all; mandate/session IDs must match; timestamp inside `[valid_from, expires_at)`; scope allowed; target allowlisted and selector allowlisted for that target; `0 < value <= per_tx_cap`; `spent_today_before + value <= daily_cap`; if a deviation bound is configured, `twap_status` must be exactly `live` and deviation within bound — unknown/stale/missing fails closed. Floats, negatives, missing fields all reject. There is no approve-on-unknown path.

## Run

```
python3 -m unittest test_mandate_guard -v
python3 mandate_guard.py examples/config.json examples/intent.json
```

Exit code 0 only on `APPROVE_PAPER`; 1 on reject; 2 on usage error.

## Files

- `mandate_guard.py` — original validator + CLI (stdlib only)
- `test_mandate_guard.py` — test suite (count in run receipt below)
- `examples/config.json`, `examples/intent.json` — paper example (placeholder addresses, no real accounts)

## Not claimed

No on-chain guard contract, no session-key cryptography, no bundler/paymaster, no verified ABIs or EntryPoint. Live execution stays gated on verification plus Israel approval.

## Run receipt

- 2026-12-01: `python3 -m unittest test_mandate_guard` — **34 tests, OK** (15 config + 19 intent). Example CLI run: config `APPROVE_PAPER`, intent `APPROVE_PAPER`, exit 0.
