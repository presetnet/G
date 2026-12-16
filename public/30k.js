import { evidenceState } from "./evidence.js";
import { memeGridBatch, renderCreatorActivity, renderPackCounters, renderRankedPulls } from "./overview.js";
import * as catalogSeed from "./30k-verified-cards.js";
const { verifiedCards, marketCheckedAt, catalogAudit } = catalogSeed;

const el = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[c]);
const number = value => Number.isFinite(value) ? value.toLocaleString("en-US") : "—";
const tile = (label, value, note = "") => `<article><small>${esc(label)}</small><b>${number(value)}</b><small>${esc(note)}</small></article>`;
const link = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)} ↗</a>`;
const day = 86400000;
const submissionsPanel = el("artSubmissions");
const submissionRefresh = el("refreshSubmissions");
const submissionSearch = el("submissionSearch");
const submissionStatus = el("submissionStatus");
const submissionMatch = el("submissionMatch");
let submissionCards;
let latestSubmissions;
function showSubmissions() {
  if (!latestSubmissions) return;
  const query = submissionSearch.value.trim().replace(/^[@$]/,"").toLowerCase();
  const mode = submissionMatch.value;
  const matches = latestSubmissions.submissions.filter(row => {
    const hasCard = submissionCards?.has(row.image);
    return (!mode || (submissionCards && (mode === "known" ? hasCard : !hasCard))) &&
      (!query || [row.creator,row.coin].some(value => value?.toLowerCase().includes(query)));
  });
  submissionStatus.textContent = `${number(matches.length)} of ${number(latestSubmissions.submissions.length)} recent public art posts · checked ${latestSubmissions.checkedAt}.`;
  el("submissionRows").innerHTML = matches.map(row => {
    const label = row.coin ? `$${row.coin.replace(/^\$/,"")}` : "TRIX art";
    const author = row.creator ? `@${row.creator}` : "Unknown creator";
    const time = new Date(row.at).toISOString();
    const known = submissionCards?.get(row.image);
    const match = known ? `<a class="submission-evidence" href="/30k.html?mint=${encodeURIComponent(known.values().next().value)}#cardData">Seen on ${number(known.size)} ${known.size === 1 ? "card" : "cards"} ↗</a>`
      : `<small class="submission-evidence">${submissionCards ? "No observed card match" : "Card evidence unavailable"}</small>`;
    return `<article><a href="https://www.trix.market/posts/${encodeURIComponent(row.id)}" target="_blank" rel="noopener noreferrer"><img src="${esc(row.image)}" alt="${esc(`${label} art by ${author}`)}" loading="lazy" decoding="async"><strong>${esc(label)}</strong></a><small>${esc(author)}</small><time datetime="${time}">${time.slice(5,16).replace("T"," ")} UTC</time>${match}</article>`;
  }).join("") || "<p>No matching art posts.</p>";
}
async function loadSubmissions() {
  if (submissionRefresh.disabled) return;
  submissionRefresh.disabled = true;
  submissionStatus.textContent = "Checking recent TRIX posts…";
  try {
    const response = await fetch("/api/art-submissions",{signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw Error();
    latestSubmissions = await response.json();
    showSubmissions();
  } catch {
    submissionStatus.textContent = latestSubmissions ? "Refresh unavailable. Showing the last successful read." : "TRIX art submissions unavailable. Try Refresh.";
  } finally {
    submissionRefresh.disabled = false;
  }
}
submissionsPanel.addEventListener("toggle",() => {
  if (submissionsPanel.open && !latestSubmissions) loadSubmissions();
});
submissionRefresh.onclick = loadSubmissions;
submissionSearch.oninput = showSubmissions;
submissionMatch.onchange = showSubmissions;
function catalogFacts(inventory) {
  const cards = new Map(verifiedCards.map(card => [card.mint,card]));
  for (const [mint,fact] of inventory?.facts || []) {
    const saved = cards.get(mint);
    if (!saved || fact.checked >= saved.checked) cards.set(mint,{...saved,...fact,artist:fact.artist || saved?.artist});
  }
  return cards;
}
const noShopClaim = card => card?.claimedAt === null;
function renderSoldBackdrop(sales) {
  const backdrop = el("soldBackdrop");
  const button = el("backdropMotion");
  const ids = [...new Set(sales.map(([,card]) => card.ripId).filter(Boolean))].slice(0,500);
  const images = ids.map(id => {
    const image = document.createElement("img");
    image.alt = "";
    image.decoding = "async";
    image.loading = "lazy";
    image.setAttribute("fetchpriority","low");
    image.onerror = () => { image.style.visibility = "hidden"; };
    image.src = `https://www.trix.market/api/mkt/cards/${encodeURIComponent(id)}.webp`;
    return image;
  });
  backdrop.replaceChildren(...images);
  if (ids.length <= 5) return;

  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let frame, lastTime, offset = 0;
  function tick(time) {
    const end = backdrop.scrollHeight-backdrop.clientHeight;
    if (lastTime !== undefined && end > 0) offset = (offset+Math.min(time-lastTime,100)*.023)%end;
    backdrop.scrollTop = offset;
    lastTime = time;
    frame = requestAnimationFrame(tick);
  }
  function setMotion(enabled) {
    cancelAnimationFrame(frame);
    frame = undefined;
    lastTime = undefined;
    button.textContent = enabled ? "Pause art" : "Play art";
    if (enabled) frame = requestAnimationFrame(tick);
  }
  button.hidden = false;
  button.onclick = () => setMotion(frame === undefined);
  reducedMotion.addEventListener("change", event => setMotion(!event.matches));
  setMotion(!reducedMotion.matches);
}
function downloadCsv(filename, headers, rows) {
  const cell = value => {
    const text = String(value ?? "");
    return `"${(/^\s*[=+\-@]/.test(text) ? "'" + text : text).replaceAll('"','""')}"`;
  };
  const url = URL.createObjectURL(new Blob([[headers,...rows].map(row => row.map(cell).join(",")).join("\r\n")],{type:"text/csv;charset=utf-8"}));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}
function renderList(id,rows,renderRow,empty = "") {
  const grid = el(id);
  const more = document.createElement("button");
  more.type = "button";
  let shown = 0;
  function appendBatch() {
    const batch = rows.slice(shown,shown + memeGridBatch);
    grid.insertAdjacentHTML("beforeend",batch.map(renderRow).join(""));
    shown += batch.length;
    more.hidden = shown >= rows.length;
    more.textContent = `Show more (${number(shown)} of ${number(rows.length)})`;
  }
  grid.textContent = rows.length ? "" : empty;
  more.onclick = appendBatch;
  grid.after(more);
  appendBatch();
  return () => more.remove();
}
function withinSalesWindow(at, now) {
  const time = Date.parse(at);
  return time >= now - 5 * day && time <= now;
}
function recentPayouts(flow) {
  const now = Date.now();
  return (flow?.payouts120h || flow?.payouts || []).filter(p => withinSalesWindow(p.at,now));
}

function showSnapshot(sources, savedUnlisted) {
  const geoff = sources["trix.geoff"];
  const sample = geoff?.topMemers;
  const entries = sample?.entries || [];
  const evidence = new Map((geoff?.records || []).map(r => [r.id,r]));
  const listings = sources["trix.cardlistings"];
  const cards = new Map();
  for (const c of listings?.geoffCards || []) {
    if (!c.generationId || !c.mint || !c.ripId || !c.imageUrl) continue;
    if (!cards.has(c.generationId)) cards.set(c.generationId, []);
    cards.get(c.generationId).push(c);
  }
  const names = sample?.profiles || {};
  const creators = new Map();
  function imageRow([id,user,at,image,post,mint,generator]) {
    const record = evidence.get(id);
    const url = /^original\.(png|jpe?g|webp)$/i.test(image || "")
      ? `https://trix-are-for-kids.atl1.cdn.digitaloceanspaces.com/trix/generated/${encodeURIComponent(id)}/${image}`
      : /^https:\/\//i.test(image || "") ? image : "";
    return { id,user,at,url,post:post || record?.postId,token:/^(?:[1-9A-HJ-NP-Za-km-z]{32,44}|0x[\da-fA-F]{40})$/.test(mint || "") ? mint : null,
      possible:!generator && record?.inferred === true,
      labeled:generator ? generator === "geoff" : Boolean(record && !record.inferred),signature:record?.txSignature,
      matches:(cards.get(id) || []).filter(c => c.imageUrl === url) };
  }
  const rows = entries.map(imageRow);
  const sampledIds = new Set(rows.map(row => row.id));
  const retainedPossible = [...evidence.values()].filter(record => record.inferred && !sampledIds.has(record.id) &&
    Number.isFinite(Date.parse(record.createdAt)) && Date.parse(record.createdAt) <= Date.now())
    .map(record => imageRow([record.id,record.userId || null,Date.parse(record.createdAt),
      record.imageUrl,record.postId,record.tokenMint]));
  const postsByImage = new Map(rows.filter(row => row.post).map(row => [row.id,row]));
  for (const {user} of rows) creators.set(user,(creators.get(user) || 0)+1);
  const chooser = el("creator");
  const rankedCreators = [...creators].sort((a,b) => b[1]-a[1]);
  let query = "";
  const matchesCreator = user => `${names[user]?.username || ""} ${user || ""}`.toLowerCase().includes(query);
  function updateCreatorOptions() {
    query = el("creatorQuery").value.trim().replace(/^@/,"").toLowerCase();
    chooser.replaceChildren(new Option(query ? "All matching creators" : "All observed creators",""));
    for (const [user,count] of rankedCreators) {
      if (matchesCreator(user)) chooser.add(new Option(`${names[user]?.username || user} · ${count}`,user));
    }
  }
  updateCreatorOptions();
  let limit = memeGridBatch;
  let creatorFeed;
  function render() {
    const route = el("route").value;
    const feed = creatorFeed?.user === chooser.value ? creatorFeed : null;
    const chart = feed?.data || sample;
    const pool = !chooser.value && route === "possible" ? [...rows,...retainedPossible] : feed?.rows || rows;
    const selected = pool.filter(r => (chooser.value ? r.user === chooser.value : matchesCreator(r.user)) &&
      (route === "all" || (route === "card" ? r.matches.length : r[route]))).sort((a,b) => b.at-a.at);
    el("metrics").innerHTML = [
      tile("Images",chart || selected.length ? selected.length : null),tile("Creators",chart ? new Set(selected.map(r => r.user).filter(Boolean)).size : null),
      tile("Images with posts",chart ? selected.filter(r => r.post).length : null),
      tile("Distinct linked coins",chart ? new Set(selected.map(r => r.token).filter(Boolean)).size : null),
    ].join("");
    const chartTimes = (feed?.data ? selected : selected.filter(r => sampledIds.has(r.id))).map(r => r.at);
    el("bars").innerHTML = renderCreatorActivity(chart,chartTimes,{fitSample:!feed?.data});
    el("artChartCaption").textContent = feed?.data ? "Images by UTC date · 30-day creator feed" : "Shared sample · images per 24 hours, oldest first";
    const sampleCoverage = sample?.oldestAt
      ? `Shared sample: ${number(entries.length)} retained images, ${sample.oldestAt.slice(0,10)} to ${sample.checkedAt.slice(0,10)} UTC. * Partial 24-hour bin.`
      : sample ? `Shared sample: up to ${sample.windowDays || 1} days ending ${sample.checkedAt}.` : "No creator snapshot available.";
    const coverage = feed?.data ? `${chart.windowDays} UTC days from this creator’s TRIX feed. ${number(chart.publicFeedTotal)} images returned across all dates.`
      : feed?.error ? `Creator feed unavailable. ${sampleCoverage}`
      : feed ? `Loading creator history. ${sampleCoverage}` : sampleCoverage;
    const retained = !chooser.value && route === "possible" ? " Gallery also includes retained payment-route matches outside the shared sample." : "";
    el("coverage").textContent = `${coverage}${retained} Showing ${number(Math.min(limit,selected.length))} of ${number(selected.length)} matching images.`;
    el("tiles").innerHTML = selected.slice(0,limit).map(r => {
      const photo = r.url ? `<img loading="lazy" decoding="async" src="${esc(r.url)}" alt="Generation ${esc(r.id)}">` : "";
      const dest = r.post && `https://www.trix.market/posts/${encodeURIComponent(r.post)}`;
      return `<article>${dest ? `<a href="${esc(dest)}" target="_blank" rel="noopener noreferrer">${photo}Like or comment ↗</a>` : `${photo}<small>Post not matched</small>`}
        <small>${r.user ? link(`https://www.trix.market/profile/${encodeURIComponent(names[r.user]?.username || r.user)}`,names[r.user]?.username || r.user) : "Creator unknown"}</small>
        <small>${esc(new Date(r.at).toISOString().slice(0,16).replace("T"," "))} UTC</small>
        ${r.token ? `<small>${link(`https://www.trix.market/coin/${encodeURIComponent(r.token)}`,`Coin ${r.token.slice(0,6)}…`)}</small>` : ""}
        ${r.possible || r.labeled ? `<small>${r.possible ? "Possible GEOFF · payment route" : "TRIX-labeled GEOFF"} ${r.signature ? link(`https://solscan.io/tx/${encodeURIComponent(r.signature)}`,"Receipt") : ""}</small>` : ""}
        ${r.matches.map(c => `<small>${link(`https://www.trix.market/shop/c/${encodeURIComponent(c.ripId)}`,"Matched card")}</small>`).join("")}</article>`;
    }).join("");
    el("more").hidden = limit >= selected.length;
  }
  async function selectCreator() {
    limit = memeGridBatch;
    const user = chooser.value;
    if (!user) { creatorFeed = null; render(); return; }
    const request = {user};
    creatorFeed = request;
    render();
    try {
      const response = await fetch(`/api/creator-activity?id=${encodeURIComponent(user)}&images=1`,{signal:AbortSignal.timeout(15000)});
      if (!response.ok) throw Error();
      const data = await response.json();
      if (!Array.isArray(data.entries)) throw Error();
      request.data = data;
      request.rows = data.entries.map(imageRow).map(row => {
        const samplePost = postsByImage.get(row.id);
        return {...row,post:row.post || (samplePost?.user === row.user ? samplePost.post : null)};
      })
        .sort((a,b) => b.at-a.at);
    } catch { request.error = true; }
    if (creatorFeed === request) render();
  }
  chooser.onchange = selectCreator;
  el("route").onchange = () => { limit = memeGridBatch; render(); };
  el("creatorQuery").oninput = () => {
    updateCreatorOptions();
    const exact = query && rankedCreators.find(([user]) => names[user]?.username?.toLowerCase() === query);
    if (exact) chooser.value = exact[0];
    selectCreator();
  };
  el("more").onclick = () => { limit += memeGridBatch; render(); };
  if (new URLSearchParams(location.search).get("art") === "possible") el("route").value = "possible";
  render();
  const flow = sources["trix.packflow"];
  const note = s => `${evidenceState(s)} · ${s?.checkedAt || "time unknown"}`;
  const inventory = listings?.inventory;
  const art = new Map((listings?.geoffCards || []).map(c => [c.mint,c.imageUrl]));
  for (const [mint,url] of inventory?.art || []) art.set(mint,url);
  if (Array.isArray(inventory?.art) || listings?.geoffCards?.length) {
    submissionCards = new Map();
    for (const [mint,url] of art) {
      if (!url || !mint) continue;
      if (!submissionCards.has(url)) submissionCards.set(url,new Set());
      submissionCards.get(url).add(mint);
    }
  }
  submissionMatch.disabled = !submissionCards;
  showSubmissions();
  const artwork = new Map();
  const currentMints = listings?.ok && listings.marketComplete && !listings.stale && Array.isArray(inventory?.listedMints) ? new Set(inventory.listedMints) : null;
  const facts = catalogFacts(inventory);
  const verified = new Map(verifiedCards.map(c => [c.mint,c]));
  const ripIds = new Map(inventory?.ripIds || []);
  for (const c of [...(listings?.geoffCards || []),...(listings?.listings || [])]) {
    if (c.mint && c.ripId) ripIds.set(c.mint,c.ripId);
  }
  for (const [mint,f] of facts) if (f.ripId) ripIds.set(mint,f.ripId);
  const asks = new Map(inventory?.asks || []);
  const listingHistory = new Map(inventory?.listingHistory || []);
  const coins = new Map(inventory?.coins || []);
  for (const c of verifiedCards) if (!coins.has(c.mint)) coins.set(c.mint,c);
  for (const c of listings?.geoffCards || []) {
    const g = evidence.get(c.generationId);
    if (!coins.has(c.mint) && g?.tokenMint && g.imageUrl === c.imageUrl) {
      coins.set(c.mint,{tokenMint:g.tokenMint,symbol:c.symbol || g.tokenSymbol});
    }
  }
  for (const c of listings?.listings || []) {
    if (c.tokenMint && !coins.has(c.mint)) coins.set(c.mint,{tokenMint:c.tokenMint,symbol:c.coinSymbol});
  }
  const coinNames = new Map();
  for (const {tokenMint,symbol} of coins.values()) {
    if (symbol || !coinNames.has(tokenMint)) coinNames.set(tokenMint,symbol ? `$${symbol.replace(/^\$/,"")}` : "Unnamed coin");
  }
  const tiersByMint = new Map(verifiedCards.map(c => [c.mint,c.tier]));
  const savedMints = new Map(savedUnlisted?.entries || []);
  for (const [mint,tier] of savedMints) tiersByMint.set(mint,tier);
  for (const [mint,tier] of inventory?.entries || []) {
    if (tier !== "unknown" || !tiersByMint.has(mint)) tiersByMint.set(mint,tier);
  }
  const cardEntries = [...tiersByMint].sort(([a],[b]) =>
    Number(ripIds.has(b))-Number(ripIds.has(a)) || Number(art.has(b))-Number(art.has(a)) || Number(facts.has(b))-Number(facts.has(a)) || a.localeCompare(b));
  const visibleListings = new Set((listings?.listings || []).map(c => c.mint));
  const marketState = mint => {
    if (currentMints) return currentMints.has(mint) ? "Listed" : "Absent";
    if (listings?.ok && !listings.stale && visibleListings.has(mint)) return "Listed";
    if (savedUnlisted) return savedMints.has(mint) ? "Absent" : "Unknown";
    if (verified.has(mint)) return verified.get(mint).listed ? "Listed" : "Absent";
    return "Unknown";
  };
  const rarities = new Map(inventory?.rarities || []);
  for (const c of listings?.listings || []) if (c.mint && c.rarity && !rarities.has(c.mint)) rarities.set(c.mint,c.rarity);
  const rarityOf = mint => rarities.get(mint) || facts.get(mint)?.rarity || "unknown";
  const holderOf = mint => {
    const shop = facts.get(mint)?.ownerIsShop;
    return shop === true ? "Shop" : shop === false ? "Outside shop" : "Unknown";
  };
  for (const rarity of new Set(["mythic","legendary","epic","rare","uncommon","common","trix",...rarities.values(),"unknown"])) {
    el("cardRarity").add(new Option(rarity,rarity));
  }
  const pageSize = 36;
  let page = 1;
  const requestedTier = new URLSearchParams(location.search).get("tier");
  const tierLink = tier => `/30k.html?market=unlisted&tier=${encodeURIComponent(tier)}#cardData`;
  if ([...el("cardTier").options].some(o => o.value === requestedTier)) el("cardTier").value = requestedTier;
  const queryMarket = new URLSearchParams(location.search);
  if (queryMarket.get("holder") === "shop") el("holder").value = "Shop";
  el("cardSearch").value = queryMarket.get("mint") || "";
  el("cardArtist").value = queryMarket.get("artist") || "";
  el("cardClaim").value = queryMarket.get("claim") || "";
  if (el("cardArtist").value || el("cardClaim").value) el("cardClaim").closest("details").open = true;
  if (queryMarket.get("market") === "listed") el("cardMarket").value = "Listed";
  else if (queryMarket.get("market") === "unlisted" || (!queryMarket.has("market") && (queryMarket.has("coin") || requestedTier))) el("cardMarket").value = "Absent";
  let view = "all";
  for (const name of [...new Set(coinNames.values())].sort()) el("binderCoins").append(new Option(name,name));
  el("binderCoins").append(new Option("Unknown coin","Unknown coin"));
  el("cardCoin").value = new URLSearchParams(location.search).get("coin") || "";
  function showCards() {
    const tierFilter = el("cardTier").value;
    const rarity = el("cardRarity").value, holder = el("holder").value;
    const search = el("cardSearch").value.trim(), market = el("cardMarket").value;
    const coin = el("cardCoin").value.trim().replace(/^\$/,"");
    const artist = el("cardArtist").value.trim().replace(/^@/,"").toLowerCase();
    const claim = el("cardClaim").value;
    const matchingCoins = coinNames.has(coin) ? new Set([coin]) : new Set([...coinNames].filter(([,name]) =>
      name.toLowerCase().includes(coin.toLowerCase())).map(([token]) => token));
    const scoped = cardEntries.filter(([mint,tier]) => (mint.includes(search) || ripIds.get(mint)?.includes(search)) && (!market || marketState(mint) === market) &&
      (!coin || matchingCoins.has(coins.get(mint)?.tokenMint) || (!coins.has(mint) && "unknown coin".startsWith(coin.toLowerCase()))) &&
      (!tierFilter || tier === tierFilter) && (!rarity || rarityOf(mint) === rarity));
    const matches = scoped.filter(([mint]) => {
      const card = facts.get(mint);
      return (!holder || holderOf(mint) === holder) && (!artist || card?.artist?.toLowerCase() === artist) &&
        (!claim || (claim === "none" ? noShopClaim(card) : Boolean(card?.claimedAt)));
    });
    const illustrated = [], unresolved = [];
    for (const row of matches) (ripIds.has(row[0]) || /^https:\/\//i.test(art.get(row[0]) || "") ? illustrated : unresolved).push(row);
    const filtered = view === "all" ? matches : view === "gallery" ? illustrated : unresolved;
    el("binderTitle").textContent = holder === "Shop" ? "Cards held by TheShop"
      : ({Absent:"Unlisted cards",Listed:"Listed cards",Unknown:"Listing status unknown"})[market] || "All observed cards";
    el("withArt").textContent = `Only identified artwork (${number(illustrated.length)})`;
    el("withoutArt").textContent = `Mint records without artwork (${number(unresolved.length)})`;
    el("allCards").textContent = `All matching cards (${number(matches.length)})`;
    el("allCards").setAttribute("aria-pressed",String(view === "all"));
    el("withArt").setAttribute("aria-pressed",String(view === "gallery"));
    el("withoutArt").setAttribute("aria-pressed",String(view === "unresolved"));
    el("cardNote").textContent = `${number(matches.length)} matching observed mints${market === "Absent" ? " absent from the TRIX market feed" : ""} · ${listings?.checkedAt || "snapshot unavailable"}. ${market === "Absent" ? "Unlisted does not mean sold back." : ""}`;
    if (market === "Absent" && !currentMints) {
      el("cardNote").textContent = `${number(matches.length)} matched in the saved listing check at ${savedUnlisted?.checkedAt || marketCheckedAt}. A newer complete listing scan is unavailable.`;
    } else if (coin) {
      const unknown = cardEntries.filter(([mint]) => marketState(mint) === "Absent" && !coins.has(mint)).length;
      if (unknown) el("cardNote").textContent += ` Coin coverage is incomplete: ${number(unknown)} unlisted mints have no identified coin.`;
    }
    const pages = Math.ceil(filtered.length/pageSize);
    el("cardPage").innerHTML = Array.from({length:pages},(_,i) => `<option value="${i+1}">${i+1} / ${pages}</option>`).join("");
    el("cardPage").value = String(page);
    el("cardPage").disabled = pages < 2;
    el("prevCards").disabled = page <= 1;
    el("nextCards").disabled = page >= pages;
    el("nextCardsBottom").hidden = page >= pages;
    const offset = (page-1)*pageSize;
    el("cardRange").textContent = pages ? `${number(offset+1)}–${number(Math.min(offset+pageSize,filtered.length))} of ${number(filtered.length)}` : "No matching mints";
    el("cardRows").innerHTML = filtered.slice(offset,offset+pageSize).map(([mint,tier]) => {
      const f = facts.get(mint);
      const last = listingHistory.get(mint);
      const image = art.get(mint);
      const rip = ripIds.get(mint);
      const cardUrl = rip && `https://www.trix.market/shop/c/${encodeURIComponent(rip)}`;
      const face = rip ? `<a href="${esc(cardUrl)}" target="_blank" rel="noopener noreferrer"><img class="original-face" loading="lazy" decoding="async" src="https://www.trix.market/api/mkt/cards/${esc(encodeURIComponent(rip))}.webp" alt="Original TRIX card for ${esc(mint)}"></a>` : "";
      const price = currentMints?.has(mint) ? asks.get(mint) : null;
      const ask = Number.isFinite(price) ? `${price > 0 && price < .001 ? "&lt;0.001" : price.toFixed(3)} SOL` :
        currentMints && !currentMints.has(mint) ? "Not listed" : "Unavailable";
      return `<article class="binder-card">
        <div class="binder-face"><div class="art-only"><img loading="lazy" src="https://trix.market/public/preorder-mystery.webp" alt="Shared TRIX placeholder"><small>Card face not identified</small></div>${/^https:\/\//i.test(image || "") ? `<div class="art-only"><img loading="lazy" src="${esc(image)}" alt="Artwork for ${esc(mint)}"><small>Artwork only</small></div>` : ""}${face}</div>
        <div class="binder-top"><b>${esc(coinNames.get(coins.get(mint)?.tokenMint) || "Unknown coin")}</b><span>${esc(rarityOf(mint))}</span></div>
        <small>${esc(tier)} pack · ${number(f?.points)} pts</small>
        <details><summary>Card details</summary><small>Market: ${marketState(mint)}</small>
        <small>Last reported holder: ${holderOf(mint)}</small>${f?.redeemedAt ? `<small>Redeemed: ${esc(f.redeemedAt)}</small>` : ""}
        ${marketState(mint) === "Listed" ? `<small>Seller asking price: ${ask}</small>` : ""}
        ${last && marketState(mint) === "Absent" ? `<small>Last seen listed: ${esc(new Date(last.lastSeen).toISOString())}${Number.isFinite(last.lastAsk) ? ` · then asking ${last.lastAsk > 0 && last.lastAsk < .001 ? "&lt;0.001" : last.lastAsk.toFixed(3)} SOL` : ""}</small>` : ""}
        ${rip ? `<small>${link(cardUrl,"Open card on TRIX")}${f ? ` · detail ${esc(new Date(f.checked).toISOString())}` : ""}</small>` : ""}
        <small>${link(`https://solscan.io/token/${encodeURIComponent(mint)}`,mint)}</small></details></article>`;
    }).join("") || `<p>${view === "gallery" ? "No linked faces or artwork for these filters. Check All matching cards." : "No matching mint records."}</p>`;
  }
  el("cardRows").addEventListener("error", event => {
    const img = event.target;
    if (img.matches?.(".original-face")) img.parentElement.remove();
    else if (img.matches?.(".art-only img")) img.parentElement.remove();
  },true);
  function resetPage() { page = 1; showCards(); }
  el("resetBinder").onclick = () => {
    for (const id of ["cardSearch","cardCoin","cardRarity","cardTier","holder","cardArtist","cardClaim"]) el(id).value = "";
    el("cardMarket").value = "Absent";
    view = "all";
    const url = new URL(location.href);
    url.searchParams.delete("coin");
    url.searchParams.delete("tier");
    url.searchParams.delete("holder");
    url.searchParams.delete("mint");
    url.searchParams.delete("artist");
    url.searchParams.delete("claim");
    history.replaceState(null,"",url);
    resetPage();
  };
  el("allCards").onclick = () => { view = "all"; resetPage(); };
  el("withArt").onclick = () => { view = "gallery"; resetPage(); };
  el("withoutArt").onclick = () => { view = "unresolved"; resetPage(); };
  for (const id of ["cardTier","cardRarity","holder","cardMarket","cardCoin","cardClaim"]) el(id).onchange = resetPage;
  el("cardTier").onchange = () => { view = "all"; resetPage(); };
  el("cardArtist").oninput = el("cardCoin").oninput = el("cardSearch").oninput = resetPage;
  el("cardPage").onchange = () => { page = Number(el("cardPage").value); showCards(); };
  el("prevCards").onclick = () => { page--; showCards(); };
  el("nextCards").onclick = () => { page++; showCards(); };
  el("nextCardsBottom").onclick = () => {
    page++;
    showCards();
    el("cardPage").focus();
  };
  showCards();
  let attributed = 0;
  for (const [mint] of inventory?.entries || []) {
    const url = art.get(mint);
    if (!/^https:\/\//i.test(url || "") || /preorder-mystery/i.test(url)) continue;
    if (!artwork.has(url)) artwork.set(url,[]);
    artwork.get(url).push(mint);
    attributed++;
  }
  el("artCoverage").textContent = inventory ? `${number(attributed)} of ${number(inventory.entries.length)} observed mints have identified art. ${number(artwork.size)} distinct image URLs. Counts include retained delisted cards and may span tiers; they are not edition sizes. Source: TRIX listings and mint-matched rip records.` : "Card artwork inventory unavailable.";
  const groups = [...artwork].sort((a,b) => b[1].length-a[1].length);
  let artLimit = memeGridBatch;
  function showArt() {
    el("artGroups").innerHTML = groups.slice(0,artLimit).map(([url,mints]) => {
      const listedCount = currentMints && mints.filter(mint => currentMints.has(mint)).length;
      return `<article><img loading="lazy" src="${esc(url)}" alt="Artwork on ${mints.length} observed card mints"><b>${number(mints.length)} observed ${mints.length === 1 ? "mint" : "mints"}</b><small>${currentMints ? `${listedCount} listed · ${mints.length-listedCount} absent` : "Listing split unavailable"}</small><details><summary>Inspect mints</summary>${mints.map(mint => `<small>${link(`https://solscan.io/token/${encodeURIComponent(mint)}`,mint)}</small>`).join("")}</details></article>`;
    }).join("");
    el("moreArt").hidden = artLimit >= groups.length;
  }
  showArt();
  el("moreArt").onclick = () => { artLimit += memeGridBatch; showArt(); };
  if (currentMints) {
    const tiers = new Map(["base","hype","viral","grail","unknown"].map(tier => [tier,{known:0,listed:0}]));
    for (const [mint,tier] of cardEntries) {
      const counts = tiers.get(tier) || tiers.get("unknown");
      counts.known++;
      if (currentMints.has(mint)) counts.listed++;
    }
    const mints = cardEntries.filter(([mint]) => !currentMints.has(mint));
    const found = number(cardEntries.length);
    const scan = inventory?.mintScan;
    const progress = scan?.cursor ? "The Solana mint-history scan is still paging."
      : scan?.through ? `Mint history scanned through ${new Date(scan.through*1000).toISOString()}.` : "Mint-history coverage unavailable.";
    el("inventoryNote").textContent = `${found} observed card mints · ${number(mints.length)} absent from the complete marketplace scan at ${listings.checkedAt}. ${progress} An absent listing does not establish a sale or current holder.`;
    el("inventoryTiers").innerHTML = [...tiers].map(([tier,t]) => `<article>
      <a href="${esc(tierLink(tier))}">${esc(tier)} · browse unlisted <b>${number(t.known-t.listed)}</b></a>
      <small>${number(t.listed)} listed / ${number(t.known)} observed</small></article>`).join("");
    let pageSize = memeGridBatch;
    function showMints() {
      const query = el("mintSearch").value.trim();
      const found = mints.filter(([mint]) => mint.includes(query));
      el("mintCount").textContent = `${number(found.length)} matching mints.`;
      el("absentMints").innerHTML = found.slice(0,pageSize).map(([mint,tier]) =>
          `<article>${art.has(mint) && /^https:\/\//i.test(art.get(mint)) ? `<img loading="lazy" src="${esc(art.get(mint))}" alt="Matched card artwork">` : "<small>Art not identified</small>"}<small>${esc(tier)} tier</small>${link(`https://solscan.io/token/${encodeURIComponent(mint)}`,mint)}</article>`).join("");
      el("moreMints").hidden = pageSize >= found.length;
    }
    el("mintSearch").oninput = () => { pageSize = memeGridBatch; showMints(); };
    el("moreMints").onclick = () => { pageSize += memeGridBatch; showMints(); };
    showMints();
  } else {
    el("inventoryNote").textContent = "Listing comparison unavailable; absence cannot be determined.";
    el("unlisted").querySelector("details").hidden = true;
  }
  const history = flow?.buybackHistory;
  const indexedSlot = history?.cursor ? history.lastSlot : history?.through;
  const payouts = recentPayouts(flow);
  const newerReceipts = payouts.filter(p => p.slot > indexedSlot).length;
  const now = Date.now();
  const claimed = new Map(verifiedCards.filter(c => c.claimedAt).map(c => [c.mint,c]));
  for (const [mint,f] of facts) if (f.claimedAt && f.ripId) claimed.set(mint,f);
  const soldFaces = [...claimed].filter(([,c]) => withinSalesWindow(c.claimedAt,now))
    .sort(([,a],[,b]) => Date.parse(b.claimedAt)-Date.parse(a.claimedAt));
  renderSoldBackdrop(soldFaces);
  const salesByCoin = new Map();
  for (const row of soldFaces) {
    const coin = coins.get(row[0]);
    const key = coin?.tokenMint || "unknown-coin";
    if (!salesByCoin.has(key)) salesByCoin.set(key,{label:coinNames.get(key) || "Unknown coin",cards:[]});
    salesByCoin.get(key).cards.push(row);
  }
  const rankedCoins = [...salesByCoin].sort(([,a],[,b]) => b.cards.length-a.cards.length || a.label.localeCompare(b.label));
  const receiptCoverage = Array.isArray(flow?.payouts120h)
    ? `${number(payouts.length)} shop payout receipts observed in the past 120 hours.`
    : "The 120-hour payout count is unavailable for this snapshot.";
  el("soldCoverage").textContent = `${receiptCoverage} ${number(soldFaces.length)} individual cards have both a dated shop claim and an identified face. The gallery is not a count of all cards sold.`;
  el("soldFaceCount").textContent = `${number(soldFaces.length)} identified`;
  const checks = new Map(inventory?.claimChecks || []);
  const receiptUses = new Map();
  const cardByReceipt = new Map();
  for (const [mint,{receipt,claimedAt}] of checks) {
    if (!receipt) continue;
    const key = `${receipt.signature}:${receipt.index}`;
    receiptUses.set(key,(receiptUses.get(key) || 0)+1);
    const card = claimed.get(mint);
    if (card?.claimedAt === claimedAt) cardByReceipt.set(key,{mint,ripId:card.ripId});
  }
  for (const [key,count] of receiptUses) if (count !== 1) cardByReceipt.delete(key);
  const receiptKey = row => `${row.signature}:${row.index}`;
  const matchedCount = payouts.filter(row => cardByReceipt.has(receiptKey(row))).length;
  el("catalogCoverage").textContent = `${number(cardEntries.length)} observed cards · ${number(payouts.length)} retained shop payouts (120h) · ${number(matchedCount)} with card matches`;
  el("exportCards").disabled = !cardEntries.length;
  el("exportCards").onclick = () => downloadCsv("trix-card-catalog.csv",
    ["card_mint","coin","coin_mint","pack_tier","rarity","points","market_status","seller_ask_sol","last_reported_holder","shop_claim_utc","trix_card","original_face","generation_art","market_checked_utc"],
    cardEntries.map(([mint,tier]) => {
      const id = ripIds.get(mint);
      const status = marketState(mint);
      return [mint,coins.get(mint)?.symbol,coins.get(mint)?.tokenMint,tier,rarityOf(mint),facts.get(mint)?.points,status,
        currentMints?.has(mint) ? asks.get(mint) : null,holderOf(mint),claimed.get(mint)?.claimedAt,
        id && `https://www.trix.market/shop/c/${encodeURIComponent(id)}`,
        id && `https://www.trix.market/api/mkt/cards/${encodeURIComponent(id)}.webp`,art.get(mint),
        currentMints ? listings.checkedAt : savedUnlisted?.checkedAt || marketCheckedAt];
    }));
  function matchedPayout(mint,c) {
    const check = checks.get(mint);
    const p = check?.claimedAt === c.claimedAt ? check.receipt : null;
    return p && receiptUses.get(receiptKey(p)) === 1 ? p : null;
  }
  const renderSoldFace = ([mint,c]) => {
    const id = encodeURIComponent(c.ripId);
    const label = coins.get(mint)?.symbol || mint;
    const p = matchedPayout(mint,c);
    const evidence = p
      ? `<small>Wallet + time match: ${link(`https://solscan.io/tx/${encodeURIComponent(p.signature)}`,`${formatSol(p.lamports/1e9)} SOL payout`)} · ${link(`https://solscan.io/tx/${encodeURIComponent(p.mintSignature)}`,"Mint receipt")}</small>`
      : "<small>Payout not matched</small>";
    return `<article><a href="https://www.trix.market/shop/c/${id}" target="_blank" rel="noopener noreferrer"><img loading="lazy" src="https://www.trix.market/api/mkt/cards/${id}.webp" alt="TRIX card face for ${esc(label)}">${esc(label)}</a><small>Sold to shop · ${esc(c.claimedAt)}</small>${evidence}</article>`;
  };
  let clearSoldMore;
  function showSoldFaces() {
    const query = el("soldQuery").value.trim().replace(/^\$/,"").toLowerCase();
    const matches = soldFaces.filter(([mint,c]) => [coins.get(mint)?.symbol,mint,c.ripId].some(value => value?.toLowerCase().includes(query)));
    el("soldRange").textContent = `${number(matches.length)} matching sold cards`;
    clearSoldMore?.();
    clearSoldMore = renderList("soldFaces",matches,renderSoldFace,"No matching sold cards.");
  }
  el("soldQuery").oninput = showSoldFaces;
  showSoldFaces();
  const soldCount = history?.checkedAt || payouts.length
    ? Math.max((history?.count || 0) + newerReceipts,payouts.length) : null;
  el("marketFacts").innerHTML = [
    tile("Marketplace asks",listings?.count,note(listings)),
    tile("Packs bought · 24h",flow?.packs24h,`Partial scan · ${note(flow)}`),
    tile("Retained house payouts",flow?.payouts?.length,note(flow)),
    tile("Exact card links retained",listings?.geoffCards?.length,note(listings)),
  ].join("");
  el("saleLedger").innerHTML = `<details id="soldToHouse" name="sales-view"><summary>SOLD TO HOUSE · ${number(payouts.length)} receipts <small>Past 120 hours</small></summary>
      <p>${number(matchedCount)} matched receipts · ${number(payouts.length-matchedCount)} unresolved · <a href="#soldCards">Browse ${number(soldFaces.length)} identified sold cards</a></p>
      <p>Indexed payout minimum across all covered dates: ${number(soldCount)}.${catalogAudit ? ` Mint sweep: ${number(catalogAudit.checked)} of ${number(catalogAudit.total)} checked; TRIX identified ${number(catalogAudit.resolved)}.` : ""}</p>
      <div class="controls"><label>Coin sold · past 120 hours <select id="houseCoin"><option value="coins">All coins · sales counts</option><option value="receipts">All payout receipts</option></select></label><button type="button" id="exportSoldCards"${soldFaces.length ? "" : " disabled"}>Sold cards CSV</button></div>
      <div id="houseReceiptFilters" hidden><div class="controls"><label>Find a seller <input type="search" id="houseSearch" placeholder="Name, @handle or wallet"></label><label>Seller <select id="houseSeller"></select></label>
      <label>Receipt evidence <select id="houseMatch"><option value="">All receipts</option><option value="matched">Wallet + time match (${matchedCount})</option><option value="unknown">Unresolved (${payouts.length-matchedCount})</option></select></label></div>
      <p id="houseLookupStatus" role="status"></p></div><p id="houseRange" role="status"></p>
      <div id="houseRows" class="tiles"></div></details>`;
  for (const [key,{label,cards}] of rankedCoins) el("houseCoin").add(new Option(`${label} · ${number(cards.length)} sold`,key));
  el("exportSoldCards").onclick = () => downloadCsv("trix-sold-cards-120h.csv",
    ["claim_utc","coin","coin_mint","card_mint","rip_id","original_face","payout_sol","payout_transaction","payout_match"],
    soldFaces.map(([mint,c]) => {
      const coin = coins.get(mint);
      const p = matchedPayout(mint,c);
      return [c.claimedAt,coin?.symbol,coin?.tokenMint,mint,c.ripId,
        `https://www.trix.market/api/mkt/cards/${encodeURIComponent(c.ripId)}.webp`,
        p && (p.lamports/1e9).toFixed(9),p?.signature,p ? "Wallet + time" : "Unresolved"];
    }));
  const lookupNames = new Map();
  const sellerName = wallet => lookupNames.get(wallet) || flow?.profiles?.[wallet]?.username || wallet;
  const sellers = [...new Set(payouts.map(row => row.seller))].sort((a,b) => sellerName(a).localeCompare(sellerName(b)));
  let matchedSellers;
  const sessionReceipts = new Map(payouts.map(row => [receiptKey(row),row]));
  el("catalogSales").onclick = () => { el("soldToHouse").open = true; };
  function updateSalesExport() { el("exportSales").disabled = !sessionReceipts.size; }
  updateSalesExport();
  el("exportSales").onclick = () => downloadCsv("trix-shop-payouts-120h.csv",
    ["payout_utc","seller_wallet","seller_profile","lamports","sol","transaction","instruction_index","match_status","card_mint","rip_id","coin","original_face"],
    [...sessionReceipts.values()].sort((a,b) => Date.parse(b.at)-Date.parse(a.at)).map(row => {
      const card = cardByReceipt.get(receiptKey(row));
      return [row.at,row.seller,sellerName(row.seller),row.lamports,(row.lamports/1e9).toFixed(9),row.signature,row.index,
        card ? "Wallet + time" : "Unresolved",card?.mint,card?.ripId,coins.get(card?.mint)?.symbol,
        card && `https://www.trix.market/api/mkt/cards/${encodeURIComponent(card.ripId)}.webp`];
    }));
  function updateSellers() {
    const q = el("houseSearch").value.trim().replace(/^@/,"").toLowerCase();
    matchedSellers = new Set(sellers.filter(w => `${sellerName(w)} ${w}`.toLowerCase().includes(q)));
    el("houseSeller").replaceChildren(new Option(q ? "All matching sellers" : "All sellers",""));
    for (const w of matchedSellers) el("houseSeller").add(new Option(sellerName(w),w));
  }
  function showHouseRows() {
    const coin = el("houseCoin").value;
    el("houseReceiptFilters").hidden = coin !== "receipts";
    if (coin !== "receipts") {
      const group = salesByCoin.get(coin);
      el("houseRange").textContent = group
        ? `${number(group.cards.length)} ${group.label} cards sold · identified TRIX claims`
        : `${number(soldFaces.length)} identified cards sold · ${number(rankedCoins.filter(([key]) => key !== "unknown-coin").length)} coins · choose a coin to see its cards`;
      if (group) {
        el("houseRows").innerHTML = group.cards.slice(0,houseLimit).map(renderSoldFace).join("");
      } else {
        el("houseRows").innerHTML = rankedCoins.slice(0,houseLimit).map(([key,{label,cards}]) =>
          `<article><button type="button" data-sale-coin="${esc(key)}"><strong>${esc(label)}</strong><small>${number(cards.length)} sold</small></button></article>`).join("") || "<p>No identified sales in this window.</p>";
      }
      el("moreHouse").textContent = group ? "More sold cards" : "More coins";
      el("moreHouse").hidden = (group?.cards.length ?? rankedCoins.length) <= houseLimit;
      return;
    }
    const wallet = el("houseSeller").value;
    const mode = el("houseMatch").value;
    const scoped = [...sessionReceipts.values()].filter(row => wallet ? row.seller === wallet : matchedSellers.has(row.seller));
    const matches = scoped.filter(row => !mode || cardByReceipt.has(receiptKey(row)) === (mode === "matched")).sort((a,b) => Date.parse(b.at)-Date.parse(a.at));
    const linked = scoped.filter(row => cardByReceipt.has(receiptKey(row))).length;
    el("houseMatch").options[1].text = `Wallet + time match (${linked})`;
    el("houseMatch").options[2].text = `Unresolved (${scoped.length-linked})`;
    el("houseRange").textContent = `Showing ${number(Math.min(matches.length,houseLimit))} of ${number(matches.length)} matching receipts`;
    el("houseRows").innerHTML = matches.slice(0,houseLimit).map(row => {
      const card = cardByReceipt.get(receiptKey(row));
      const id = card && encodeURIComponent(card.ripId);
      return `<article>${card ? `<a href="https://www.trix.market/shop/c/${id}" target="_blank" rel="noopener noreferrer"><img loading="lazy" src="https://www.trix.market/api/mkt/cards/${id}.webp" alt="Matched TRIX card">${esc(coins.get(card.mint)?.symbol || card.mint)}</a><small>Wallet + time match</small>` : "<small>Card unresolved</small>"}<strong>${esc(formatSol(row.lamports / 1e9))} SOL</strong><small>${esc(row.at)}</small>
       ${link(`https://www.trix.market/profile/${encodeURIComponent(row.seller)}`,sellerName(row.seller))}
       <small>${link(`https://solscan.io/tx/${encodeURIComponent(row.signature)}`,`Receipt · instruction ${row.index}`)}</small></article>`;
    }).join("") ||
      "<p>No matching payout receipts.</p>";
    el("moreHouse").hidden = matches.length <= houseLimit;
    el("moreHouse").textContent = "More payout receipts";
  }
  let houseLimit = memeGridBatch;
  const more = document.createElement("button");
  more.id = "moreHouse";
  more.textContent = "More payout receipts";
  el("houseRows").after(more);
  more.onclick = () => { houseLimit += memeGridBatch; showHouseRows(); };
  el("houseCoin").onchange = () => { houseLimit = memeGridBatch; showHouseRows(); };
  el("openHouseReceipts").onclick = () => {
    el("houseCoin").value = "receipts";
    el("houseCoin").onchange();
    el("soldToHouse").open = true;
  };
  el("houseRows").onclick = event => {
    const button = event.target.closest("[data-sale-coin]");
    if (!button) return;
    el("houseCoin").value = button.dataset.saleCoin;
    el("houseCoin").onchange();
    el("houseCoin").focus();
  };
  el("houseMatch").onchange = () => { houseLimit = memeGridBatch; showHouseRows(); };
  let timer, lookupVersion = 0;
  function lookupSeller(query) {
    clearTimeout(timer);
    const version = ++lookupVersion;
    houseLimit = memeGridBatch;
    showHouseRows();
    el("houseLookupStatus").textContent = "";
    if (!query) return;
    timer = setTimeout(async () => {
      el("houseLookupStatus").textContent = "Checking the exact TRIX profile and wallet…";
      try {
        const r = await fetch(`/api/profile-sales?receipts=1&profile=${encodeURIComponent(query)}`,{signal:AbortSignal.timeout(35000)});
        const data = await r.json();
        if (version !== lookupVersion) return;
        if (r.status === 404) { el("houseLookupStatus").textContent = "No exact TRIX profile. Showing snapshot matches."; return; }
        if (!r.ok || !data.wallet) throw Error();
        lookupNames.set(data.wallet,data.username);
        if (!sellers.includes(data.wallet)) sellers.push(data.wallet);
        for (const row of data.payoutScan?.rows || []) sessionReceipts.set(receiptKey(row),row);
        updateSalesExport();
        updateSellers();
        el("houseSeller").value = data.wallet;
        showHouseRows();
        el("houseLookupStatus").textContent = `@${data.username} · ${data.payoutScan?.complete ? "Wallet check complete" : "Wallet check incomplete"} · past 120 hours`;
      } catch {
        if (version === lookupVersion) el("houseLookupStatus").textContent = "Wallet lookup unavailable. Showing snapshot matches.";
      }
    },600);
  }
  el("houseSeller").onchange = () => lookupSeller(el("houseSeller").value);
  el("houseSearch").oninput = () => {
    updateSellers();
    lookupSeller(el("houseSearch").value.trim().replace(/^@/,""));
  };
  updateSellers();
  showHouseRows();
  el("packs").innerHTML = renderPackCounters(sources["trix.packmints"],sources["trix.packcensus"]) || "Current pack counters unavailable.";
  el("pulls").innerHTML = renderRankedPulls(sources["trix.rankedpulls"] ?? flow?.rankedPulls);
  renderList("readings",Object.entries(sources).sort(([a],[b]) => a.localeCompare(b)),([id,s]) =>
    `<article>${esc(id)}<small>${esc(note(s))}</small></article>`);
  el("stamp").textContent = `Creator feed: ${note(geoff)} · ${Object.keys(sources).length} source readings`;
}

let sources = {};
let salesRequest = 0;
const formatSol = value => value > 0 && value < .001 ? "<0.001" : value.toFixed(3);
function creatorCardSales(profile, allDates) {
  const listings = sources["trix.cardlistings"];
  const inventory = listings?.inventory;
  const listed = listings?.ok && listings.marketComplete && !listings.stale && Array.isArray(inventory?.listedMints)
    ? new Set(inventory.listedMints) : null;
  const coins = new Map(inventory?.coins || []);
  const checks = new Map(inventory?.claimChecks || []);
  const cards = catalogFacts(inventory);
  const receiptUses = new Map();
  for (const [mint,{claimedAt,receipt}] of checks) {
    if (!receipt || claimedAt !== cards.get(mint)?.claimedAt) continue;
    const key = `${receipt.signature}:${receipt.index}`;
    receiptUses.set(key,(receiptUses.get(key) || 0)+1);
  }
  const groups = new Map();
  const now = Date.now();
  let total = 0, credited = 0;
  for (const [mint,card] of cards) {
    const claimAt = Date.parse(card.claimedAt);
    const included = allDates ? Number.isFinite(claimAt) && claimAt <= now : withinSalesWindow(card.claimedAt,now);
    if (included) {
      total++;
      if (card.artist) credited++;
    }
    if (card.artist?.toLowerCase() !== profile.username.toLowerCase()) continue;
    if (!included && !noShopClaim(card)) continue;
    const coin = coins.get(mint);
    const key = coin?.tokenMint || card.tokenMint || "";
    if (!groups.has(key)) groups.set(key,{symbol:coin?.symbol || card.symbol || "Unknown",count:0,noClaim:0,listed:0,other:0,own:0,receipts:[]});
    const group = groups.get(key);
    if (!included) {
      group.noClaim++;
      if (listed?.has(mint)) group.listed++;
      continue;
    }
    group.count++;
    const check = checks.get(mint);
    const receipt = check?.claimedAt === card.claimedAt ? check.receipt : null;
    if (!profile.wallet || !receipt?.seller || receiptUses.get(`${receipt.signature}:${receipt.index}`) !== 1) continue;
    if (receipt.seller === profile.wallet) group.own++;
    else {
      group.other++;
      group.receipts.push(receipt);
    }
  }
  const entries = [...groups].sort(([,a],[,b]) => b.count-a.count || a.symbol.localeCompare(b.symbol));
  return {entries,total,credited,marketComplete:listed !== null,count:entries.reduce((sum,[,group]) => sum+group.count,0),
    noClaim:entries.reduce((sum,[,group]) => sum+group.noClaim,0)};
}

function renderCreatorCardSales(profile, allDates = false) {
  const {entries,total,credited,count,noClaim,marketComplete} = creatorCardSales(profile,allDates);
  const period = allDates ? "All recorded dates" : "Past 120 hours";
  const catalog = `/30k.html?claim=none&artist=${encodeURIComponent(profile.username)}`;
  const browse = (quantity,market,key) => quantity
    ? `<a href="${catalog}&amp;market=${market}${key ? `&amp;coin=${encodeURIComponent(key)}` : ""}#cardData">${number(quantity)}</a>` : "0";
  return `<details class="creator-card-sales"${entries.length || allDates ? " open" : ""}>
    <summary>Cards by artwork &amp; coin <small>${number(count)} sellbacks · ${period}</small></summary>
    <label>Sellback range <select id="creatorSalesRange"><option value="recent">Past 120 hours</option><option value="all"${allDates ? " selected" : ""}>All recorded dates</option></select></label>
    <p>${browse(noClaim,"all","")} cards with no shop sale recorded. Click a count to browse the cards; listed cards show the seller’s ask when available. ${marketComplete ? "" : "Current listing split unavailable. " }These cards may still have traded on the marketplace.</p>
    <p>Share is the portion of this artist’s identified sellbacks by coin, not a royalty rate. Seller columns use wallet + time matches.</p>
    <small>Artist identified on ${number(credited)} of ${number(total)} observed shop claims across all creators.</small>
    ${entries.length ? `<div class="creator-card-table"><table><thead><tr><th scope="col">Coin</th><th scope="col">Sold</th><th scope="col">Share</th><th scope="col">Other sellers</th><th scope="col">Self</th><th scope="col">Seller unresolved</th><th scope="col">No shop sale</th><th scope="col">Listed</th><th scope="col">Unlisted</th></tr></thead>
    <tbody>${entries.map(([key,g]) => `<tr>
      <th scope="row">${key ? link(`https://www.trix.market/coin/${encodeURIComponent(key)}`,`$${g.symbol}`) : esc(g.symbol)}</th>
      <td>${number(g.count)}</td><td>${count ? (g.count/count*100).toFixed(1)+"%" : "—"}</td>
      <td>${g.other ? `<details><summary>${number(g.other)}</summary>${g.receipts.map(p => `<small>${link(`https://solscan.io/tx/${encodeURIComponent(p.signature)}`,p.seller.slice(0,6)+"…"+p.seller.slice(-4))}</small>`).join("")}</details>` : "0"}</td>
      <td>${number(g.own)}</td><td>${number(g.count-g.other-g.own)}</td>
      <td>${key ? browse(g.noClaim,"all",key) : number(g.noClaim)}</td>
      <td>${marketComplete ? (key ? browse(g.listed,"listed",key) : number(g.listed)) : "—"}</td>
      <td>${marketComplete ? (key ? browse(g.noClaim-g.listed,"unlisted",key) : number(g.noClaim-g.listed)) : "—"}</td>
    </tr>`).join("")}</tbody></table></div>` : "<p>No cards identified for this profile in these categories.</p>"}
  </details>`;
}

async function loadProfileSales(name = el("salesProfile").value) {
  name = name.trim();
  if (!name) return;
  const request = ++salesRequest;
  el("salesReceipts").replaceChildren();
  el("salesResult").textContent = "Reading TRIX profile…";
  try {
    const response = await fetch(`/api/profile-sales?receipts=1&profile=${encodeURIComponent(name)}`,{signal:AbortSignal.timeout(35000)});
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "Profile unavailable.");
    if (request !== salesRequest) return;
    const amount = sol => sol == null ? "Unavailable" : `${formatSol(Number(sol))} SOL`;
    // TRIX's earnings tab derives coin fees as the remainder of its creator total.
    const components = [data.creatorFeesSol,data.artworkSol,data.totalSol];
    const coinFees = components.every(value => value != null && Number.isFinite(Number(value)))
      ? Math.max(0,Number(data.creatorFeesSol)-Number(data.artworkSol)-Number(data.totalSol)) : null;
    el("salesResult").textContent = `@${data.username} · Public TRIX profile`;
    const flow = sources["trix.packflow"];
    const combined = [...recentPayouts(flow),...(data.payoutScan?.rows || [])].filter(row => data.wallet && row.seller === data.wallet);
    const rows = [...new Map(combined.map(row => [`${row.signature}:${row.index}`,row])).values()].sort((a,b) => Date.parse(b.at)-Date.parse(a.at));
    const receiptsAvailable = data.payoutScan?.complete || rows.length > 0;
    const paid = rows.reduce((sum,row) => sum + row.lamports,0) / 1e9;
    el("salesReceipts").innerHTML = `<div class="revenue-breakdown">
      <section class="revenue-panel">
        <h3>Creator revenue</h3><strong class="revenue-total">${esc(amount(data.creatorFeesSol))}</strong><small>TRIX-reported creator total</small>
        <dl>
          <div><dt>Artwork royalties</dt><dd>${esc(amount(data.artworkSol))}</dd></div>
          <div><dt>Card-sales credit</dt><dd>${esc(amount(data.totalSol))}</dd></div>
          <div><dt>Coin creator fees <small>Derived from TRIX’s breakdown</small></dt><dd>${esc(amount(coinFees))}</dd></div>
        </dl>
        <small>Artwork counters: buyback ${esc(amount(data.artworkBuybackSol))} · void ${esc(amount(data.artworkVoidSol))}. Shown separately.</small>
        <small>Card-sales credit is a profile total; shop sellbacks by artwork and coin are below.</small>
      </section>
      <section class="revenue-panel revenue-sellbacks">
        <h3>Personal shop sellbacks</h3><strong class="revenue-total">${receiptsAvailable ? esc(amount(paid)) : "Unavailable"}</strong><small>Verified wallet payouts · past 120 hours</small>
        <p>${receiptsAvailable ? `${rows.length} payout receipts. ${data.payoutScan?.complete ? "Wallet check complete." : "Partial coverage."}` : "Wallet check incomplete; total unknown."}</p>
      </section></div><div id="creatorSalesTable">${renderCreatorCardSales(data)}</div>
      <p>${link(`https://www.trix.market/profile/${encodeURIComponent(data.username)}`,"Open TRIX profile")} · <a href="#soldCards">View verified sale images across all profiles</a></p><div class="tiles" id="profilePayoutRows"></div>`;
    renderList("profilePayoutRows",rows,row => `<article><strong>${esc(formatSol(row.lamports / 1e9))} SOL</strong><small>${esc(row.at)}</small>${link(`https://solscan.io/tx/${encodeURIComponent(row.signature)}`,`Receipt · instruction ${row.index}`)}</article>`);
    el("creatorSalesTable").onchange = event => {
      if (event.target.id !== "creatorSalesRange") return;
      el("creatorSalesTable").innerHTML = renderCreatorCardSales(data,event.target.value === "all");
      el("creatorSalesRange").closest("details").open = true;
      el("creatorSalesRange").focus();
    };
  } catch (error) {
    if (request === salesRequest) el("salesResult").textContent = error.message || "Profile unavailable.";
  }
}
const profilePicker = el("salesProfile");
profilePicker.onchange = () => loadProfileSales();
el("salesProfileForm").onsubmit = event => {
  event.preventDefault();
  loadProfileSales(el("salesQuery").value.trim() || profilePicker.value);
};
try {
  const response = await fetch("/api/status",{cache:"no-store",signal:AbortSignal.timeout(20000)});
  if (!response.ok) throw new Error("Snapshot unavailable");
  const data = await response.json();
  if (!data.latest?.sources) throw new Error("No source readings");
  sources = data.latest.sources;
} catch { /* Use the dated market comparison below. */ }
const profileNames = new Set(["Bologna","UmpaLumpa"]);
const packFlow = sources["trix.packflow"];
for (const profile of [...Object.values(packFlow?.profiles || {}), ...Object.values(sources["trix.geoff"]?.topMemers?.profiles || {})]) {
  if (profile?.username) profileNames.add(profile.username);
}
const options = [...profileNames].sort((a,b) => a.localeCompare(b)).map(name => new Option(`@${name}`,name));
for (const wallet of new Set(recentPayouts(packFlow).map(row => row.seller))) {
  if (wallet && !packFlow.profiles?.[wallet]?.username) options.push(new Option(wallet,wallet));
}
profilePicker.replaceChildren(...options);
profilePicker.value = "Bologna";
const walletsByName = new Map(Object.entries(packFlow?.profiles || {}).map(([wallet,p]) => [p.username,wallet]));
el("salesQuery").oninput = () => {
  const query = el("salesQuery").value.trim().replace(/^@/,"").toLowerCase();
  const matches = options.filter(o => `${o.value} ${walletsByName.get(o.value) || ""}`.toLowerCase().includes(query));
  const previous = profilePicker.value;
  profilePicker.replaceChildren(...matches);
  if (matches.some(o => o.value === previous)) {
    profilePicker.value = previous;
  } else if (matches.length) {
    loadProfileSales();
  } else {
    salesRequest++;
    el("salesResult").textContent = "No matching saved profiles. Use Look up profile to search TRIX directly.";
    el("salesReceipts").replaceChildren();
  }
};
loadProfileSales();
const listingSource = sources["trix.cardlistings"];
let savedUnlisted;
if (!listingSource?.ok || listingSource.stale || !listingSource.marketComplete || !Array.isArray(listingSource.inventory?.listedMints)) {
  try {
    const response = await fetch("/30k-unlisted-snapshot.json",{signal:AbortSignal.timeout(10000)});
    if (response.ok) savedUnlisted = await response.json();
  } catch { /* Individually verified card details remain available. */ }
}
showSnapshot(sources,savedUnlisted);
function revealSection() {
  const target = el(location.hash.slice(1));
  if (!target) return;
  if (target.id === "sales") el("soldToHouse").open = true;
  for (let node = target; node; node = node.parentElement) {
    if (node.tagName === "DETAILS") node.open = true;
  }
  target.scrollIntoView();
}
window.addEventListener("hashchange",revealSection);
if (!Object.keys(sources).length) el("stamp").textContent = `Live snapshot unavailable. Listing check: ${savedUnlisted?.checkedAt || marketCheckedAt}.`;
revealSection();
