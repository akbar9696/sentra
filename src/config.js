import "dotenv/config";

// ---------------------------------------------------------------------------
// Sentra configuration. All values come from .env (see .env.example).
// TESTNET ONLY. This agent must never be pointed at mainnet.
// ---------------------------------------------------------------------------

const num = (key, def) => {
  const v = Number(process.env[key]);
  return Number.isFinite(v) ? v : def;
};

export const config = {
  operatorId: process.env.OPERATOR_ID || "",
  operatorKey: (process.env.OPERATOR_KEY || "").replace(/^0x/, ""),

  tradeSizeHbar: num("TRADE_SIZE_HBAR", 10),
  maxDailySpendHbar: num("MAX_DAILY_SPEND_HBAR", 50),
  maxTradesPerDay: num("MAX_TRADES_PER_DAY", 5),
  slippageBps: num("SLIPPAGE_BPS", 100),
  cycleSec: num("CYCLE_SEC", 600),
  cooldownSec: num("COOLDOWN_SEC", 600),
  dipPct: num("DIP_PCT", 2),
  risePct: num("RISE_PCT", 3),
  requireApprovalAboveHbar: num("REQUIRE_APPROVAL_ABOVE_HBAR", 0),

  hcsTopicId: process.env.HCS_TOPIC_ID || "",
  // HCS audit is OFF by default: the Hedera SDK/gRPC path is dead from
  // this VM (4 demo failures 2026-12-02), and an HCS write hangs ~50s
  // then fails per cycle. Set HCS_ENABLED=true to re-enable (audit.js
  // is kept intact for that). Relay execution is unaffected.
  hcsEnabled:
    (process.env.HCS_ENABLED || "false").toLowerCase() === "true",

  llmProvider: (process.env.LLM_PROVIDER || "none").toLowerCase(),
  llmMinConfidence: num("LLM_MIN_CONFIDENCE", 0.6),
  groqApiKey: process.env.GROQ_API_KEY || "",
  groqModel: process.env.GROQ_MODEL || "",
  nvidiaApiKey: process.env.NVIDIA_API_KEY || "",
  nvidiaModel: process.env.NVIDIA_MODEL || "z-ai/glm-5.3-flash",
  ollamaHost: process.env.OLLAMA_HOST || "http://localhost:11434",
  ollamaModel: process.env.OLLAMA_MODEL || "",
};

// ---------------------------------------------------------------------------
// Hedera testnet constants — verified live 2026-12-02 against
// docs.saucerswap.finance/developers/contracts and the testnet mirror node.
// ---------------------------------------------------------------------------
export const TESTNET = {
  // SauceSwap V1 (Uniswap-V2-style AMM) on testnet
  routerId: "0.0.19264", // SaucerSwapV1RouterV3
  factoryId: "0.0.9959",
  poolId: "0.0.2656382", // HBAR-SAUCE V1 pool (inTopPools, live reserves)
  whbarTokenId: "0.0.15058", // WHBAR HTS token (8 decimals)
  sauceTokenId: "0.0.1183558", // SAUCE HTS token (6 decimals)
  whbarDecimals: 8,
  sauceDecimals: 6,
  hbarDecimals: 8,
  // Endpoints (all free, no key needed)
  mirrorNode: "https://testnet.mirrornode.hedera.com/api/v1",
  jsonRpcRelay: "https://testnet.hashio.io/api",
  sauceApi: "https://test-api.saucerswap.finance",
  hashscanTx: (txId) =>
    `https://hashscan.io/testnet/transaction/${encodeURIComponent(txId)}`,
  hashscanTopic: (topicId) => `https://hashscan.io/testnet/topic/${topicId}`,
  hashscanAccount: (accountId) =>
    `https://hashscan.io/testnet/account/${accountId}`,
};

export function requireOperator() {
  if (!config.operatorId || !config.operatorKey) {
    throw new Error(
      "OPERATOR_ID and OPERATOR_KEY are required in .env (create a free testnet account at https://portal.hedera.com)",
    );
  }
}
