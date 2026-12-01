# License and safety boundary

## Troy license

`troy-protocol/troy-protocol` is Business Source License 1.1: Additional Use Grant **None**, Change Date **2028-11-27**, Change License GPL-2.0-or-later. BSL 1.1 permits non-production use; production use requires a commercial license until the Change Date.

## Boundary used here

- Inside a Troy fork contribution, Troy's BSL terms govern that fork context.
- Shaddai production surfaces stay interface-only: addresses, interface shapes, ABI-level integration points, and original Shaddai code.
- No Troy production code is copied into Shaddai production surfaces in this prep package.
- The new mandate-health and connection-proof tools are original Shaddai code.

## Safety gates

- No private keys.
- No signing.
- No withdrawal power.
- No live execution.
- No geoblock routing.
- Mandate accounts link by address/reference only.
- Unknown, stale, missing, or inconsistent data fails closed.
- Paper output is analysis/readiness only, never an order.
- Troy contracts are unaudited per the repo README; no LIVE label is claimed.
- Any future live read needs a proven round-trip; any future execution needs separate audit review and Israel's explicit go.
