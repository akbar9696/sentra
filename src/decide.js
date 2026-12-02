import { config } from "./config.js";

// ---------------------------------------------------------------------------
// Decision engine. Pure functions (unit-tested in tests/decide.test.js).
//
// Strategy (mean reversion on the testnet HBAR/SAUCE pool — a demo strategy,
// not financial advice):
//   BUY  when SAUCE dips >= DIP_PCT below the baseline price and we hold no SAUCE
//   SELL when SAUCE rises >= RISE_PCT above our average buy price and we hold SAUCE
//   HOLD otherwise.
// The LLM advisor (llm.js) can only confirm a rule decision, never override
// it, and only when its confidence >= LLM_MIN_CONFIDENCE. Guardrails in
// validateDecision() are the last word before any money moves.
// ---------------------------------------------------------------------------

/** Day key (UTC) used to reset daily budgets. */
export function dayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/**
 * Rule-engine decision from live data. No LLM involved.
 * snapshot: { priceHbarPerSauce, hbarBalance, sauceBalance }
 * state: { baselinePrice, avgBuyPrice, spentTodayHbar, tradesToday, lastTradeTs }
 * Returns { action: "BUY"|"SELL"|"HOLD", amountHbar, reason }.
 */
export function ruleDecision(snapshot, state, cfg = config) {
  const now = Date.now();
  const price = snapshot.priceHbarPerSauce;

  if (!state.baselinePrice) {
    return { action: "HOLD", amountHbar: 0, reason: "no-baseline-yet" };
  }
  if (state.tradesToday >= cfg.maxTradesPerDay) {
    return { action: "HOLD", amountHbar: 0, reason: "daily-trade-limit" };
  }
  if (state.lastTradeTs && now - state.lastTradeTs < cfg.cooldownSec * 1000) {
    return { action: "HOLD", amountHbar: 0, reason: "cooldown" };
  }

  const dipTarget = state.baselinePrice * (1 - cfg.dipPct / 100);
  const holdingSauce = snapshot.sauceBalance > 0;

  if (!holdingSauce && price <= dipTarget) {
    if (state.spentTodayHbar + cfg.tradeSizeHbar > cfg.maxDailySpendHbar) {
      return { action: "HOLD", amountHbar: 0, reason: "daily-spend-limit" };
    }
    if (snapshot.hbarBalance < cfg.tradeSizeHbar + 1) {
      return { action: "HOLD", amountHbar: 0, reason: "insufficient-hbar" };
    }
    return {
      action: "BUY",
      amountHbar: cfg.tradeSizeHbar,
      reason: `price ${price.toFixed(6)} <= dip target ${dipTarget.toFixed(6)}`,
    };
  }

  if (holdingSauce && state.avgBuyPrice) {
    const riseTarget = state.avgBuyPrice * (1 + cfg.risePct / 100);
    if (price >= riseTarget) {
      return {
        action: "SELL",
        amountHbar: 0, // SELL sells the whole SAUCE balance
        reason: `price ${price.toFixed(6)} >= rise target ${riseTarget.toFixed(6)}`,
      };
    }
  }

  return { action: "HOLD", amountHbar: 0, reason: "no-signal" };
}

/**
 * Combine the rule decision with LLM advice and enforce hard guardrails.
 * advice: null (no LLM) or { action, amountHbar, confidence, reasoning }.
 * approvalGranted: true when the human-approval file exists (see agent.js).
 * Returns the final decision { action, amountHbar, reason, llmReasoning }.
 */
export function validateDecision(rule, advice, snapshot, state, cfg = config, approvalGranted = false) {
  let final = { ...rule, llmReasoning: null };

  if (advice) {
    final.llmReasoning = advice.reasoning || null;
    if (advice.confidence < cfg.llmMinConfidence) {
      final.reason += " | llm-low-confidence-ignored";
    } else if (advice.action !== rule.action) {
      // The LLM may not override the rules. Disagreement => HOLD, logged.
      return {
        action: "HOLD",
        amountHbar: 0,
        reason: `${rule.reason} | llm-disagrees(${advice.action})`,
        llmReasoning: advice.reasoning || null,
      };
    } else if (rule.action === "BUY") {
      final.amountHbar = Math.min(rule.amountHbar, advice.amountHbar || rule.amountHbar, cfg.tradeSizeHbar);
      final.reason += " | llm-agrees";
    } else if (rule.action === "SELL") {
      final.reason += " | llm-agrees";
    }
  }

  // Hard guardrails (checked again here even though ruleDecision checks most).
  if (final.action === "BUY") {
    if (final.amountHbar <= 0 || final.amountHbar > cfg.tradeSizeHbar) {
      return { action: "HOLD", amountHbar: 0, reason: "amount-out-of-bounds", llmReasoning: final.llmReasoning };
    }
    if (state.spentTodayHbar + final.amountHbar > cfg.maxDailySpendHbar) {
      return { action: "HOLD", amountHbar: 0, reason: "daily-spend-limit", llmReasoning: final.llmReasoning };
    }
    if (
      cfg.requireApprovalAboveHbar > 0 &&
      final.amountHbar > cfg.requireApprovalAboveHbar &&
      !approvalGranted
    ) {
      return { action: "HOLD", amountHbar: 0, reason: "needs-human-approval", llmReasoning: final.llmReasoning };
    }
  }
  if (final.action === "SELL" && !(snapshot.sauceBalance > 0)) {
    return { action: "HOLD", amountHbar: 0, reason: "nothing-to-sell", llmReasoning: final.llmReasoning };
  }

  return final;
}
