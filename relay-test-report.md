# Relay test report — Sentra (Hedera testnet)

- Started: 2026-12-02 12:35 WIB (first run) — round trip completed 2026-12-02 ~13:35 WIB
- Result: **PASS — full round trip via JSON-RPC relay**
- Operator: `0.0.11624851` (EVM alias `0x1bD6Fa74cB705643AB1D053CF3737e34c14BafBC`)
- Relay: https://testnet.hashio.io/api
- Pool at start: 1 SAUCE = 0.017534 HBAR (75,345.6 HBAR / 4,297,032.2 SAUCE)
- Trade size: 10 HBAR, slippage 1%

## Balances (mirror node)

- BEFORE (start): 1010.0000 HBAR / 0.0000 SAUCE (associated: false)
- AFTER BUY: 997.5329 HBAR / 568.5234 SAUCE (associated: true)
- AFTER SELL (final): 1003.1707 HBAR / 0.0000 SAUCE (associated: true)
- Net test cost: **-6.83 HBAR** (failed-attempt fees + gas on all txs; the
  round trip itself was ~breakeven: 10 HBAR in, ~9.93 HBAR gross out,
  minus ~1.45 HBAR SELL gas = ~8.49 HBAR net received on the SELL leg)

## Transactions (in order)

- Associate SAUCE via HTS precompile `associateToken()` — **FAIL**,
  `0x867f5b0a87290e44192fe6932d459889224b5f9352665153181f7fcde894c69e`,
  status 0, gas 500,000/500,000 —
  [HashScan](https://hashscan.io/testnet/transaction/0x867f5b0a87290e44192fe6932d459889224b5f9352665153181f7fcde894c69e)
- Associate SAUCE via `associate()` on the SAUCE token contract — **SUCCESS**,
  `0x9da3db9b40cc6edd51e5836c929f6515ba41474d85ea63895a08b596f54c6e59`,
  gas 726,488/1,000,000 —
  [HashScan](https://hashscan.io/testnet/transaction/0x9da3db9b40cc6edd51e5836c929f6515ba41474d85ea63895a08b596f54c6e59)
- BUY 10 HBAR -> SAUCE, `to` = long-zero address — **FAIL**,
  `0xc3bdcfbe0b6eb8d7d53bb728fb42be0c045fb90313a130f75531748799cac0dc`,
  status 0, gas 115,850 —
  [HashScan](https://hashscan.io/testnet/transaction/0xc3bdcfbe0b6eb8d7d53bb728fb42be0c045fb90313a130f75531748799cac0dc)
- BUY 10 HBAR -> SAUCE, `to` = wallet (alias) address — **SUCCESS**,
  `0x21070f4d89ca9b075366667082409f7493e78b1ea6b4a0a1fd0ec1085c6537ea`,
  gas 143,879/500,000, received 568.5234 SAUCE —
  [HashScan](https://hashscan.io/testnet/transaction/0x21070f4d89ca9b075366667082409f7493e78b1ea6b4a0a1fd0ec1085c6537ea)
- Approve SAUCE for router, gas 500,000 — **FAIL** (out of gas),
  `0xea88697b365c86723c7479bbf974005044683d5d86dab10531d14b71bf4deb64`,
  gas 500,000/500,000 —
  [HashScan](https://hashscan.io/testnet/transaction/0xea88697b365c86723c7479bbf974005044683d5d86dab10531d14b71bf4deb64)
- Approve SAUCE for router, gas 1,000,000 — **SUCCESS**,
  `0xc4030e20c32e4382c8ac28bc5fcee3cf6e4ac235565ab7ba8070d9658d7e547b`,
  gas 726,816/1,000,000 —
  [HashScan](https://hashscan.io/testnet/transaction/0xc4030e20c32e4382c8ac28bc5fcee3cf6e4ac235565ab7ba8070d9658d7e547b)
- SELL all SAUCE -> HBAR, gas 500,000 — **FAIL** (out of gas),
  `0x0382db57149f6733fbe9318f501597fe4ba32057f037e82d585c80efa450ed78`,
  gas 494,221/500,000 —
  [HashScan](https://hashscan.io/testnet/transaction/0x0382db57149f6733fbe9318f501597fe4ba32057f037e82d585c80efa450ed78)
- SELL all SAUCE (568.5234) -> HBAR, gas 1,000,000 — **SUCCESS**,
  `0x9c138b56018ae6d61727d390b70ed37ecca97365e267d83ad0eaaa3fbba0a519`,
  gas 870,718/1,000,000 —
  [HashScan](https://hashscan.io/testnet/transaction/0x9c138b56018ae6d61727d390b70ed37ecca97365e267d83ad0eaaa3fbba0a519)

## What was diagnosed (evidence, not guesses)

1. **Precompile `associateToken()` is dead for EOAs.** On-chain revert
   (status 0) even though relay `eth_call` simulation returned 22
   SUCCESS — simulation does not predict on-chain execution for this
   call. Working path: `associate()` on the SAUCE token contract.
2. **Swap recipient must be the alias address, not long-zero.**
   `eth_call` simulation, same call, same `amountOutMin`:
   `to` = long-zero reverts `"Safe token transfer failed!"` (even with
   `amountOutMin = 0`); `to` = alias succeeds, returning
   `[1,000,000,000 tinybar in, ~568.5M SAUCE out]`. Same for SELL:
   long-zero reverts `require(false)`, alias succeeds.
3. **HTS-backed calls need ~1M gas, not 500k.** Mirror-node receipts:
   associate 726,488 gas; approve 726,816 gas; SELL swap 870,718 gas.
   BUY swap is cheap (143,879 gas) and stays at 500k. Approve and SELL
   now use gasLimit 1,000,000 in `src/execute.js`.
4. **Relay `eth_call`/`estimateGas` is slow** (15–90s per call, sometimes
   timeout) — never use it as a pre-check in the hot path; receipt
   status + mirror-node balances are the verification.

## Other verifications (all after the final code)

- `npm test`: 10/10 pass
- `npm run smoke`: OK (pool 75,345.7 HBAR / 4,297,032.2 SAUCE; quote 10 HBAR -> 568.523 SAUCE)
- `npm run dry-run`: HOLD (no-signal), baseline set
- `npm run demo`: one live cycle, HOLD (no-signal), `HCS audit disabled
  (gRPC down)` logged, exit 0, no SDK error

## Notes

- Execution path: ethers v6 -> JSON-RPC relay (no Hedera SDK / gRPC).
  The gRPC path failed 4x on 2026-12-02 (DEADLINE_EXCEEDED / BUSY) and
  was abandoned for execution; see README.md.
- HCS audit was disabled for all runs (HCS_ENABLED=false, default).
- `msg.value` is native HBAR in wei (1 HBAR = 1e18 wei); quote and
  `amountOutMin` amounts stay in token smallest units (SAUCE 6 dp,
  WHBAR/tinybar 8 dp).
