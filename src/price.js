import { ethers } from "ethers";
import { TokenId } from "@hashgraph/sdk";
import { TESTNET } from "./config.js";

// ---------------------------------------------------------------------------
// Live price + quote data for the HBAR/SAUCE market on Hedera testnet.
// Two independent sources, both free and keyless:
//   1. SauceSwap test REST API — pool reserves -> implied SAUCE price.
//   2. On-chain V1 router getAmountsOut via the testnet JSON-RPC relay.
// ---------------------------------------------------------------------------

const ROUTER_ABI = [
  "function getAmountsOut(uint amountIn, address[] calldata path) external view returns (uint[] memory amounts)",
];

function solidityAddress(tokenId) {
  return "0x" + TokenId.fromString(tokenId).toSolidityAddress();
}

/** SAUCE price in HBAR, derived from live V1 pool reserves. */
export async function getPoolPrice() {
  const res = await fetch(`${TESTNET.sauceApi}/pools`);
  if (!res.ok) throw new Error(`SaucerSwap test API HTTP ${res.status}`);
  const pools = await res.json();
  const pool = pools.find((p) => p.contractId === TESTNET.poolId);
  if (!pool) throw new Error(`pool ${TESTNET.poolId} not found in test API`);
  const reserveHbar = BigInt(pool.tokenReserveA); // tinybar (8 decimals)
  const reserveSauce = BigInt(pool.tokenReserveB); // smallest unit (6 decimals)
  if (reserveHbar === 0n || reserveSauce === 0n) {
    throw new Error("pool has zero reserves — cannot price");
  }
  // price of 1 SAUCE in HBAR = (reserveHbar / 1e8) / (reserveSauce / 1e6)
  const priceHbarPerSauce =
    Number(reserveHbar) / 1e8 / (Number(reserveSauce) / 1e6);
  return {
    source: "saucerswap-test-api",
    poolId: TESTNET.poolId,
    priceHbarPerSauce,
    priceSaucePerHbar: 1 / priceHbarPerSauce,
    reserveHbar: Number(reserveHbar) / 1e8,
    reserveSauce: Number(reserveSauce) / 1e6,
  };
}

/**
 * On-chain quote: how much SAUCE does `hbarAmount` buy right now?
 * Read-only call to the V1 router — costs no gas, needs no key.
 */
export async function getSwapQuote(hbarAmount) {
  const provider = new ethers.JsonRpcProvider(TESTNET.jsonRpcRelay, "", {
    batchMaxCount: 1, // workaround for ethers v6 + Hedera relay
  });
  const router = new ethers.Contract(
    solidityAddress(TESTNET.routerId),
    ROUTER_ABI,
    provider,
  );
  const amountIn = ethers.parseUnits(String(hbarAmount), TESTNET.hbarDecimals);
  const path = [
    solidityAddress(TESTNET.whbarTokenId),
    solidityAddress(TESTNET.sauceTokenId),
  ];
  const amounts = await router.getAmountsOut(amountIn, path);
  const outSmallest = amounts[amounts.length - 1];
  return {
    source: "router-getAmountsOut",
    hbarIn: hbarAmount,
    sauceOut: Number(ethers.formatUnits(outSmallest, TESTNET.sauceDecimals)),
    sauceOutSmallest: outSmallest.toString(),
    priceHbarPerSauce: hbarAmount / Number(ethers.formatUnits(outSmallest, TESTNET.sauceDecimals)),
  };
}

/** Operator balances (HBAR + SAUCE) via the testnet mirror node. */
export async function getBalances(accountId) {
  const res = await fetch(`${TESTNET.mirrorNode}/accounts/${accountId}`);
  if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`);
  const acc = await res.json();
  const hbar = Number(acc.balance?.balance ?? 0) / 1e8;
  let sauce = 0;
  let associated = false;
  if (Array.isArray(acc.balance?.tokens)) {
    for (const t of acc.balance.tokens) {
      if (t.token_id === TESTNET.sauceTokenId) {
        sauce = Number(t.balance) / 10 ** TESTNET.sauceDecimals;
        associated = true;
      }
    }
  }
  return { hbar, sauce, associated, evmAddress: acc.evm_address || "" };
}
