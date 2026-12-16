import test from "node:test";
import assert from "node:assert/strict";
import { coinMint, summarizeImages } from "../api/top-memed.js";
import { mergeTrixGeoffHistory, trackTopMemers } from "../server/sniffer.js";

const now = Date.parse("2026-12-15T12:00:00Z");
const mint = "393hvaznatMETgsCn6pzzvVBFresjF1CEiYCQDdrTRiX";
const image = {id:"a",userId:"artist",tokenMint:mint,modality:"image",generator:"geoff",
  imageUrl:"/uploads/art.png",postId:"p",createdAt:new Date(now-1000).toISOString()};

test("coin feed counts distinct public generations at the exact mint, separate from post and provider counts", () => {
  const result = summarizeImages([image,image,{...image,id:"hidden",hidden:true},
    {...image,id:"wrong",tokenMint:"other"},{...image,id:"future",createdAt:new Date(now+1).toISOString()},
    {...image,id:"old",generator:"gemini",postId:null,createdAt:new Date(now-86400000).toISOString()}],mint,now);
  assert.deepEqual([result.images,result.lastDay,result.geoff],[2,1,1]);
  assert.equal(result.previews.length,1);
  assert.equal(result.previews[0].image,"https://www.trix.market/uploads/art.png");
  assert.equal(summarizeImages({},mint,now),null);
  const boundary = ["2026-11-27T17:59:59Z","2026-11-27T18:00:00Z"].map((createdAt,i) => ({...image,id:`row${i}`,createdAt}));
  assert.equal(summarizeImages(boundary,mint,now).since,1);
});

test("matching a ticker alone cannot select a coin", () => {
  const coin = {symbol:"COPE",name:"Copeman"};
  const items = [{...coin,mintAddress:mint},{...coin,name:"COPE HARDER",mintAddress:"1".repeat(32)}];
  assert.equal(coinMint(coin,items),mint);
  assert.equal(coinMint(coin,[...items,{...coin,mintAddress:"2".repeat(32)}]),null);
});

test("creator sample retains provider labels and payment candidates survive a full labeled gallery", async () => {
  const sample = await trackTopMemers([image],null,async () => null,now);
  const next = await trackTopMemers([],sample,async () => null,now);
  assert.equal(next.entries[0][6],"geoff");
  const history = mergeTrixGeoffHistory({records:[{...image,inferred:true}]},
    {records:Array.from({length:2001},(_,i) => ({id:`new-${i}`,createdAt:new Date(now).toISOString()}))});
  assert.equal(history.records.length,2001);
  assert.equal(history.records.at(-1).id,"a");
});
