import { metric } from "@vercel/functions";

const base = "https://www.trix.market/api/";
// Observed fit to the December shop board, not a published TRIX rule.
const comparisonStart = "2026-11-27T18:00:00Z";
const otherVoid = "Db3JFF56dFHDmSevwEt3ovjR3DQ7ShTRyRb1eA3kTRiX";
async function read(path) {
  const response = await fetch(base + path, {signal: AbortSignal.timeout(12000)});
  if (!response.ok) throw Error(`TRIX HTTP ${response.status}`);
  return response.json();
}

async function catalog() {
  const page = offset => read(`launches?limit=500&offset=${offset}&sort=marketCap`);
  const first = await page(0);
  if (!Number.isSafeInteger(first.total) || first.total < 1 || first.total > 10000) return [];
  const rest = await Promise.all(Array.from({length:Math.ceil(first.total/500)-1},(_,i) => page((i+1)*500)));
  const items = [first,...rest].flatMap(p => p.items);
  if (items.length !== first.total || new Set(items.map(x => x.id)).size !== first.total) return [];
  return items;
}

export function coinMint(coin, items) {
  const matches = items.filter(x => x.symbol === coin.symbol && x.name === coin.name);
  // Two VOID launches share the same name. Compare the tracked mint explicitly.
  if (coin.symbol === "VOID" && coin.name === "VOID") {
    return matches.find(x => x.mintAddress === "74nSAMYRsm3MZLqVXcoZoUFsjiqKZhAJCqttHVycTRiX")?.mintAddress ?? null;
  }
  const mint = matches.length === 1 ? matches[0].mintAddress : null;
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint || "") ? mint : null;
}

export function summarizeImages(records, mint, now) {
  if (!Array.isArray(records)) return null;
  const images = new Map();
  for (const row of records) {
    const at = Date.parse(row?.createdAt);
    if (!row?.id || row.tokenMint !== mint || row.hidden || row.modality !== "image" ||
        !Number.isFinite(at) || at > now) continue;
    const image = /^\/uploads\//.test(row.imageUrl) ? `https://www.trix.market${row.imageUrl}` : row.imageUrl;
    images.set(row.id,{at,post:row.postId,image,geoff:row.generator === "geoff"});
  }
  const sorted = [...images.values()].sort((a,b) => b.at-a.at);
  return {
    images:sorted.length, lastDay:sorted.filter(x => x.at > now-86400000).length,
    since:sorted.filter(x => x.at >= Date.parse(comparisonStart)).length,
    geoff:sorted.filter(x => x.geoff).length,
    oldest:sorted.at(-1)?.at ?? null,
    previews:sorted.filter(x => x.post && /^https:\/\//i.test(x.image)).slice(0,6),
  };
}

async function imageFeed(mint,now) {
  if (!mint) return null;
  return read(`meme-image/token/${mint}`).then(rows => summarizeImages(rows,mint,now)).catch(() => null);
}

export default async function handler(req,res) {
  if (req.method !== "GET") return res.status(405).end();
  const started = Date.now();
  let outcome = "error";
  try {
    const [shop,items] = await Promise.all([read("mkt/g"),catalog().catch(() => [])]);
    if (!Array.isArray(shop.topMemed) || !shop.topMemed.length) throw Error();
    const coins = await Promise.all(shop.topMemed.slice(0,5).map(async coin => {
      const {symbol,name,memes} = coin;
      if (!symbol || !name || !Number.isSafeInteger(memes) || memes < 0) throw Error();
      const mint = coinMint(coin,items);
      const secondMint = symbol === "VOID" && name === "VOID" && items.some(x =>
        x.symbol === symbol && x.name === name && x.mintAddress === otherVoid) ? otherVoid : null;
      const [feed,second] = await Promise.all([imageFeed(mint,started),imageFeed(secondMint,started)]);
      const comparison = feed && (!secondMint || second) ? feed.since + (second?.since ?? 0) : null;
      return {symbol,name,memes,mint,feed,comparison,secondMint,secondCount:second?.since ?? null};
    }));
    outcome = coins.every(c => c.comparison != null) ? "success" : "partial";
    res.setHeader("Cache-Control", `public, s-maxage=${outcome === "success" ? 300 : 30}`);
    return res.json({checkedAt:new Date(started).toISOString(),comparisonStart,coins});
  } catch {
    return res.status(502).json({error:"TRIX shop ranking unavailable."});
  } finally {
    metric("trix.art_checks",1,{outcome});
    metric("trix.art_check_ms",Date.now()-started,{outcome});
  }
}
