import { getPoolPrice, getSwapQuote } from "../src/price.js";
import { TESTNET } from "../src/config.js";

// ---------------------------------------------------------------------------
// Read-only smoke test — needs NO keys and sends NO transactions.
// Proves, from this VM: mirror node reachable, SauceSwap test API live with
// real HBAR-SAUCE liquidity, V1 router quote works via the JSON-RPC relay.
//   node scripts/smoke.js
// ---------------------------------------------------------------------------

async function main() {
  console.log("== Sentra smoke test (read-only, testnet) ==");
  console.log(`mirror node: ${TESTNET.mirrorNode}`);
  console.log(`relay:       ${TESTNET.jsonRpcRelay}`);
  console.log(`sauce api:   ${TESTNET.sauceApi}`);

  const mirror = await fetch(`${TESTNET.mirrorNode}/network/nodes?limit=1`);
  if (!mirror.ok) throw new Error(`mirror node HTTP ${mirror.status}`);
  console.log("mirror node: OK");

  const pool = await getPoolPrice();
  console.log(
    `pool ${pool.poolId}: ${pool.reserveHbar.toLocaleString()} HBAR / ${pool.reserveSauce.toLocaleString()} SAUCE`,
  );
  console.log(
    `price: 1 SAUCE = ${pool.priceHbarPerSauce} HBAR (1 HBAR = ${pool.priceSaucePerHbar.toFixed(2)} SAUCE)`,
  );
  if (!(pool.priceHbarPerSauce > 0)) throw new Error("bad pool price");

  const quote = await getSwapQuote(10);
  console.log(
    `quote: 10 HBAR -> ${quote.sauceOut.toLocaleString()} SAUCE (router ${TESTNET.routerId})`,
  );
  if (!(quote.sauceOut > 0)) throw new Error("bad router quote");

  console.log("SMOKE OK — price feed + router quote work from this VM");
}

main().catch((e) => {
  console.error(`SMOKE FAILED: ${e.message}`);
  process.exit(1);
});
