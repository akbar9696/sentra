import { ethers } from "ethers";
import { config, TESTNET } from "./config.js";

// ---------------------------------------------------------------------------
// On-chain execution on Hedera testnet (SauceSwap V1 router) — RELAY PATH.
// The Hedera SDK / gRPC path is DEAD from this VM: `npm run demo` failed
// 4x on 2026-12-02 (nodes 0.0.9 DEADLINE_EXCEEDED, 0.0.4 BUSY, 0.0.6
// DEADLINE_EXCEEDED, 0.0.5 BUSY) even after a 5-min request timeout.
// The JSON-RPC relay (https://testnet.hashio.io/api) + mirror node work
// fine from here, so ALL execution now goes through ethers v6 + relay.
// No @hashgraph/sdk import remains in this file.
//
// Units — read carefully, they differ per call:
//   * msg.value for swapExactETHForTokens is native HBAR in WEI
//     (1 HBAR = 1e18 wei, ethers.parseEther).
//   * getAmountsOut / quote amounts are in tinybar (8 dp) for HBAR/WHBAR
//     and smallest units (6 dp) for SAUCE — see price.js.
//   * amountOutMin / amountIn for the router are in the OUTPUT/INPUT
//     token's smallest units (SAUCE 6 dp, WHBAR 8 dp = tinybar).
// ---------------------------------------------------------------------------

const HTS_ABI = [
  // NOTE: associateToken() on the 0x167 precompile is DEPRECATED for EOAs —
  // it can now only associate address(this), so a direct EOA call reverts
  // on-chain (verified 2026-12-02: tx 0x867f…c69e, status 0, full gas
  // consumed, even though eth_call simulation returned 22). The working
  // path is associate() on the token contract itself (see below).
  "function associateToken(address account, address token) returns (int64 responseCode)",
];
const TOKEN_ABI = [
  // HTS token as ERC20 proxy: associate() links msg.sender to the token.
  "function associate()",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
];
const ERC20_ABI = TOKEN_ABI;
const ROUTER_ABI = [
  "function swapExactETHForTokens(uint amountOutMin, address[] path, address to, uint deadline) payable returns (uint[] amounts)",
  "function swapExactTokensForETH(uint amountIn, uint amountOutMin, address[] path, address to, uint deadline) returns (uint[] amounts)",
  "function getAmountsOut(uint amountIn, address[] calldata path) external view returns (uint[] memory amounts)",
];

const DEADLINE_SEC = 600; // swap must land within 10 minutes
const SWAP_GAS = 500_000;

/** Hedera id "0.0.12345" -> long-zero EVM address (shard+realm zero). */
export function idToSolidityAddress(id) {
  const parts = String(id).split(".");
  const num = BigInt(parts[parts.length - 1]);
  return "0x" + "0".repeat(24) + num.toString(16).padStart(16, "0");
}

function solidityAddress(tokenId) {
  return idToSolidityAddress(tokenId);
}

/** Parse a portal-exported private key (raw 64-hex ECDSA, with/without 0x). */
export function parsePrivateKey(raw) {
  const s = String(raw).replace(/^0x/, "");
  if (/^[0-9a-fA-F]{64}$/.test(s)) return "0x" + s.toLowerCase();
  if (s.startsWith("302e")) {
    throw new Error(
      "ED25519 DER keys cannot sign EVM relay transactions — use an ECDSA operator key",
    );
  }
  throw new Error("OPERATOR_KEY must be a 64-hex ECDSA private key");
}

/**
 * Relay client: { provider, wallet, address, close }.
 * `address` is the operator's EVM (alias) address, derived from the key —
 * verified to match the mirror node's evm_address for 0.0.11624851.
 * `close()` is a no-op kept so agent.js's finally block still works.
 */
export function makeClient() {
  const provider = new ethers.JsonRpcProvider(TESTNET.jsonRpcRelay, "", {
    batchMaxCount: 1, // workaround for ethers v6 + Hedera relay
  });
  const wallet = new ethers.Wallet(parsePrivateKey(config.operatorKey), provider);
  return {
    provider,
    wallet,
    address: wallet.address,
    close() {},
  };
}

/** The operator account as a long-zero EVM address.
 * NOTE: this is NOT the address to use as a swap recipient. Verified
 * 2026-12-02: swapExactETHForTokens with `to` = long-zero reverts both
 * on-chain (tx 0xc3bdcfbe…, gas 115,850, status 0) and in eth_call
 * simulation ("Safe token transfer failed!") even with amountOutMin = 0,
 * while the same call with `to` = the wallet (alias) address succeeds
 * in simulation and returns [1e9 tinybar in, ~568.5M SAUCE out]. The
 * router/pair HTS transfer only lands on the account's alias EVM
 * address (mirror evm_address), so swaps use client.wallet.address. */
export function operatorSolidityAddress() {
  return idToSolidityAddress(config.operatorId);
}

async function waitReceipt(tx, label) {
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(
      `${label} failed on-chain: hash ${tx.hash} status ${receipt?.status}`,
    );
  }
  return {
    txId: tx.hash,
    hash: tx.hash,
    status: "SUCCESS",
    hashscanUrl: TESTNET.hashscanTx(tx.hash),
  };
}

/** Associate the operator account with SAUCE (required before it can receive SAUCE).
 * Path: associate() called directly on the SAUCE token contract (the HTS
 * token's ERC20 proxy). Do NOT use the 0x167 precompile's associateToken
 * from an EOA — it reverts on-chain (see HTS_ABI note above). No eth_call
 * pre-check: relay eth_call/estimateGas for HTS calls is slow (>30s) and
 * its SUCCESS simulation does not predict on-chain execution. The receipt
 * status + the mirror-node association check (in agent/test flows) are
 * the real verification. */
export async function ensureSauceAssociated(client) {
  const sauce = new ethers.Contract(
    solidityAddress(TESTNET.sauceTokenId),
    TOKEN_ABI,
    client.wallet,
  );
  const tx = await sauce.associate({ gasLimit: 1_000_000 });
  const result = await waitReceipt(tx, "associate SAUCE");
  console.log(`associated SAUCE: ${result.txId}`);
  return result;
}

/** Approve the router to spend the operator's SAUCE (needed for SELL swaps). */
export async function approveSauceForRouter(client, sauceAmountSmallest) {
  const sauce = new ethers.Contract(
    solidityAddress(TESTNET.sauceTokenId),
    ERC20_ABI,
    client.wallet,
  );
  const spender = solidityAddress(TESTNET.routerId);
  // Gas: HTS-backed token calls are expensive — associate() used 726,488
  // gas (mirror node, tx 0x9da3…). approve() with 500k ran OUT OF GAS
  // (tx 0xea88…, gas_used == gas_limit == 500,000, status 0), so use 1M.
  const tx = await sauce.approve(spender, BigInt(sauceAmountSmallest), {
    gasLimit: 1_000_000,
  });
  return waitReceipt(tx, "approve SAUCE for router");
}

/**
 * Swap HBAR -> SAUCE via swapExactETHForTokens.
 * minSauceOutSmallest: slippage-protected minimum output (smallest units).
 */
export async function swapHbarForSauce(client, hbarAmount, minSauceOutSmallest) {
  const deadline = Math.floor(Date.now() / 1000) + DEADLINE_SEC;
  const path = [
    solidityAddress(TESTNET.whbarTokenId),
    solidityAddress(TESTNET.sauceTokenId),
  ];
  const router = new ethers.Contract(
    solidityAddress(TESTNET.routerId),
    ROUTER_ABI,
    client.wallet,
  );
  const tx = await router.swapExactETHForTokens(
    BigInt(minSauceOutSmallest),
    path,
    // Recipient MUST be the wallet (alias) address: `to` = long-zero
    // reverts with "Safe token transfer failed!" (verified 2026-12-02).
    client.wallet.address,
    BigInt(deadline),
    {
      // msg.value is native HBAR in WEI (1 HBAR = 1e18 wei) — NOT tinybar.
      value: ethers.parseEther(String(hbarAmount)),
      gasLimit: SWAP_GAS,
    },
  );
  return waitReceipt(tx, "swap HBAR -> SAUCE");
}

/**
 * Swap SAUCE -> HBAR via swapExactTokensForETH.
 * Caller must have approved the router for at least sauceAmountSmallest.
 * minHbarOutTinybar is in WHBAR smallest units (8 dp = tinybar).
 */
export async function swapSauceForHbar(
  client,
  sauceAmountSmallest,
  minHbarOutTinybar,
) {
  const deadline = Math.floor(Date.now() / 1000) + DEADLINE_SEC;
  const path = [
    solidityAddress(TESTNET.sauceTokenId),
    solidityAddress(TESTNET.whbarTokenId),
  ];
  const router = new ethers.Contract(
    solidityAddress(TESTNET.routerId),
    ROUTER_ABI,
    client.wallet,
  );
  // Gas: SELL costs far more than BUY (BUY used 143,879 gas) because the
  // router pulls SAUCE via HTS transferFrom and unwraps WHBAR. With
  // 500k it reverted on-chain using 494,221 gas (tx 0x0382…, status 0)
  // while the identical call SUCCEEDS in eth_call simulation — i.e. it
  // ran out of gas mid-execution. Use 1M.
  const tx = await router.swapExactTokensForETH(
    BigInt(sauceAmountSmallest),
    BigInt(minHbarOutTinybar),
    path,
    // Same as BUY: recipient is the wallet (alias) address, not long-zero.
    client.wallet.address,
    BigInt(deadline),
    { gasLimit: 1_000_000 },
  );
  return waitReceipt(tx, "swap SAUCE -> HBAR");
}
