import { SOLANA_RPC_URL } from "../server/wallet-assets.js";
import { parseShopPayouts } from "../server/pack-flow.js";

function solAmount(value) {
  return value != null && /^\d+(?:\.\d+)?$/.test(String(value)) ? String(value) : null;
}

export default async function profileSales(req, res) {
  const name = String(req.query?.profile || "").trim().replace(/^@/, "");
  if (req.method !== "GET") return res.status(405).json({error:"Use GET."});
  if (!name || name.length > 100 || /[/\\?#\x00-\x1f]/.test(name) || /^\.+$/.test(name)) {
    return res.status(400).json({error:"Enter a TRIX username or wallet."});
  }
  try {
    const response = await fetch(`https://www.trix.market/api/profile/${encodeURIComponent(name)}`, {
      signal:AbortSignal.timeout(8000),
    });
    if (response.status === 404) return res.status(404).json({error:"Profile not found."});
    if (!response.ok) throw Error();
    const profile = await response.json();
    if (!profile.username) throw Error();
    const sales = profile.cardSales;
    const payoutScan = req.query?.receipts === "1" && profile.walletAddress
      ? await walletPayouts(profile.walletAddress).catch(() => ({rows:[],complete:false})) : undefined;
    res.setHeader("Cache-Control","public, s-maxage=60");
    return res.json({username:profile.username, wallet:profile.walletAddress || null,
      cards:Number.isSafeInteger(sales?.cards) && sales.cards >= 0 ? sales.cards : null,
      totalSol:solAmount(sales?.totalSol),
      creatorFeesSol:solAmount(profile.totalCreatorFees),
      artworkSol:solAmount(profile.artworkRevenue?.totalSol),
      artworkBuybackSol:solAmount(profile.artworkRevenue?.totalBuyback),
      artworkVoidSol:solAmount(profile.artworkRevenue?.totalVoid),
      payoutScan,checkedAt:new Date().toISOString()});
  } catch {
    return res.status(502).json({error:"TRIX profile unavailable. Try again."});
  }
}

async function walletPayouts(wallet) {
  const end = Math.floor(Date.now()/1000);
  const rows = new Map();
  let cursor;
  for (let page = 0; page < 3; page++) {
    const options = {encoding:"jsonParsed",transactionDetails:"full",limit:100,commitment:"finalized",maxSupportedTransactionVersion:1,
      filters:{blockTime:{gte:end-120*3600,lte:end},status:"succeeded"},...(cursor ? {paginationToken:cursor} : {})};
    try {
      const r = await fetch(SOLANA_RPC_URL.trim(),{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"getTransactionsForAddress",params:[wallet,options]}),signal:AbortSignal.timeout(8000)});
      if (!r.ok) break;
      const {result} = await r.json();
      if (!Array.isArray(result?.data)) break;
      for (const p of result.data.flatMap(parseShopPayouts)) if (p.seller === wallet) rows.set(`${p.signature}:${p.index}`,p);
      if (!result.paginationToken) return {rows:[...rows.values()],complete:true};
      if (cursor === result.paginationToken) break;
      cursor = result.paginationToken;
    } catch { break; }
  }
  return {rows:[...rows.values()],complete:false};
}
