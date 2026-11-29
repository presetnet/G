import test from "node:test";
import assert from "node:assert/strict";
import { readCardMarket, readCardInventory } from "../server/trix-card-inventory.js";

test("unlisted comparison requires the last cursor page, including older listings", async () => {
  const row = char => ({kind:"card",cardMint:char.repeat(32)});
  const cards = await readCardMarket(async path => path.includes("cursor=older")
    ? { items:[row("A"),row("B")],nextCursor:null }
    : { items:[row("A")],nextCursor:"older" });
  assert.equal(cards.length,2);
  await assert.rejects(readCardMarket(async () => ({items:[row("A")],nextCursor:"repeat"})));
  await assert.rejects(readCardMarket(async () => [row("A")]));
});

test("a recovered unlisted card is searchable by coin before the detail queue catches up", async () => {
  const mint = "DSQyGPyYQm2E6haykqvPFhhUUJ3WycqgW8fsGtvFV2iv";
  const inventory = await readCardInventory([], { entries:[[mint,"base"]] }, async () => null, async () => ({items:[]}));
  assert.equal(new Map(inventory.coins).get(mint).symbol, "UMPALUMPA");
  assert.equal(new Map(inventory.ripIds).get(mint), "3bd969ca-85ad-4e78-bbf7-70c4ec6ffeb1");
  assert.equal(inventory.listedMints.includes(mint), false);
});
