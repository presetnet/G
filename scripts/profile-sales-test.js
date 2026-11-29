import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/profile-sales.js";
import { PACK_PROGRAM, SHOP_VAULT } from "../server/pack-flow.js";

test("an exact profile lookup finds wallet payouts missing from the snapshot and retains partial pages", async t => {
  const wallet = "A".repeat(32);
  const accounts = Array(10).fill("");
  accounts[3] = SHOP_VAULT;
  accounts[8] = wallet;
  const tx = {blockTime:Math.floor(Date.now()/1000),transaction:{signatures:["receipt"],message:{instructions:[
    {programId:PACK_PROGRAM,data:"aqyWW67znve",accounts}]}},meta:{logMessages:["Program log: Instruction: ShopBuyShared"],
    innerInstructions:[{index:0,instructions:[{program:"system",parsed:{type:"transfer",info:{source:SHOP_VAULT,destination:wallet,lamports:1234}}}]}]}};
  let failSecondPage = false;
  t.mock.method(globalThis,"fetch",async (url,options) => {
    if (url.startsWith("https://www.trix.market/api/profile/")) return Response.json({username:"Preset",walletAddress:wallet,
      artworkRevenue:{totalSol:"1.462500000",totalBuyback:"2.730000000",totalVoid:"0.000000000"},
      cardSales:{totalSol:"20.935731698",cards:1012},totalCreatorFees:25.902920264});
    const [address,query] = JSON.parse(options.body).params;
    assert.equal(address,wallet);
    assert.equal(query.maxSupportedTransactionVersion,1);
    if (query.paginationToken && failSecondPage) throw Error("RPC unavailable");
    return Response.json({result:query.paginationToken ? {data:[]} : {data:[tx,tx],paginationToken:"next"}});
  });
  for (const complete of [true,false]) {
    failSecondPage = !complete;
    const result = await handler({method:"GET",query:{profile:"Preset",receipts:"1"}},{setHeader(){},json:value => value});
    assert.equal(result.payoutScan.complete,complete);
    assert.deepEqual(result.payoutScan.rows.map(p => p.signature),["receipt"]);
    assert.equal(result.artworkSol,"1.462500000");
    assert.equal(result.artworkBuybackSol,"2.730000000");
    assert.equal(result.artworkVoidSol,"0.000000000");
    assert.equal(result.totalSol,"20.935731698");
    assert.equal(result.creatorFeesSol,"25.902920264");
  }
});
