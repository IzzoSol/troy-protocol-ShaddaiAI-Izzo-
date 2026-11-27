# Security

## Reporting a vulnerability

Please report privately, not in a public issue:

- Email: troy_protocol@proton.me

Include the contract, the steps or a Foundry test that reproduces the issue, and the impact.
We aim to reply within 48 hours. Please give us reasonable time to fix before disclosing.

## Scope

All contracts in `src/`, and the deployed addresses listed in the README.
Out of scope: the website, third-party contracts (Uniswap v4, Kinetiq predeploys, pad hooks),
and issues that need a compromised owner key.

## Known limits (by design, documented)

- **Unaudited.** Internal adversarial reviews only.
- **Owner powers.** Hermes and Poseidon have an owner (pad-hook approvals, fee split within caps, feed pusher). Poseidon live-pool changes are delayed one day and capped; data already recorded can never be changed.
- **Poseidon v1 pusher.** Until Elysium can read HyperCore directly, prices are pushed by a keeper. Pushes are clamped and stale data falls back to the base fee.
- **Hermes LP drip.** A position added just before a drip is paid can collect a share of it. A fix needs a new Hermes deployment.
- **PriceHistory pool feeds** can be moved for one reading within a single transaction. Use HyperCore feeds, long windows or the basis guard for anything that prices collateral.
