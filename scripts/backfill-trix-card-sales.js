import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { readCardMarket } from "../server/trix-card-inventory.js";
import { verifiedCards } from "../public/30k-verified-cards.js";

const checkpoint = process.argv[2];
if (!checkpoint) throw Error("Usage: node scripts/backfill-trix-card-sales.js <checkpoint.jsonl>");
const base = "https://www.trix.market";
const started = new Date().toISOString();
async function get(url) {
  const response = await fetch(url,{signal:AbortSignal.timeout(10000)});
  if (response.status === 404) return null;
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  return response.json();
}
const [snapshot,market] = await Promise.all([
  get("https://g-eight-psi.vercel.app/api/status"),
  readCardMarket(path => get(base+path)),
]);
const inventory = snapshot?.latest?.sources?.["trix.cardlistings"]?.inventory;
if (!Array.isArray(inventory?.entries) || !inventory.entries.length) throw Error("No mint inventory");
const mints = [...new Set([...inventory.entries.map(([mint]) => mint),...verifiedCards.map(card => card.mint)])];
const results = new Map();
try {
  const lines = readFileSync(checkpoint,"utf8").trim().split("\n").filter(Boolean);
  for (const line of lines) {
    const row = JSON.parse(line);
    if (row.card && Object.hasOwn(row.card,"artist") && Date.now()-Date.parse(row.checkedAt) < 6*3600000) results.set(row.mint,row);
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const remaining = mints.filter(mint => !results.has(mint));
let cursor = 0;
await Promise.all(Array.from({length:8},async () => {
  while (cursor < remaining.length) {
    const mint = remaining[cursor++];
    try {
      const d = await get(`${base}/api/mkt/rips/${encodeURIComponent(mint)}`);
      if (d && (d.cardMint !== mint || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(d.id || ""))) continue;
      const checkedAt = new Date().toISOString();
      const row = {mint,checkedAt,resolved:Boolean(d)};
      if (d) {
        row.card = {mint,ripId:d.id,tokenMint:d.meme?.tokenMint,symbol:d.meme?.coin?.symbol,tier:d.pack?.level,
          artist:d.meme?.creatorUsername || null,
          rarity:d.rarity,points:d.cardPoints,ownerIsShop:d.ownerIsShop,claimedAt:d.claimedAt,
          redeemedAt:d.redeemedAt,checked:Date.parse(checkedAt)};
      }
      appendFileSync(checkpoint,JSON.stringify(row)+"\n");
      results.set(mint,row);
    } catch {
      // Leave failed mints out of the checkpoint so the next pass retries them.
    }
  }
}));
const cards = new Map(verifiedCards.map(card => [card.mint,card]));
const listed = new Set(market.map(row => row.cardMint));
const checked = mints.map(mint => results.get(mint)).filter(Boolean);
for (const {card} of checked) if (card) cards.set(card.mint,card);
const audit = {started,finished:new Date().toISOString(),total:mints.length,checked:checked.length,
  resolved:checked.filter(row => row.resolved).length,claims:checked.filter(row => row.card?.claimedAt).length};
const catalog = [...cards.values()].map(card => ({...card,listed:listed.has(card.mint)}));
writeFileSync(new URL("../public/30k-verified-cards.js",import.meta.url),
  `// Public TRIX rip details matched to individual mints; market status is dated separately.\nexport const marketCheckedAt = ${JSON.stringify(started)};\nexport const catalogAudit = ${JSON.stringify(audit)};\nexport const verifiedCards = ${JSON.stringify(catalog,null,2)};\n`);
console.log(audit);
