import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, TESTNET, requireOperator } from "./config.js";
import { getPoolPrice, getSwapQuote, getBalances } from "./price.js";
import { getAdvice } from "./llm.js";
import { dayKey, ruleDecision, validateDecision } from "./decide.js";
import {
  makeClient,
  ensureSauceAssociated,
  approveSauceForRouter,
  swapHbarForSauce,
  swapSauceForHbar,
} from "./execute.js";
import { createAuditTopic, submitDecision } from "./audit.js";

// ---------------------------------------------------------------------------
// Sentra — one agent cycle: OBSERVE -> DECIDE -> EXECUTE -> AUDIT.
//   node src/agent.js --once            single cycle, executes if signal fires
//   node src/agent.js --once --dry-run  observe + decide only, no execution
//   node src/agent.js                   loop forever (CYCLE_SEC between cycles)
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const STATE_FILE = path.join(ROOT, "state.json");
const LOG_FILE = path.join(ROOT, "decisions.jsonl");
const APPROVE_FILE = path.join(ROOT, "approve.json");

const args = new Set(process.argv.slice(2));
const ONCE = args.has("--once");
const DRY_RUN = args.has("--dry-run");

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {
      baselinePrice: null,
      avgBuyPrice: null,
      spentTodayHbar: 0,
      tradesToday: 0,
      day: dayKey(),
      lastTradeTs: 0,
      hcsTopicId: config.hcsTopicId || null,
    };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function logDecision(record) {
  fs.appendFileSync(LOG_FILE, JSON.stringify(record) + "\n");
}

function approvalGranted() {
  try {
    const a = JSON.parse(fs.readFileSync(APPROVE_FILE, "utf8"));
    return a.approved === true;
  } catch {
    return false;
  }
}

function resetDailyIfNeeded(state) {
  const today = dayKey();
  if (state.day !== today) {
    state.day = today;
    state.spentTodayHbar = 0;
    state.tradesToday = 0;
  }
}

function minOut(amount, slippageBps) {
  // amount as BigInt smallest-units -> minimum acceptable output after slippage
  return (amount * BigInt(10_000 - slippageBps)) / 10_000n;
}

async function runCycle(client) {
  const state = loadState();
  resetDailyIfNeeded(state);
  const stamp = new Date().toISOString();

  // --- OBSERVE -------------------------------------------------------------
  const pool = await getPoolPrice();
  const balances = await getBalances(config.operatorId);
  if (!state.baselinePrice) {
    state.baselinePrice = pool.priceHbarPerSauce;
    console.log(`baseline price set: ${state.baselinePrice} HBAR/SAUCE`);
  }
  const quote = await getSwapQuote(config.tradeSizeHbar);
  const priceChangePct =
    ((pool.priceHbarPerSauce - state.baselinePrice) / state.baselinePrice) * 100;

  const snapshot = {
    priceHbarPerSauce: pool.priceHbarPerSauce,
    baselinePrice: state.baselinePrice,
    priceChangePct: Number(priceChangePct.toFixed(2)),
    tradeSizeHbar: config.tradeSizeHbar,
    quoteSauceOut: quote.sauceOut,
    hbarBalance: balances.hbar,
    sauceBalance: balances.sauce,
    avgBuyPrice: state.avgBuyPrice,
    spentTodayHbar: state.spentTodayHbar,
    maxDailySpendHbar: config.maxDailySpendHbar,
    tradesToday: state.tradesToday,
    maxTradesPerDay: config.maxTradesPerDay,
  };

  // --- DECIDE --------------------------------------------------------------
  const rule = ruleDecision(snapshot, state);
  let advice = null;
  try {
    advice = await getAdvice(snapshot);
  } catch (e) {
    console.log(`LLM advisor failed (${e.message}) — rules decide alone`);
  }
  const decision = validateDecision(
    rule,
    advice,
    snapshot,
    state,
    config,
    approvalGranted(),
  );
  console.log(
    `[${stamp}] price ${pool.priceHbarPerSauce.toFixed(6)} HBAR/SAUCE (${priceChangePct.toFixed(2)}% vs baseline) -> ${decision.action} (${decision.reason})`,
  );

  const record = {
    ts: stamp,
    network: "hedera-testnet",
    pool: TESTNET.poolId,
    priceHbarPerSauce: pool.priceHbarPerSauce,
    priceChangePct: snapshot.priceChangePct,
    balances: { hbar: balances.hbar, sauce: balances.sauce },
    rule: rule.action,
    ruleReason: rule.reason,
    llm: advice
      ? { action: advice.action, confidence: advice.confidence, reasoning: advice.reasoning }
      : null,
    decision: decision.action,
    decisionReason: decision.reason,
    dryRun: DRY_RUN,
    tx: null,
  };

  // --- EXECUTE -------------------------------------------------------------
  if (decision.action !== "HOLD" && !DRY_RUN) {
    if (!balances.associated && decision.action === "BUY") {
      console.log("associating SAUCE token with operator account...");
      const r = await ensureSauceAssociated(client);
      console.log(`associated: ${r.status} ${r.txId}`);
    }
    if (decision.action === "BUY") {
      const minSauce = minOut(
        BigInt(quote.sauceOutSmallest),
        config.slippageBps,
      );
      const r = await swapHbarForSauce(client, decision.amountHbar, minSauce);
      console.log(`BUY executed: ${r.status} ${r.hashscanUrl}`);
      record.tx = { kind: "BUY", ...r, hbarIn: decision.amountHbar };
      state.spentTodayHbar += decision.amountHbar;
      state.tradesToday += 1;
      state.lastTradeTs = Date.now();
      state.avgBuyPrice = pool.priceHbarPerSauce;
    } else if (decision.action === "SELL") {
      const sauceSmallest = BigInt(
        Math.floor(balances.sauce * 10 ** TESTNET.sauceDecimals),
      );
      // SELL: approve router, then swap all SAUCE -> HBAR.
      // minOut: quote the reverse direction conservatively at avgBuy price.
      const minHbarTinybar = BigInt(
        Math.floor(balances.sauce * state.avgBuyPrice * 1e8 * (1 - config.slippageBps / 10_000)),
      );
      await approveSauceForRouter(client, sauceSmallest);
      const r = await swapSauceForHbar(client, sauceSmallest, minHbarTinybar);
      console.log(`SELL executed: ${r.status} ${r.hashscanUrl}`);
      record.tx = { kind: "SELL", ...r, sauceIn: balances.sauce };
      state.tradesToday += 1;
      state.lastTradeTs = Date.now();
      state.avgBuyPrice = null;
    }
    saveState(state);
  } else if (decision.action !== "HOLD" && DRY_RUN) {
    console.log(`DRY RUN — would ${decision.action}, no transaction sent`);
  }

  // --- AUDIT (HCS) ---------------------------------------------------------
  // Off by default (HCS_ENABLED=false): HCS writes go through the Hedera
  // SDK/gRPC path, which is dead from this VM — a write hangs ~50s then
  // fails every cycle. Decisions are still logged locally to decisions.jsonl.
  if (!DRY_RUN && config.hcsEnabled) {
    try {
      if (!state.hcsTopicId) {
        const t = await createAuditTopic(client);
        state.hcsTopicId = t.topicId;
        saveState(state);
        console.log(`HCS audit topic created: ${t.topicId} ${t.hashscanUrl}`);
      }
      const a = await submitDecision(client, state.hcsTopicId, record);
      record.hcs = { topicId: state.hcsTopicId, sequence: a.sequence, txId: a.txId };
      console.log(`audited on HCS: topic ${state.hcsTopicId} seq ${a.sequence}`);
    } catch (e) {
      console.log(`HCS audit failed (decision still logged locally): ${e.message}`);
    }
  } else if (!DRY_RUN) {
    console.log("HCS audit disabled (gRPC down) — decision logged locally only");
  }

  logDecision(record);
  if (DRY_RUN) saveState(state);
  return record;
}

async function main() {
  requireOperator();
  const client = makeClient();
  try {
    // Quick operator balance check via the mirror node (no gRPC/SDK).
    const bal = await getBalances(config.operatorId);
    console.log(
      `operator ${config.operatorId} balance: ${bal.hbar} HBAR, ${bal.sauce} SAUCE (associated: ${bal.associated}) — ${TESTNET.hashscanAccount(config.operatorId)}`,
    );
    if (ONCE) {
      await runCycle(client);
    } else {
      for (;;) {
        try {
          await runCycle(client);
        } catch (e) {
          console.error(`cycle failed: ${e.message}`);
        }
        await new Promise((r) => setTimeout(r, config.cycleSec * 1000));
      }
    }
  } finally {
    client.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
