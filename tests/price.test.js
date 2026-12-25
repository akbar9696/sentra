import test from "node:test";
import assert from "node:assert/strict";
import { getPoolPrice, getBalances } from "../src/price.js";
import { TESTNET } from "../src/config.js";

// price.js is where every trade decision gets its numbers: reserve ->
// price conversion (HBAR 8 decimals vs SAUCE 6) and balance parsing.
// It had no tests; these stub global fetch, so no network is touched.

const realFetch = globalThis.fetch;

function stubFetch(handler) {
  globalThis.fetch = async (url) => handler(String(url));
}

function jsonRes(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

test("getPoolPrice converts reserves with 8/6 decimal scaling", async () => {
  stubFetch((url) => {
    assert.match(url, /\/pools$/);
    return jsonRes([
      // decoy pool first: selection must be by contractId, not position
      { contractId: "0.0.999", tokenReserveA: "1", tokenReserveB: "1" },
      {
        contractId: TESTNET.poolId,
        tokenReserveA: "20000000000", // 200 HBAR in tinybar
        tokenReserveB: "10000000000", // 10,000 SAUCE in smallest units
      },
    ]);
  });
  const p = await getPoolPrice();
  assert.equal(p.poolId, TESTNET.poolId);
  assert.equal(p.reserveHbar, 200);
  assert.equal(p.reserveSauce, 10000);
  assert.equal(p.priceHbarPerSauce, 0.02);
  assert.equal(p.priceSaucePerHbar, 50);
});

test("getPoolPrice throws on HTTP error", async () => {
  stubFetch(() => jsonRes({}, { ok: false, status: 503 }));
  await assert.rejects(getPoolPrice(), /HTTP 503/);
});

test("getPoolPrice throws when the pool is missing", async () => {
  stubFetch(() => jsonRes([{ contractId: "0.0.999", tokenReserveA: "1", tokenReserveB: "1" }]));
  await assert.rejects(getPoolPrice(), /not found/);
});

test("getPoolPrice throws on zero reserves instead of pricing at 0/Infinity", async () => {
  stubFetch(() =>
    jsonRes([{ contractId: TESTNET.poolId, tokenReserveA: "0", tokenReserveB: "1000000" }]),
  );
  await assert.rejects(getPoolPrice(), /zero reserves/);
});

test("getBalances parses HBAR tinybar and SAUCE 6-decimal balances", async () => {
  stubFetch((url) => {
    assert.match(url, /\/accounts\/0\.0\.1234$/);
    return jsonRes({
      evm_address: "0xabc",
      balance: {
        balance: 15000000000, // 150 HBAR
        tokens: [
          { token_id: "0.0.555", balance: 999 },
          { token_id: TESTNET.sauceTokenId, balance: 2500000 }, // 2.5 SAUCE
        ],
      },
    });
  });
  const b = await getBalances("0.0.1234");
  assert.equal(b.hbar, 150);
  assert.equal(b.sauce, 2.5);
  assert.equal(b.associated, true);
  assert.equal(b.evmAddress, "0xabc");
});

test("getBalances reports unassociated SAUCE as 0, not a crash", async () => {
  stubFetch(() => jsonRes({ balance: { balance: 100000000, tokens: [] } }));
  const b = await getBalances("0.0.1234");
  assert.equal(b.hbar, 1);
  assert.equal(b.sauce, 0);
  assert.equal(b.associated, false);
  assert.equal(b.evmAddress, "");
});

test("getBalances tolerates a missing balance object", async () => {
  stubFetch(() => jsonRes({}));
  const b = await getBalances("0.0.1234");
  assert.deepEqual(b, { hbar: 0, sauce: 0, associated: false, evmAddress: "" });
});

test("getBalances throws on HTTP error", async () => {
  stubFetch(() => jsonRes({}, { ok: false, status: 404 }));
  await assert.rejects(getBalances("0.0.1234"), /HTTP 404/);
});
