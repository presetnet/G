import test from "node:test";
import assert from "node:assert/strict";
import { readCardMarket, readCardInventory, readMintProgram, matchClaimPayout } from "../server/trix-card-inventory.js";
import { PACK_PROGRAM, SHOP_VAULT } from "../server/pack-flow.js";

test("mint backfill keeps earlier pages and retries the exact cursor after an RPC failure", async () => {
  const prior = {start:100,end:200,cursor:"previous"};
  const cursors = [];
  const pass = await readMintProgram(async (_method,[,options]) => {
    cursors.push(options.paginationToken);
    if (options.paginationToken === "second") throw Error("RPC unavailable");
    return {data:[],paginationToken:"second"};
  },prior,Date.now());
  assert.deepEqual(cursors,["previous","second"]);
  assert.equal(pass.state.cursor,"second");
  const resumed = await readMintProgram(async (_method,[,options]) => {
    assert.equal(options.paginationToken,"second");
    assert.deepEqual(options.filters.blockTime,{gte:100,lte:200});
    return {data:[]};
  },pass.state,Date.now());
  assert.deepEqual(resumed.state,{through:200});
});

test("mint-program history discovers a shop card omitted by the collection index", async () => {
  const mint = "A".repeat(32);
  const id = "5f619da4-c5c0-4a46-b283-1666de4b2ef8";
  const program = "4DxSKmtCWaw9LxZL5t9cBHdkNTekNXgnx6qapD6bfcTv";
  const collection = "AtepVKUtuS7ecWr4GLqGJEzJmBZMFXihqjpoSSfABxTJ";
  const tx = {transaction:{message:{instructions:[{programId:program}]}},meta:{
    logMessages:[`Program log: NFT ${mint} verified as a member of collection ${collection}`],
    postTokenBalances:[{mint,uiTokenAmount:{amount:"1"}}],
  }};
  const rpc = async (method,[address]) => method === "getTransactionsForAddress" && address === program
    ? {data:[tx],paginationToken:"next"} : {items:[]};
  const result = await readCardInventory([],null,async key => ({id,cardMint:key,ownerIsShop:true}),rpc);
  assert.equal(new Map(result.ripIds).get(mint),id);
  assert.equal(new Map(result.facts).get(mint).ownerIsShop,true);
  assert.equal(result.mintScan.cursor,"next");
});

test("unidentified Solana mints are queried directly and resume in bounded batches", async () => {
  const mints = Array.from({length:9},(_,i) => "A".repeat(31)+String(i+1));
  const id = "e5dddeb4-9e8b-436c-9b09-d5b3c13eae08";
  const rpc = async () => ({items:[]});
  const detail = async mint => ({id:id.slice(0,-1)+mint.at(-1),cardMint:mint});
  const first = await readCardInventory([], {entries:mints.map(mint => [mint,"unknown"])},detail,rpc);
  assert.equal(first.mintCursor,8);
  assert.equal(first.ripIds.length,8);
  const second = await readCardInventory([],first,detail,rpc);
  assert.deepEqual(second.ripIds.at(-1),[mints[8],id.slice(0,-1)+"9"]);
});

test("a retained unlisted rip is checked even when the old detail queue omitted it", async () => {
  const mint = "Z".repeat(32), ripId = "retained-rip", claimedAt = "2026-11-26T22:41:47Z";
  const prior = {entries:[[mint,"base"]],ripIds:[[mint,ripId]],pending:[]};
  const inventory = await readCardInventory([],prior,async id => ({id,cardMint:mint,claimedAt}),async () => ({items:[]}));
  assert.equal(new Map(inventory.facts).get(mint).claimedAt,claimedAt);
  assert.deepEqual(inventory.pending,[]);
});

test("a claim needs a complete window with one payout to the mint recipient in the claim second", async () => {
  const mint = "M".repeat(32), wallet = "seller", claimedAt = "2026-11-26T22:41:47.191Z";
  const second = Math.floor(Date.parse(claimedAt)/1000);
  const issuance = {blockTime:second-900,transaction:{signatures:["mintTx"],message:{accountKeys:[{pubkey:"ata"}],
    instructions:[{program:"spl-token",parsed:{type:"mintTo",info:{account:"ata",amount:"1",mint}}}]}},
    meta:{postTokenBalances:[{mint,owner:wallet,accountIndex:0,uiTokenAmount:{amount:"1"}}]}};
  const accounts = Array(10).fill("");
  accounts[3] = SHOP_VAULT;
  accounts[8] = wallet;
  const payout = {blockTime:second,transaction:{signatures:["sale"],message:{instructions:[{programId:PACK_PROGRAM,data:"aqyWW67znve",accounts}]}},
    meta:{logMessages:["Program log: Instruction: ShopBuyShared"],innerInstructions:[{index:0,instructions:[{program:"system",
      parsed:{type:"transfer",info:{source:SHOP_VAULT,destination:wallet,lamports:123}}}]}]}};
  const tail = {data:[]};
  const rpc = async (_, [address,options]) => address === mint ? {data:[issuance]} :
    options.paginationToken ? tail : {data:[payout],paginationToken:"next"};
  assert.equal((await matchClaimPayout(mint,claimedAt,rpc)).mintSignature,"mintTx");
  tail.data.push({...payout,blockTime:second+1});
  assert.equal(await matchClaimPayout(mint,claimedAt,rpc),null);
  tail.data = [];
  tail.paginationToken = "more";
  assert.equal(await matchClaimPayout(mint,claimedAt,rpc),null);
});

test("collection pages recover public card URLs only when TRIX confirms the indexed mint", async () => {
  const mint = "A".repeat(32), other = "B".repeat(32), id = "e5dddeb4-9e8b-436c-9b09-d5b3c13eae08";
  const items = [mint,other].map(idMint => ({id:idMint,content:{links:{external_url:`https://www.trix.market/shop/c/${id}`}}}));
  const inventory = await readCardInventory([],null,async () => ({id,cardMint:mint,claimedAt:"2026-11-26T22:41:47Z"}),async () => ({items}));
  assert.deepEqual(inventory.ripIds,[[mint,id]]);
  assert.equal(new Map(inventory.facts).get(mint).claimedAt,"2026-11-26T22:41:47Z");
  assert.ok(!new Map(inventory.facts).has(other));
});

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

test("a listing observed once retains its identity, last ask and detail retry after disappearing", async () => {
  const mint = "B".repeat(32), tokenMint = "C".repeat(32), ripId = "example-rip";
  const rpc = async () => ({items:[]});
  const before = await readCardInventory([{mint,tokenMint,ripId,coinSymbol:"COPE",ask:1.25}],null,async () => null,rpc,1000);
  const after = await readCardInventory([],before,async () => ({cardMint:mint,id:ripId,cardPoints:0,pack:{level:"base"}}),rpc,2000);
  assert.deepEqual(after.listedMints,[]);
  assert.deepEqual(new Map(after.listingHistory).get(mint),{firstSeen:1000,lastSeen:1000,lastAsk:1.25});
  assert.equal(new Map(after.ripIds).get(mint),ripId);
  assert.equal(new Map(after.coins).get(mint).symbol,"COPE");
  assert.equal(new Map(after.facts).get(mint).points,0);
  assert.deepEqual(after.asks,[]);
});
