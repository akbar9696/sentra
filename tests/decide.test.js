import test from "node:test";
import assert from "node:assert/strict";
import { ruleDecision, validateDecision, dayKey } from "../src/decide.js";

const cfg = {
  tradeSizeHbar: 10,
  maxDailySpendHbar: 50,
  maxTradesPerDay: 5,
  slippageBps: 100,
  cooldownSec: 600,
  dipPct: 2,
  risePct: 3,
  llmMinConfidence: 0.6,
  requireApprovalAboveHbar: 0,
};

const baseState = {
  baselinePrice: 0.02,
  avgBuyPrice: null,
  spentTodayHbar: 0,
  tradesToday: 0,
  lastTradeTs: 0,
};

test("dayKey is YYYY-MM-DD", () => {
  assert.match(dayKey(new Date("2026-12-04T10:00:00Z")), /^\d{4}-\d{2}-\d{2}$/);
});

test("BUY on >=2% dip with no position", () => {
  const d = ruleDecision(
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
  );
  assert.equal(d.action, "BUY");
  assert.equal(d.amountHbar, 10);
});

test("HOLD when dip is too small", () => {
  const d = ruleDecision(
    { priceHbarPerSauce: 0.0199, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
  );
  assert.equal(d.action, "HOLD");
});

test("SELL on >=3% rise above avg buy", () => {
  const d = ruleDecision(
    { priceHbarPerSauce: 0.021, hbarBalance: 50, sauceBalance: 1000 },
    { ...baseState, avgBuyPrice: 0.02 },
    cfg,
  );
  assert.equal(d.action, "SELL");
});

test("HOLD when daily spend budget is exhausted", () => {
  const d = ruleDecision(
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState, spentTodayHbar: 45 },
    cfg,
  );
  assert.equal(d.action, "HOLD");
  assert.equal(d.reason, "daily-spend-limit");
});

test("HOLD during cooldown", () => {
  const d = ruleDecision(
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState, lastTradeTs: Date.now() },
    cfg,
  );
  assert.equal(d.action, "HOLD");
  assert.equal(d.reason, "cooldown");
});

test("LLM disagreement forces HOLD", () => {
  const rule = ruleDecision(
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
  );
  const v = validateDecision(
    rule,
    { action: "SELL", amountHbar: 0, confidence: 0.9, reasoning: "take profit" },
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
    false,
  );
  assert.equal(v.action, "HOLD");
  assert.match(v.reason, /llm-disagrees/);
});

test("LLM agreement keeps BUY, capped at trade size", () => {
  const rule = ruleDecision(
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
  );
  const v = validateDecision(
    rule,
    { action: "BUY", amountHbar: 500, confidence: 0.9, reasoning: "dip" },
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
    false,
  );
  assert.equal(v.action, "BUY");
  assert.equal(v.amountHbar, 10); // capped at tradeSizeHbar
});

test("low-confidence LLM advice is ignored", () => {
  const rule = ruleDecision(
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
  );
  const v = validateDecision(
    rule,
    { action: "HOLD", amountHbar: 0, confidence: 0.2, reasoning: "unsure" },
    { priceHbarPerSauce: 0.019, hbarBalance: 100, sauceBalance: 0 },
    { ...baseState },
    cfg,
    false,
  );
  assert.equal(v.action, "BUY"); // rules stand
});

test("large trade without approval is blocked", () => {
  const big = { ...cfg, tradeSizeHbar: 100, maxDailySpendHbar: 500, requireApprovalAboveHbar: 50 };
  const rule = ruleDecision(
    { priceHbarPerSauce: 0.019, hbarBalance: 500, sauceBalance: 0 },
    { ...baseState },
    big,
  );
  const v = validateDecision(
    rule,
    null,
    { priceHbarPerSauce: 0.019, hbarBalance: 500, sauceBalance: 0 },
    { ...baseState },
    big,
    false,
  );
  assert.equal(v.action, "HOLD");
  assert.equal(v.reason, "needs-human-approval");
});
