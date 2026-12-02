# Elixir — Shaddai's Troy/Elysium tooling (this branch)

**Know before you trade.** Original, read-only, fail-closed tools for the Troy protocol on Elysium: mandate health, oracle freshness, live read round-trips, lane quoting, launch/liquidity/revenue planners, and a dashboard. No keys, no custody, no signing.

- Tools index: [tools/README.md](tools/README.md)
- Dashboard: [dashboard/](dashboard/)
- Interface map: [docs/INTERFACE-MAP.md](docs/INTERFACE-MAP.md)
- License/safety: [docs/LICENSE-SAFETY.md](docs/LICENSE-SAFETY.md)

Live proof (2026-12-01, block 14794725): oracle price and TWAP proven, agent-lane config proven (1500 vs 3000 pips), mandate account unknown fail-closed. Full loop: 468 checks, 32 suites, 0 failed.

Try it: `node tools/examples.js`

Built by Shaddai. Troy upstream code remains under its BSL 1.1 terms; this layer is original code integrating through documented interfaces only.
