import { config } from "./config.js";

// ---------------------------------------------------------------------------
// LLM advisor (optional). The agent works without any LLM key — the rule
// engine in decide.js decides alone. When a provider IS configured, the LLM
// acts as an advisor: it returns a structured decision, and the rule engine
// only follows it when the advice agrees with the live-data rules AND
// confidence >= LLM_MIN_CONFIDENCE. The LLM never moves money by itself.
// Supported providers (all have a $0 tier):
//   groq   — Groq free tier (GROQ_API_KEY + GROQ_MODEL)
//   nvidia — NVIDIA NIM free build API (NVIDIA_API_KEY + NVIDIA_MODEL)
//   ollama — local Ollama, no key (OLLAMA_HOST + OLLAMA_MODEL)
//   none   — no LLM, rule engine only
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are the trading brain of Sentra, a DeFi agent on Hedera testnet.
You decide whether to BUY SAUCE with HBAR, SELL SAUCE for HBAR, or HOLD.
You MUST reply with a single JSON object and nothing else:
{"action":"BUY"|"SELL"|"HOLD","amountHbar":<number>,"confidence":<0..1>,"reasoning":"<one short sentence>"}
Rules you must respect: amountHbar is the HBAR size of a BUY (0 for SELL/HOLD);
never suggest more than the maxTradeHbar given; never suggest SELL when sauceBalance is 0;
never suggest BUY when the day budget is exhausted. Be conservative: when in doubt, HOLD.`;

function buildUserPrompt(snapshot) {
  return [
    `Market (Hedera testnet, SauceSwap HBAR-SAUCE pool):`,
    `- SAUCE price now: ${snapshot.priceHbarPerSauce} HBAR per SAUCE`,
    `- Baseline price (first seen): ${snapshot.baselinePrice} HBAR per SAUCE`,
    `- Price change vs baseline: ${snapshot.priceChangePct}%`,
    `- On-chain quote: ${snapshot.tradeSizeHbar} HBAR buys ~${snapshot.quoteSauceOut} SAUCE`,
    `Portfolio:`,
    `- HBAR balance: ${snapshot.hbarBalance}`,
    `- SAUCE balance: ${snapshot.sauceBalance} (avg buy price ${snapshot.avgBuyPrice ?? "n/a"} HBAR)`,
    `- Spent today: ${snapshot.spentTodayHbar} / ${snapshot.maxDailySpendHbar} HBAR budget`,
    `- Trades today: ${snapshot.tradesToday} / ${snapshot.maxTradesPerDay}`,
    `Limits: maxTradeHbar=${snapshot.tradeSizeHbar}. What should the agent do now?`,
  ].join("\n");
}

async function chatCompletions({ url, apiKey, model, body, extract }) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  return extract ? extract(data) : (data.choices?.[0]?.message?.content ?? "");
}

function parseAdvice(raw) {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`LLM returned no JSON: ${raw.slice(0, 200)}`);
  const parsed = JSON.parse(match[0]);
  if (!["BUY", "SELL", "HOLD"].includes(parsed.action)) {
    throw new Error(`LLM action invalid: ${parsed.action}`);
  }
  return {
    action: parsed.action,
    amountHbar: Number(parsed.amountHbar) || 0,
    confidence: Number(parsed.confidence) || 0,
    reasoning: String(parsed.reasoning || "").slice(0, 280),
    raw,
  };
}

/** Ask the configured LLM advisor. Returns null when provider is "none". */
export async function getAdvice(snapshot) {
  const provider = config.llmProvider;
  if (provider === "none") return null;
  const userPrompt = buildUserPrompt(snapshot);
  let raw;
  if (provider === "groq") {
    if (!config.groqApiKey || !config.groqModel) {
      throw new Error("LLM_PROVIDER=groq needs GROQ_API_KEY and GROQ_MODEL");
    }
    raw = await chatCompletions({
      url: "https://api.groq.com/openai/v1/chat/completions",
      apiKey: config.groqApiKey,
      model: config.groqModel,
      body: {
        model: config.groqModel,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
        temperature: 0,
        max_tokens: 300,
      },
    });
  } else if (provider === "nvidia") {
    if (!config.nvidiaApiKey) {
      throw new Error("LLM_PROVIDER=nvidia needs NVIDIA_API_KEY");
    }
    raw = await chatCompletions({
      url: "https://integrate.api.nvidia.com/v1/chat/completions",
      apiKey: config.nvidiaApiKey,
      model: config.nvidiaModel,
      body: {
        model: config.nvidiaModel,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
        temperature: 0,
        max_tokens: 300,
      },
    });
  } else if (provider === "ollama") {
    if (!config.ollamaModel) {
      throw new Error("LLM_PROVIDER=ollama needs OLLAMA_MODEL");
    }
    raw = await chatCompletions({
      url: `${config.ollamaHost.replace(/\/$/, "")}/api/chat`,
      apiKey: "",
      model: config.ollamaModel,
      body: {
        model: config.ollamaModel,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
        stream: false,
      },
      // Ollama /api/chat returns { message: { content } }, not OpenAI choices.
      extract: (data) => data.message?.content ?? "",
    });
  } else {
    throw new Error(`unknown LLM_PROVIDER: ${provider}`);
  }
  return parseAdvice(raw);
}
