import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, TESTNET, requireOperator } from "../src/config.js";
import { getPoolPrice, getSwapQuote, getBalances } from "../src/price.js";
import {
  makeClient,
  ensureSauceAssociated,
  approveSauceForRouter,
  swapHbarForSauce,
  swapSauceForHbar,
} from "../src/execute.js";

// ---------------------------------------------------------------------------
// Relay-path test swap — REAL testnet transactions, 10 HBAR exposure.
//   associate SAUCE (if needed) -> BUY 10 HBAR -> SAUCE -> verify balance
//   -> SELL all SAUCE -> HBAR -> verify balance back.
// Writes relay-test-report.md in the repo root with every tx hash,
// HashScan link and balance before/after. No retries: a failure exits
// non-zero with the exact error so the approach can be changed.
//   node scripts/test-swap.js
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const REPORT_FILE = path.join(ROOT, "relay-test-report.md");
const TRADE_HBAR = 10;
const SLIPPAGE_BPS = config.slippageBps; // 100 = 1%

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForBalance(predicate, label, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const b = await getBalances(config.operatorId);
    if (predicate(b)) return b;
    await sleep(5_000);
  }
  throw new Error(`timed out waiting for mirror balance: ${label}`);
}

function fmt(b) {
  return `${b.hbar.toFixed(4)} HBAR / ${b.sauce.toFixed(4)} SAUCE (associated: ${b.associated})`;
}

async function main() {
  requireOperator();
  const startedAt = new Date().toISOString();
  const lines = [];
  const log = (s) => {
    console.log(s);
    lines.push(s);
  };
  const client = makeClient();
  const report = {
    startedAt,
    operatorId: config.operatorId,
    evmAddress: client.address,
    steps: [],
  };
  try {
    log(`== Sentra relay test swap (testnet, ${TRADE_HBAR} HBAR) ==`);
    log(`operator ${config.operatorId} evm ${client.address}`);
    log(`relay: ${TESTNET.jsonRpcRelay}`);

    const before = await getBalances(config.operatorId);
    log(`balances BEFORE: ${fmt(before)}`);
    report.before = before;

    const pool = await getPoolPrice();
    log(
      `pool price: 1 SAUCE = ${pool.priceHbarPerSauce} HBAR ` +
        `(${pool.reserveHbar.toLocaleString()} HBAR / ${pool.reserveSauce.toLocaleString()} SAUCE)`,
    );
    report.poolPriceHbarPerSauce = pool.priceHbarPerSauce;

    // --- 1. Associate ------------------------------------------------------
    let associate = null;
    if (!before.associated) {
      log("associating SAUCE...");
      associate = await ensureSauceAssociated(client);
      log(`associated: ${associate.status} ${associate.txId ?? "(already)"} ${associate.hashscanUrl ?? ""}`);
      await waitForBalance((b) => b.associated, "SAUCE associated");
      log("mirror confirms SAUCE associated");
    } else {
      log("SAUCE already associated — skipping associate step");
    }
    report.associate = associate;

    // --- 2. BUY 10 HBAR -> SAUCE -------------------------------------------
    const quote = await getSwapQuote(TRADE_HBAR);
    const minSauce = (BigInt(quote.sauceOutSmallest) * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n;
    log(`quote: ${TRADE_HBAR} HBAR -> ~${quote.sauceOut.toFixed(2)} SAUCE (min ${Number(minSauce) / 1e6} after ${SLIPPAGE_BPS / 100}% slippage)`);
    const buy = await swapHbarForSauce(client, TRADE_HBAR, minSauce);
    log(`BUY executed: ${buy.status} ${buy.txId} ${buy.hashscanUrl}`);
    report.buy = buy;
    const afterBuy = await waitForBalance(
      (b) => b.sauce > before.sauce,
      "SAUCE balance to rise after BUY",
    );
    log(`balances AFTER BUY: ${fmt(afterBuy)} (SAUCE +${(afterBuy.sauce - before.sauce).toFixed(4)})`);
    report.afterBuy = afterBuy;
    if (!(afterBuy.sauce > before.sauce)) throw new Error("BUY tx succeeded but SAUCE balance did not rise");

    // --- 3. SELL all SAUCE -> HBAR ----------------------------------------
    const sauceSmallest = BigInt(Math.floor(afterBuy.sauce * 10 ** TESTNET.sauceDecimals));
    // minOut: current pool price, less slippage, in tinybar (8 dp).
    const pool2 = await getPoolPrice();
    const minHbarTinybar = BigInt(
      Math.floor(afterBuy.sauce * pool2.priceHbarPerSauce * 1e8 * (1 - SLIPPAGE_BPS / 10_000)),
    );
    log(`SELLing ${afterBuy.sauce.toFixed(4)} SAUCE (${sauceSmallest} smallest), minOut ${minHbarTinybar} tinybar`);
    const approve = await approveSauceForRouter(client, sauceSmallest);
    log(`approved router: ${approve.status} ${approve.txId} ${approve.hashscanUrl}`);
    report.approve = approve;
    const sell = await swapSauceForHbar(client, sauceSmallest, minHbarTinybar);
    log(`SELL executed: ${sell.status} ${sell.txId} ${sell.hashscanUrl}`);
    report.sell = sell;
    const afterSell = await waitForBalance(
      (b) => b.sauce < afterBuy.sauce * 0.01,
      "SAUCE balance to fall after SELL",
    );
    log(`balances AFTER SELL: ${fmt(afterSell)} (HBAR recovered to ${afterSell.hbar.toFixed(4)})`);
    report.afterSell = afterSell;
    if (!(afterSell.sauce < afterBuy.sauce * 0.01)) {
      throw new Error("SELL tx succeeded but SAUCE balance did not fall");
    }

    report.finishedAt = new Date().toISOString();
    report.result = "PASS";
    log("RELAY TEST SWAP PASS — BUY + SELL both landed via JSON-RPC relay");
  } catch (e) {
    report.finishedAt = new Date().toISOString();
    report.result = "FAIL";
    report.error = `${e.message}\n${e.stack ?? ""}`;
    log(`RELAY TEST SWAP FAILED: ${e.message}`);
    throw e;
  } finally {
    client.close();
    fs.writeFileSync(REPORT_FILE, renderReport(report));
    console.log(`report written: ${REPORT_FILE}`);
  }
}

function txLine(label, r) {
  if (!r) return `- ${label}: skipped`;
  return `- ${label}: ${r.status} — \`${r.txId ?? "n/a"}\`${r.hashscanUrl ? ` — [HashScan](${r.hashscanUrl})` : ""}`;
}

function renderReport(r) {
  const bal = (b) =>
    b ? `${b.hbar} HBAR / ${b.sauce} SAUCE (associated: ${b.associated})` : "n/a";
  return `# Relay test report — Sentra (Hedera testnet)

- Started: ${r.startedAt}
- Finished: ${r.finishedAt}
- Result: **${r.result}**
- Operator: \`${r.operatorId}\` (EVM ${r.evmAddress})
- Relay: ${TESTNET.jsonRpcRelay}
- Pool price at start: 1 SAUCE = ${r.poolPriceHbarPerSauce ?? "n/a"} HBAR
- Trade size: ${TRADE_HBAR} HBAR, slippage ${SLIPPAGE_BPS / 100}%

## Balances (mirror node)

- BEFORE: ${bal(r.before)}
- AFTER BUY: ${bal(r.afterBuy)}
- AFTER SELL: ${bal(r.afterSell)}

## Transactions

${txLine("Associate SAUCE (HTS precompile)", r.associate)}
${txLine("BUY 10 HBAR -> SAUCE", r.buy)}
${txLine("Approve SAUCE for router (ERC20)", r.approve)}
${txLine("SELL all SAUCE -> HBAR", r.sell)}

${r.error ? `## Error\n\n\`\`\`\n${r.error}\n\`\`\`\n` : ""}## Notes

- Execution path: ethers v6 -> JSON-RPC relay (no Hedera SDK / gRPC).
  The gRPC path failed 4x on 2026-12-02 (DEADLINE_EXCEEDED / BUSY) and
  was abandoned for execution; see README.md.
- SAUCE association uses associate() on the SAUCE token contract itself.
  The 0x167 HTS precompile's associateToken() was tried first and reverted
  on-chain (tx 0x867f5b0a87290e44192fe6932d459889224b5f9352665153181f7fcde894c69e,
  status 0) — it can no longer associate an EOA's address.
- HCS audit was disabled for this test (HCS_ENABLED=false, default).
`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
