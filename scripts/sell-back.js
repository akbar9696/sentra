import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { config, TESTNET, requireOperator } from "../src/config.js";
import { getPoolPrice, getBalances } from "../src/price.js";
import {
  makeClient,
  approveSauceForRouter,
  swapSauceForHbar,
} from "../src/execute.js";

// ---------------------------------------------------------------------------
// SELL-back leg of the relay test swap (standalone, resumable).
// The full test-swap script timed out on the relay during the SELL leg
// (approve send hung >7 min) AFTER the BUY had already landed, so this
// script finishes just the SELL: approve router -> swap all SAUCE -> HBAR
// -> verify via mirror node. Writes sell-back-result.json in repo root.
//   node scripts/sell-back.js
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_FILE = path.join(ROOT, "sell-back-result.json");
const SLIPPAGE_BPS = config.slippageBps; // 100 = 1%

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForBalance(predicate, label, timeoutMs = 240_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const b = await getBalances(config.operatorId);
    if (predicate(b)) return b;
    await sleep(10_000);
  }
  throw new Error(`timed out waiting for mirror balance: ${label}`);
}

async function main() {
  requireOperator();
  const result = { startedAt: new Date().toISOString(), operatorId: config.operatorId };
  const client = makeClient();
  try {
    const before = await getBalances(config.operatorId);
    console.log(`balances BEFORE SELL: ${before.hbar} HBAR / ${before.sauce} SAUCE`);
    result.before = before;
    if (before.sauce <= 0) {
      result.result = "SKIP-NOTHING-TO-SELL";
      console.log("nothing to sell — SAUCE balance is 0");
      return;
    }
    const sauceSmallest = BigInt(Math.floor(before.sauce * 10 ** TESTNET.sauceDecimals));
    const pool = await getPoolPrice();
    const minHbarTinybar = BigInt(
      Math.floor(before.sauce * pool.priceHbarPerSauce * 1e8 * (1 - SLIPPAGE_BPS / 10_000)),
    );
    console.log(
      `SELLing ${before.sauce} SAUCE (${sauceSmallest} smallest), ` +
        `minOut ${minHbarTinybar} tinybar @ pool ${pool.priceHbarPerSauce} HBAR/SAUCE`,
    );
    result.sauceSmallest = sauceSmallest.toString();
    result.minHbarTinybar = minHbarTinybar.toString();

    console.log("checking router allowance (skip re-approve if sufficient)...");
    const sauce = new ethers.Contract(
      "0x" + "0".repeat(24) + BigInt(TESTNET.sauceTokenId.split(".")[2]).toString(16).padStart(16, "0"),
      ["function allowance(address owner, address spender) view returns (uint256)"],
      client.provider,
    );
    const routerAddr =
      "0x" + "0".repeat(24) + BigInt(TESTNET.routerId.split(".")[2]).toString(16).padStart(16, "0");
    let allowance = 0n;
    try {
      allowance = await sauce.allowance(client.wallet.address, routerAddr);
    } catch (e) {
      console.log(`allowance read failed (${e.message}) — approving to be safe`);
    }
    console.log(`allowance: ${allowance} (need ${sauceSmallest})`);
    let approve = null;
    if (allowance < sauceSmallest) {
      console.log("approving router...");
      approve = await approveSauceForRouter(client, sauceSmallest);
      console.log(`approved: ${approve.status} ${approve.txId} ${approve.hashscanUrl}`);
    } else {
      console.log("allowance already sufficient — skipping approve");
      approve = { status: "SKIPPED-ALREADY-APPROVED", txId: null, hashscanUrl: null };
    }
    result.approve = approve;

    console.log("swapping SAUCE -> HBAR...");
    const sell = await swapSauceForHbar(client, sauceSmallest, minHbarTinybar);
    console.log(`SELL executed: ${sell.status} ${sell.txId} ${sell.hashscanUrl}`);
    result.sell = sell;

    const after = await waitForBalance(
      (b) => b.sauce < before.sauce * 0.01,
      "SAUCE balance to fall after SELL",
    );
    console.log(`balances AFTER SELL: ${after.hbar} HBAR / ${after.sauce} SAUCE`);
    result.after = after;
    result.result = "PASS";
    console.log("SELL-BACK PASS");
  } catch (e) {
    result.result = "FAIL";
    result.error = e.message;
    console.log(`SELL-BACK FAILED: ${e.message}`);
    throw e;
  } finally {
    client.close();
    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 2));
    console.log(`result written: ${OUT_FILE}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
