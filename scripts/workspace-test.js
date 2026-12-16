import test from "node:test";
import assert from "node:assert/strict";
import { computeView, docsView, imageActivity, sourceCondition } from "../public/workspace.js";

test("horsepower distinguishes current zero, restricted and delayed hardware", () => {
  const network = {source:"stacknet.network",ok:true,checkedAt:new Date().toISOString(),totalGpus:0};
  const view = changes => computeView({"stacknet.network":{...network,...changes}}).lead;
  assert.match(view({}),/0 GPUs/);
  assert.match(view({status:401,totalGpus:7}),/Hardware access required/);
  assert.match(view({checkedAt:new Date(Date.now()-240000).toISOString()}),/Hardware unknown/);
});
import { mediaSnapshot } from "../public/media-desk.js";
import { mediaTools, sampleImageTiming } from "../server/sniffer.js";

test("image timing samples original files only, reuses headers and excludes stale or inferred rows", async () => {
  const now = Date.now();
  const records = [10,30,90,100,110,120,130].map((seconds,i) => {
    const id = `cd4ba740-ca96-4129-a1bc-b43f2117d2d${i}`;
    return {id,createdAt:new Date(now-seconds*1000).toISOString(),inferred:i===3,
      imageUrl:`https://trix-are-for-kids.atl1.cdn.digitaloceanspaces.com/trix/generated/${id}/original.png`};
  });
  records[4].imageUrl = "https://example.com/other.png";
  records[5].createdAt = "2020-01-01";
  let calls = 0;
  const request = async url => {
    calls++;
    if (url.endsWith("6/original.png")) throw Error("offline");
    return {ok:true,headers:new Headers({"last-modified":new Date(now-1000).toISOString()})};
  };
  const imageTiming = await sampleImageTiming(records,null,now,request);
  const source = {source:"trix.geoff",records,imageTiming,ok:true,checkedAt:new Date(now).toISOString()};
  await sampleImageTiming([],source,now+60000,request);
  assert.equal(calls,4);
  assert.deepEqual(imageActivity(source,now),{count:5,timed:3,median:"29.0s",p90:"89.0s"});
  assert.equal(imageActivity(source,now+240000),null);
});

test("media counts use named capabilities only and preserve the required inputs", () => {
  const row = id => `<tr><td><code>${id}</code></td><td>Render &amp; edit</td><td>video_url</td></tr>`;
  const table = `<table><tr><th>Tool</th><th>Capability</th></tr>${row("auto")}${row("clip")}${row("clip")}</table>`;
  const modes = `<table><tr><th>Mode</th><th>Inputs</th></tr>${row("extend")}</table>`;
  assert.deepEqual(mediaTools(modes+table),[{id:"clip",description:"Render & edit",inputs:"video_url"}]);
  assert.equal(mediaTools(modes),null);
});

test("media overview withholds partial totals and deduplicates archived changes", () => {
  const now = Date.now();
  const at = new Date(now-1000).toISOString();
  const docs = {ok:true,checkedAt:at,pages:[{id:"api-music",ok:true,tools:[{id:"v10.5"}]}]};
  const event = {id:"d1",at,kind:"docs"};
  const {cards} = mediaSnapshot(docs,[event,event,{...event,id:"old",at:"2020-01-01"}],now);
  assert.equal(cards[0].count,null);
  assert.equal(cards.find(c=>c.key==="music").count,1);
  assert.equal(cards.find(c=>c.key==="docs").bins.at(-1),1);
  assert.equal(mediaSnapshot(docs,[],now+86400000).cards[0].tools.length,0);
});

test("source health distinguishes restricted routes and transient failures", () => {
  assert.equal(sourceCondition({ status: 401 }), "Access required");
  assert.equal(sourceCondition({ status: 404 }), "Route unavailable");
  assert.equal(sourceCondition({ status: 429 }), "Rate limited");
  assert.equal(sourceCondition({ status: 0, reason: "This operation was aborted" }), "Timed out");
  assert.equal(sourceCondition(null), "Not observed");
});

test("docs drilldown withholds stale content and limits changes to observed history", () => {
  const checkedAt = new Date().toISOString();
  const docs = { ok: true, checkedAt, publishedModelLayers: ["magma", "magma-2.1"], pages: [
    { id: "models", path: "/introduction/models", ok: true },
    { id: "files", path: "/api-reference/file/upload", ok: false, status: 404 },
  ] };
  const catalog = { ok: true, checkedAt, models: [{ id: "magma" }] };
  const events = [{ kind: "docs", at: checkedAt }, { kind: "docs", at: "2020-01-01" }, { kind: "version", at: checkedAt }];
  const view = docsView(docs, catalog, events);
  assert.equal(view.available, true);
  assert.equal(view.failures.length, 1);
  assert.equal(view.changes.length, 1);
  assert.deepEqual(view.missingFromCatalog, ["magma-2.1"]);
  assert.deepEqual(docsView(docs, { ...catalog, ok: false }).missingFromCatalog, [], "failed catalog cannot establish a missing model");
  const expired = docsView({ ...docs, checkedAt: "2020-01-01" }, catalog);
  assert.equal(expired.available, false);
  assert.deepEqual(expired.pages, []);
  assert.deepEqual(expired.docsModels, []);
});
