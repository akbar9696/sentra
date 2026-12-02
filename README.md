# Sentra — an AI DeFi agent on Hedera testnet

> Built for **ETHGlobal Agentic Markets** — Hedera prize **"Smartest DeFi Agent"** ($7,000).
> Sentra is an AI agent that **decides and executes** DeFi actions on Hedera
> **testnet**: it watches the live SauceSwap HBAR/SAUCE price, decides
> (rule engine + optional LLM advisor), swaps on-chain with hard guardrails,
> and logs every decision (locally to `decisions.jsonl`, verifiable on
> HashScan via the tx hashes; the HCS topic audit is currently off — see below).

**Testnet only. No mainnet, no real funds, ever.**

## How it works

```
OBSERVE  ->  DECIDE  ->  EXECUTE  ->  AUDIT
 price        rules       swap        HCS topic
 (live)       + LLM       (guarded)   (HashScan)
```

1. **Observe** — live SAUCE price from the SauceSwap testnet pool
   (reserves via the test REST API) + an on-chain `getAmountsOut` quote from
   the V1 router through the testnet JSON-RPC relay.
2. **Decide** — mean-reversion rules (BUY on a ≥2% dip vs baseline, SELL on
   a ≥3% rise above average buy price). An optional LLM advisor (Groq free
   tier / NVIDIA NIM / local Ollama) proposes a decision; the rules can only
   be *confirmed* by the LLM, never overridden, and only above a confidence
   threshold. With no LLM key the rules decide alone.
3. **Execute** — `swapExactETHForTokens` / `swapExactTokensForETH` on the
   SauceSwap V1 router (testnet `0.0.19264`) via **ethers v6 + the testnet
   JSON-RPC relay** (see "Why the relay, not the SDK" below).
   Guardrails: max 10 HBAR/trade, max 50 HBAR/day, max 5 trades/day,
   1% max slippage, 10-minute cooldown, optional human approval for large
   trades. The account is auto-associated with the SAUCE token first
   (via `associate()` on the SAUCE token contract itself).
4. **Audit** — every decision (signal, prices, LLM advice, tx id) is
   published to a Hedera Consensus Service topic. Verify it on HashScan.
   **Currently OFF by default** (`HCS_ENABLED=false`): HCS writes go
   through the Hedera SDK/gRPC path, which is dead from this VM — see
   below. Decisions are still logged locally to `decisions.jsonl`.
   Set `HCS_ENABLED=true` to re-enable once gRPC egress works.

## Quickstart (testnet, free)

```bash
# 1. Create a FREE Hedera testnet account at https://portal.hedera.com
#    (sign up, create account, claim test HBAR from the faucet)
# 2. Configure
cp .env.example .env   # fill in OPERATOR_ID + OPERATOR_KEY
npm install

# 3. Read-only smoke test — no keys needed, no transactions sent
npm run smoke

# 4. Dry run — observe + decide, no execution, no HCS writes
npm run dry-run

# 5. One live cycle (executes only if a signal fires + guardrails pass)
npm run demo

# 6. Loop forever (one cycle every CYCLE_SEC)
npm start
```

## Guardrails (all in `.env`)

| Setting | Default | Meaning |
|---|---|---|
| `TRADE_SIZE_HBAR` | 10 | HBAR swapped per BUY |
| `MAX_DAILY_SPEND_HBAR` | 50 | Max HBAR spent per UTC day |
| `MAX_TRADES_PER_DAY` | 5 | Max executed trades per day |
| `SLIPPAGE_BPS` | 100 | Max slippage (1%) |
| `COOLDOWN_SEC` | 600 | Min seconds between trades |
| `DIP_PCT` / `RISE_PCT` | 2 / 3 | BUY dip / SELL rise thresholds |
| `REQUIRE_APPROVAL_ABOVE_HBAR` | 0 | 0 = never; set N to require a human approval file (`approve.json`) for trades above N HBAR |

## Verifying on HashScan (testnet)

- Agent account: `https://hashscan.io/testnet/account/<OPERATOR_ID>`
- Every swap tx: link printed by the agent + stored in `decisions.jsonl`
- Audit topic: `https://hashscan.io/testnet/topic/<HCS_TOPIC_ID>`
  (topic ID is printed on first run and saved to `state.json`)

## Demo video checklist (≤ 5 min)

1. `npm run smoke` — live price + quote from testnet.
2. `npm run dry-run` — show a HOLD/BUY decision with reasoning.
3. `npm run demo` — a real swap executing on testnet.
4. Open the swap tx + the HCS topic on HashScan in the browser.
5. Show `decisions.jsonl` + guardrails in `.env.example`.

## Why the relay, not the SDK

The Hedera SDK / gRPC path is dead from this VM: `npm run demo` failed
4x on 2026-12-02 (nodes 0.0.9 `DEADLINE_EXCEEDED`, 0.0.4 `BUSY`, 0.0.6
`DEADLINE_EXCEEDED`, 0.0.5 `BUSY`) even with a 5-minute request timeout.
TCP egress is fine and Hedera status showed no incident — the nodes
simply refuse this VM's gRPC traffic. The JSON-RPC relay
(`https://testnet.hashio.io/api`) + mirror node work fine, so **all
execution now goes through ethers v6 + relay**. Two relay-path lessons,
both verified live on testnet on 2026-12-02 (see `relay-test-report.md`):

- **Associate via the token contract, not the 0x167 precompile.**
  `associateToken()` on the HTS precompile reverts on-chain for an EOA
  (it can now only associate `address(this)`); `associate()` called
  directly on the SAUCE token contract succeeds.
- **Swap recipient must be the wallet (alias) EVM address, not the
  long-zero address.** With `to` = long-zero, `swapExactETHForTokens`
  reverts with `"Safe token transfer failed!"` (on-chain and in
  simulation, even with `amountOutMin = 0`); with `to` = the alias
  address (the mirror node's `evm_address`) the same call succeeds.
  `msg.value` is native HBAR in wei (1 HBAR = 1e18 wei); quote and
  `amountOutMin` amounts stay in token smallest units (SAUCE 6 dp,
  WHBAR/tinybar 8 dp).
- **HTS-backed calls need ~1M gas.** Mirror receipts: associate
  726,488 gas, approve 726,816 gas, SELL swap 870,718 gas — all three
  ran out of gas at 500k first. BUY swap is cheap (143,879 gas).
  Approve and SELL now use gasLimit 1,000,000.

## Tech stack

- Node.js 20+ (plain ESM, no build step)
- `ethers` v6 — execution (swaps, approve, associate) and V1 router
  quotes via the testnet JSON-RPC relay
- `@hashgraph/sdk` 2.x — HCS audit trail only, gated behind
  `HCS_ENABLED` (default off); no SDK calls on the execution hot path
- Optional LLM advisor: Groq free tier / NVIDIA NIM / Ollama (all $0)
- No database — `state.json` + `decisions.jsonl` (both gitignored)

## Why a swap (and not lending)

A swap is the most reliable DeFi action to execute from a VM on testnet:
the HBAR/SAUCE V1 pool has live reserves (~75k HBAR / ~4.3M SAUCE at
research time), the V1 router is a plain Uniswap-V2-style contract, and
HBAR→SAUCE needs no token allowance. Lending (Bonzo) is kept as a stretch
goal. See `../PLAN.md` for the full reasoning and risks.
