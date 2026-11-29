// Read up to eight dated gt-live snapshots. Re-running an earlier date is safe:
// only new mint/rip pairs confirmed by TRIX are appended to the recovery files.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { readCardMarket } from "../server/trix-card-inventory.js";
import { verifiedCards } from "../public/30k-verified-cards.js";

const dates = process.argv.slice(2);
if (!dates.length || dates.length > 8 || dates.some(d => !Number.isFinite(Date.parse(d)) || !d.endsWith("Z"))) {
  throw Error("Usage: node scripts/recover-card-rips.js <UTC timestamp ending in Z> [up to eight timestamps]");
}
const root = "repos/goldennftplatform-svg/gt";
function github(route, raw = false) {
  return JSON.parse(execFileSync("gh", ["api", `${root}/${route}`, ...(raw ? ["-H","Accept: application/vnd.github.raw+json"] : [])],
    { maxBuffer:80_000_000, timeout:45_000 }));
}
async function json(url) {
  const response = await fetch(url,{signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw Error(`HTTP ${response.status}: ${url}`);
  return response.json();
}
const endpoint = "https://www.trix.market";
const source = (await json("https://g-eight-psi.vercel.app/api/status")).latest.sources["trix.cardlistings"];
const mints = new Set(source.inventory.entries.map(([mint]) => mint));
const listed = new Set((await readCardMarket(path => json(endpoint+path))).map(row => row.cardMint));
const marketAt = new Date().toISOString();
const file = new URL("../server/trix-recovered-card-rips.json",import.meta.url);
const ledger = JSON.parse(readFileSync(file,"utf8"));
const resolved = new Set(verifiedCards.map(c => c.mint));
const candidates = new Map();
for (const date of dates) {
  const [commit] = github(`commits?sha=gt-live&per_page=1&until=${encodeURIComponent(date)}`);
  if (!commit) continue;
  const snapshot = github(`contents/shared.json?ref=${commit.sha}`,true);
  const s = snapshot.latest?.sources?.["trix.cardlistings"];
  const pairs = [...(s?.inventory?.ripIds || []), ...(s?.inventory?.pending || []),
    ...(s?.inventory?.facts || []).map(([mint,f]) => [mint,f.ripId]),
    ...[...(s?.listings || []),...(s?.geoffCards || [])].map(c => [c.mint,c.ripId])];
  for (const [mint,id] of pairs) {
    if (mints.has(mint) && !listed.has(mint) && !resolved.has(mint) && id) candidates.set(id,{mint,sha:commit.sha});
  }
}
let added = 0;
const cards = verifiedCards.map(c => ({...c, listed:listed.has(c.mint)}));
for (const [id,{mint,sha}] of candidates) {
  if (added >= 32) break;
  if (resolved.has(mint)) continue;
  const detail = await json(`${endpoint}/api/mkt/rips/${encodeURIComponent(id)}`);
  if (detail.id !== id || detail.cardMint !== mint) continue;
  const image = await fetch(`${endpoint}/api/mkt/cards/${encodeURIComponent(id)}.webp`,{method:"HEAD",signal:AbortSignal.timeout(10000)});
  if (!image.ok || !image.headers.get("content-type")?.startsWith("image/")) continue;
  const checked = Date.now();
  const pair = {mint,ripId:id,tokenMint:detail.meme?.tokenMint,symbol:detail.meme?.coin?.symbol,tier:detail.pack?.level};
  if (!ledger.links.some(c => c.mint === mint && c.ripId === id)) ledger.links.push({...pair,source:"Archived TRIX snapshot + mint-matched TRIX rip",snapshotCommit:sha,verifiedAt:new Date(checked).toISOString()});
  cards.push({...pair,rarity:detail.rarity,points:detail.cardPoints,ownerIsShop:detail.ownerIsShop,claimedAt:detail.claimedAt,redeemedAt:detail.redeemedAt,checked,listed:false});
  resolved.add(mint);
  added++;
}
if (added) {
  writeFileSync(file, JSON.stringify(ledger,null,2)+"\n");
  writeFileSync(new URL("../public/30k-verified-cards.js",import.meta.url),
    `// Public TRIX rip details matched to individual mints; market status is dated separately.\nexport const marketCheckedAt = "${marketAt}";\nexport const verifiedCards = ${JSON.stringify(cards,null,2)};\n`);
}
console.log(`${dates.length} archive cutoffs; ${added} newly verified; ${cards.filter(c => !c.listed).length} verified unlisted as of ${marketAt}`);
