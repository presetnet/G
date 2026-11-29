import test from "node:test";
import assert from "node:assert/strict";
import { readCardMarket } from "../server/trix-card-inventory.js";

test("unlisted comparison requires the last cursor page, including older listings", async () => {
  const row = char => ({kind:"card",cardMint:char.repeat(32)});
  const cards = await readCardMarket(async path => path.includes("cursor=older")
    ? { items:[row("A"),row("B")],nextCursor:null }
    : { items:[row("A")],nextCursor:"older" });
  assert.equal(cards.length,2);
  await assert.rejects(readCardMarket(async () => ({items:[row("A")],nextCursor:"repeat"})));
  await assert.rejects(readCardMarket(async () => [row("A")]));
});
