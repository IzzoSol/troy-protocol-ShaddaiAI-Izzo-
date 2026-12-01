// Elysium dashboard configuration — edit endpoints here or override via
// URL query (?rpc=...&explorer=...&network=testnet). No keys, ever.
window.SHADDAI_ELYSIUM_CONFIG = {
  network: 'mainnet', // 'mainnet' | 'testnet' — labelled on every panel
  networks: {
    mainnet: { chainId: 99901, label: 'Elysium Mainnet', rpc: 'https://rpc.elysium.kinetiq.xyz', explorer: '' },
    testnet: { chainId: 99801, label: 'Elysium Testnet', rpc: '', explorer: '' }
  },
  // Troy deployed addresses (source: troy-protocol/troy-protocol README, read 2026-12-01)
  contracts: [
    { name: 'HermesHook', address: '0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0', role: 'Hermes LP-arbitrage hook', bytecodeChecked: true },
    { name: 'PoseidonFeed', address: '0x289eCEa47D1342EF099c1E46a3501b74B488dB22', role: 'Oracle price feed', bytecodeChecked: false },
    { name: 'PoseidonFeedReader', address: '0xe89b77b4271cf0d5605dbb7189d5914db1fb7a74', role: 'Oracle reader (second source)', bytecodeChecked: false },
    { name: 'PoseidonHook', address: '0x37B62C41D5eC37F34050dcf66c75630b104120c4', role: 'Poseidon hook', bytecodeChecked: false },
    { name: 'PriceHistory', address: '0x48de455540928f19e152cc15136da9b1f666bd63', role: 'Onchain TWAP history', bytecodeChecked: true },
    { name: 'MandateFactory', address: '0x6f043507729D617c78235dE20Bd4812b44be5E46', role: 'Mandate account factory', bytecodeChecked: true },
    { name: 'AgentLaneHook', address: '0x98e560081FE827BB718160a0fe5530E87331E0C4', role: 'Agent-lane fee hook', bytecodeChecked: true },
    { name: 'WallsLocker', address: '0x4cb78afe6285916cdc3a36e872fe10e2547e25fb', role: 'Walls locker', bytecodeChecked: false },
    { name: 'Uniswap v4 PoolManager', address: '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1', role: 'Pool manager', bytecodeChecked: false }
  ],
  // Proven pool config read 2026-12-01 (block 14794725): mandate lane 1500 vs public 3000 pips.
  poolConfig: { baseFeePips: 3000, agentFeePips: 1500, provenAtBlock: 14794725, provenAt: '2026-12-01' },
  // Snapshot evidence from the read-roundtrip verifier (labelled SNAPSHOT in UI).
  snapshot: { block: 14794725, date: '2026-12-01', oracle: 'PROVEN', twap: 'PROVEN (3600s within 5 bps)', lane: 'PROVEN config read', mandateAccount: 'UNKNOWN — none exist onchain' },
  adapters: [
    { name: 'sh-ui library', kind: 'UI components', status: 'SIM', note: 'Local component patterns; page works without it.' },
    { name: 'Hyperframes motion', kind: 'Cinematic transitions', status: 'SIM', note: 'CSS motion only; no runtime dependency.' },
    { name: 'ZEROX / 0x public API', kind: 'Market data', status: 'PROPOSAL', note: 'Public-API adapter slot; not wired to live quotes.' },
    { name: 'Asimov MCP / skills', kind: 'Agent tools', status: 'PROPOSAL', note: 'Documented MCP adapter interface; prepare-only.' }
  ]
};
