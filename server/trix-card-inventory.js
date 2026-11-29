import { readFileSync } from "node:fs";
import { verifiedCards } from "../public/30k-verified-cards.js";
import { parseShopPayouts, SHOP_VAULT } from "./pack-flow.js";

const recovered = JSON.parse(readFileSync(new URL("./trix-recovered-card-rips.json", import.meta.url), "utf8")).links;
const collection = "AtepVKUtuS7ecWr4GLqGJEzJmBZMFXihqjpoSSfABxTJ";
const mintPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const tiers = ["base", "hype", "viral", "grail"];
const generationArt = /^https:\/\/[^/]+\/trix\/generated\/[^/]+\/original\.(?:png|webp|jpe?g)$/i;
const mintProgram = "4DxSKmtCWaw9LxZL5t9cBHdkNTekNXgnx6qapD6bfcTv";
const fiveDays = 5 * 86400;
const collectionVerification = new RegExp(`^Program log: NFT ([1-9A-HJ-NP-Za-km-z]{32,44}) verified as a member of collection ${collection}$`);

export async function readMintProgram(rpc,previous,now) {
  // Leave finalization time before closing a block-time range.
  const end = previous?.end ?? Math.floor(now/1000)-45;
  const start = previous?.start ?? previous?.through ?? end-fiveDays;
  if (start >= end) return {mints:[],state:previous};
  let cursor = previous?.cursor;
  let state = previous;
  const mints = new Set();
  const deadline = Date.now()+5000;
  try {
    for (let page = 0; page < 4; page++) {
      const result = await rpc("getTransactionsForAddress",[mintProgram,{
        transactionDetails:"full",commitment:"finalized",sortOrder:"asc",encoding:"jsonParsed",maxSupportedTransactionVersion:1,
        limit:100,filters:{status:"succeeded",blockTime:{gte:start,lte:end}},
        ...(cursor ? {paginationToken:cursor} : {}),
      }],{timeoutMs:Math.max(500,deadline-Date.now())});
      if (!Array.isArray(result?.data) || (cursor && result.paginationToken === cursor) ||
          result.data.some(tx => !tx?.meta || !tx.transaction?.message)) throw Error("Incomplete mint program page");
      for (const tx of result.data) {
        if (tx.meta.err || !tx.transaction.message.instructions?.some(ix => ix.programId === mintProgram)) continue;
        for (const line of tx.meta.logMessages || []) {
          const mint = collectionVerification.exec(line)?.[1];
          if (mint && tx.meta.postTokenBalances?.some(balance => balance.mint === mint && balance.uiTokenAmount?.amount === "1")) mints.add(mint);
        }
      }
      cursor = result.paginationToken;
      state = cursor ? {start,end,cursor,through:previous?.through} : {through:end};
      if (!cursor || Date.now() >= deadline) break;
    }
  } catch {
    // Preserve successfully processed pages if a later page needs retrying.
  }
  return {mints,state};
}

// Corroboration, not a mint identifier encoded in the payout instruction.
export async function matchClaimPayout(mint,claimedAt,rpc) {
  const second = Math.floor(Date.parse(claimedAt)/1000);
  if (!Number.isFinite(second)) return null;
  const options = {transactionDetails:"full", commitment:"finalized", encoding:"jsonParsed",maxSupportedTransactionVersion:1};
  const windowOptions = {...options,limit:100,filters:{status:"succeeded",blockTime:{gte:second-12,lte:second+12}}};
  const [issuance,first] = await Promise.all([
    rpc("getTransactionsForAddress",[mint,{...options,sortOrder:"asc",limit:10,filters:{status:"succeeded"}}],{timeoutMs:6000}),
    rpc("getTransactionsForAddress",[SHOP_VAULT,windowOptions],{timeoutMs:6000}),
  ]);
  if (!Array.isArray(issuance?.data) || !Array.isArray(first?.data)) return null;
  const transactions = [...first.data];
  if (first.paginationToken) {
    const next = await rpc("getTransactionsForAddress",[SHOP_VAULT,{...windowOptions,paginationToken:first.paginationToken}],{timeoutMs:6000});
    if (!Array.isArray(next?.data) || next.paginationToken) return null;
    transactions.push(...next.data);
  }
  const owners = [];
  for (const tx of issuance.data) {
    if (!tx.meta || tx.meta.err || !Number.isFinite(tx.blockTime) || tx.blockTime > second) continue;
    const message = tx.transaction?.message;
    const instructions = [...(message?.instructions || []),...(tx.meta.innerInstructions || []).flatMap(g => g.instructions)];
    for (const ix of instructions) {
      const info = ix.parsed?.info;
      if (ix.program !== "spl-token" || ix.parsed?.type !== "mintTo" || info.mint !== mint || info.amount !== "1") continue;
      const balance = tx.meta.postTokenBalances?.find(b => b.mint === mint && b.uiTokenAmount?.amount === "1" &&
        message.accountKeys[b.accountIndex]?.pubkey === info.account);
      if (balance?.owner) owners.push({wallet:balance.owner,mintSignature:tx.transaction.signatures[0]});
    }
  }
  if (owners.length !== 1) return null;
  const payouts = transactions.flatMap(parseShopPayouts).filter(p => p.seller === owners[0].wallet);
  if (payouts.length !== 1 || Date.parse(payouts[0].at) !== second*1000) return null;
  return {...payouts[0],mintSignature:owners[0].mintSignature};
}

// The legacy array contains only the first 200 mixed market items. Never
// classify absent mints unless the card-specific cursor has been exhausted.
export async function readCardMarket(getPage) {
  const byMint = new Map();
  const cursors = new Set();
  let cursor = "";
  for (let page = 0; page < 12; page++) {
    const params = new URLSearchParams({ kind: "card", limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const body = await getPage(`/api/market?${params}`);
    if (!Array.isArray(body?.items) || !Object.hasOwn(body,"nextCursor")) throw Error("Incomplete card market page");
    for (const row of body.items) {
      if (row?.kind !== "card" || !mintPattern.test(row.cardMint || "")) throw Error("Invalid card market record");
      byMint.set(row.cardMint,row);
    }
    if (body.nextCursor === null) return [...byMint.values()];
    cursor = body.nextCursor;
    if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  throw Error("Card market scan incomplete");
}

// The ledger records observed cards, not guaranteed outstanding supply. A
// missing listing is not a sale, burn, or change of ownership.
export async function readCardInventory(cards, previous, detail, rpc, now = Date.now(), historicalRips = []) {
  const known = new Map(previous?.entries || []);
  const pending = new Map(previous?.pending || []);
  const art = new Map(previous?.art || []);
  const facts = new Map(previous?.facts || []);
  const ripIds = new Map(previous?.ripIds || []);
  const asks = new Map();
  const listingHistory = new Map(previous?.listingHistory || []);
  const coins = new Map(previous?.coins || []);
  function recordCoin(mint, tokenMint, symbol) {
    if (!mintPattern.test(tokenMint || "") && !/^0x[\da-fA-F]{40}$/.test(tokenMint || "")) return;
    const prior = coins.get(mint);
    coins.set(mint, { tokenMint, symbol: typeof symbol === "string" && symbol.trim() ? symbol.trim() : prior?.tokenMint === tokenMint ? prior.symbol : null });
  }
  const rarities = new Map(previous?.rarities || []);
  const listed = new Set();
  for (const {mint,ripId,tokenMint,symbol} of [...recovered,...historicalRips]) {
    if (!known.has(mint) || !ripId) continue;
    ripIds.set(mint,ripId);
    if (!coins.has(mint)) recordCoin(mint,tokenMint,symbol);
    if (!facts.has(mint)) pending.set(mint,ripId);
  }
  for (const card of cards) {
    if (!mintPattern.test(card.mint || "")) continue;
    listed.add(card.mint);
    const prior = listingHistory.get(card.mint);
    listingHistory.set(card.mint, {
      firstSeen: prior?.firstSeen ?? now, lastSeen: now,
      lastAsk: Number.isFinite(card.ask) && card.ask >= 0 ? card.ask : null,
    });
    if (card.ripId) ripIds.set(card.mint,card.ripId);
    recordCoin(card.mint, card.tokenMint, card.coinSymbol);
    if (typeof card.rarity === "string" && card.rarity) rarities.set(card.mint,card.rarity);
    if (Number.isFinite(card.ask) && card.ask >= 0) asks.set(card.mint, card.ask);
    if (!known.has(card.mint)) known.set(card.mint, "unknown");
    // Use mint-bound card art, never the collection's shared mystery wrapper.
    if (generationArt.test(card.imageUrl || "")) {
      art.set(card.mint, card.imageUrl);
    }
    if (card.ripId && (!facts.has(card.mint) || now - facts.get(card.mint).checked >= 3600000)) pending.set(card.mint, card.ripId);
  }
  // Retained IDs include cards no longer present in the listing response.
  // Backfill old snapshots whose pending queue did not include those cards.
  for (const [mint,ripId] of ripIds) {
    const fact = facts.get(mint);
    if (ripId && (!fact || fact.ripId !== ripId) && !pending.has(mint)) pending.set(mint,ripId);
  }
  // Refresh verified cards too: a shop claim can appear after delisting.
  for (const [mint, value] of facts) {
    if (now - value.checked >= 3600000 && !pending.has(mint)) pending.set(mint, value.ripId);
  }
  // TRIX accepts the Solana mint in its public rip-detail route. Work through
  // the retained mint list across ticks, including cards never seen listed.
  let mintCursor = previous?.mintCursor || 0;
  const mintScan = await readMintProgram(rpc,previous?.mintScan,now);
  for (const mint of mintScan.mints) if (!known.has(mint)) known.set(mint,"unknown");
  let page = previous?.page || 1;
  let scannedAt = previous?.scannedAt || null;
  let indexAvailable = previous?.indexAvailable ?? false;
  if (!scannedAt || now - Date.parse(scannedAt) >= 60000) {
    scannedAt = new Date(now).toISOString();
    try {
      const result = await rpc("getAssetsByGroup", { groupKey: "collection", groupValue: collection, page, limit: 250 });
      if (!Array.isArray(result?.items)) throw Error("Collection index unavailable");
      for (const item of result.items) {
        if (item.burnt || !mintPattern.test(item.id)) continue;
        if (!known.has(item.id)) known.set(item.id, "unknown");
        // Some indexed assets expose their public card URL. Generic collection
        // metadata is not a card ID; verify every candidate against its mint.
        if (!ripIds.has(item.id) && !pending.has(item.id)) {
          const urls = [item.content?.links?.external_url,item.content?.json_uri,item.content?.links?.image];
          for (const url of urls) {
            const match = /^https:\/\/(?:www\.)?trix\.market\/(?:shop\/c\/|api\/mkt\/rips\/|api\/mkt\/cards\/)([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:\.webp)?(?:[?#].*)?$/i.exec(url || "");
            if (match) { pending.set(item.id,match[1]); break; }
          }
        }
        const image = item.content?.links?.image;
        if (!art.has(item.id) && generationArt.test(image || "")) art.set(item.id, image);
      }
      page = result.items.length === 250 ? page + 1 : 1;
      indexAvailable = true;
    } catch { indexAvailable = false; }
  }
  const mintEntries = [...known.keys()];
  if (mintCursor >= mintEntries.length) mintCursor = 0;
  const mintLookups = [];
  while (mintCursor < mintEntries.length && mintLookups.length < 8) {
    const mint = mintEntries[mintCursor++];
    if (!ripIds.has(mint) && !pending.has(mint)) mintLookups.push([mint,mint]);
  }
  async function checkDetail([mint,id]) {
    pending.delete(mint);
    try {
      const row = await detail(id);
      if (row?.cardMint === mint && (id === mint ? /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(row.id || "") : row.id === id)) {
        ripIds.set(mint,row.id);
        recordCoin(mint, row.meme?.tokenMint, row.meme?.coin?.symbol);
        if (row.meme?.id && /^https:\/\//i.test(row.meme.imageUrl || "") && !/preorder-mystery/i.test(row.meme.imageUrl)) {
          art.set(mint, row.meme.imageUrl);
        }
        if (tiers.includes(row.pack?.level)) known.set(mint, row.pack.level);
        if (row.rarity) rarities.set(mint,row.rarity);
        facts.set(mint, { ripId: row.id, rarity: row.rarity || null,
          artist: typeof row.meme?.creatorUsername === "string" ? row.meme.creatorUsername : null,
          ownerIsShop: typeof row.ownerIsShop === "boolean" ? row.ownerIsShop : null,
          redeemedAt: row.redeemedAt || null,
          claimedAt: row.claimedAt || null,
          points: Number.isSafeInteger(row.cardPoints) ? row.cardPoints : null, checked: now });
        return;
      }
    } catch { /* Preserve the unresolved ID for a later tick. */ }
    if (mint !== id) pending.set(mint,id);
  }
  // Independent quotas keep old IDs and previously unidentified mints moving.
  await Promise.all([...pending].slice(0,8).map(checkDetail));
  await Promise.all(mintLookups.map(checkDetail));
  const counts = Object.fromEntries([...tiers, "unknown"].map(t => [t, { known: 0, listed: 0 }]));
  const claims = new Map(verifiedCards.filter(c => c.claimedAt).map(c => [c.mint,c.claimedAt]));
  for (const [mint,f] of facts) if (f.claimedAt) claims.set(mint,f.claimedAt);
  const claimChecks = new Map(previous?.claimChecks || []);
  const due = [...claims].filter(([mint,at]) => {
    const prior = claimChecks.get(mint);
    return prior?.claimedAt !== at || (!prior.receipt && now-prior.checked >= 3600000);
  }).sort(([a],[b]) => (claimChecks.get(a)?.checked || 0)-(claimChecks.get(b)?.checked || 0));
  await Promise.all(due.slice(0,4).map(async ([mint,claimedAt]) => {
    const receipt = await matchClaimPayout(mint,claimedAt,rpc).catch(() => null);
    claimChecks.set(mint,{claimedAt,checked:now,receipt});
  }));
  for (const [mint, tier] of known) {
    counts[tier].known++;
    if (listed.has(mint)) counts[tier].listed++;
  }
  return { entries: [...known], ripIds: [...ripIds], art: [...art], facts: [...facts], rarities: [...rarities], coins: [...coins], asks: [...asks], listingHistory: [...listingHistory], claimChecks:[...claimChecks], listedMints: [...listed], pending: [...pending], mintCursor, mintScan:mintScan.state, page, scannedAt, indexAvailable, counts, collection };
}
