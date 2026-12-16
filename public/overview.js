import { evidenceState, EVIDENCE_WINDOW } from "./evidence.js";
const esc = (v) => String(v ?? "—").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
export function compactChange(value) {
  return String(value ?? "").replace(/(?<![\w.])-?\d+\.\d{4,}(?![\w.])/g, (raw) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || Math.abs(n) >= Number.MAX_SAFE_INTEGER) return raw;
    if (n !== 0 && Math.abs(n) < 0.001) return n > 0 ? "<0.001" : ">-0.001";
    return `≈${n.toLocaleString("en-US", { maximumFractionDigits: 3 })}`;
  });
}
const groups = [["Geoff","geoff.","https://www.geoff.ai/"],["StackNet","stacknet.","https://stacknet.magma-rpc.com/health"],["TRIX","trix.","https://trix.market/"],["DIBZI","dibzi.","https://dibzi.ai/"],["SIM","sim.","https://sim.tech/"],["AZY","azy.","https://azy.life/"],["MAGMA","magma.","https://opensea.io/collection/the-simulation-958481099"]];
const link = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>`;
const localPackArt = {
  grail: "/pack-art/grail-fae8f0b590bc6f73cc1f.webp",
  base: "/pack-art/base-68ba406bb54c0152caed.webp",
  hype: "/pack-art/hype-5d856152021f89a3cded.webp",
  viral: "/pack-art/viral-835f33d9aa6157cfb7dc.webp",
};
export function packSalesFeed(flow, packArt = {}, now = Date.now(), coinBuys = [], marketSales = []) {
  const packAvailable = ["CURRENT", "DELAYED"].includes(evidenceState(flow, now));
  if (!marketSales.length && !coinBuys.length && !packAvailable && !flow?.payouts?.length && !flow?.sellbackScan?.ok) return "Sales feed unavailable.";
  const tiles = [];
  for (const sale of marketSales) {
    const at = Date.parse(sale.at);
    if (!(at >= now - EVIDENCE_WINDOW && at <= now && Number.isFinite(sale.sol) && sale.sol > 0)) continue;
    const title = `${sale.symbol || "TRIX"} ${sale.item}`;
    const image = /^https:\/\//.test(sale.image || "") ? `<i><img loading="lazy" src="${esc(sale.image)}" alt="${esc(title)}"></i>` : "";
    const amount = `${sale.sol < .001 ? "<0.001" : sale.sol.toFixed(3)} SOL`;
    const price = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sale.signature || "") ? link(`https://solscan.io/tx/${sale.signature}`, amount) : esc(amount);
    const buyer = sale.buyer ? link(`https://www.trix.market/profile/${encodeURIComponent(sale.buyer)}`, `@${sale.buyer}`) : "unreported";
    tiles.push({ at: sale.at, sol: sale.sol, id: `market:${encodeURIComponent(sale.id)}`, style: "market-sale",
      body: `${image}<span><small>MARKET SALE · TRIX reported</small><b>${esc(title)}</b><small>${price} · ${esc(new Date(at).toISOString().slice(11,19))} UTC</small><small>Buyer ${buyer}</small></span>` });
  }
  function participant(wallet) {
    if (!wallet) return "unavailable";
    const name = flow?.profiles?.[wallet]?.username;
    if (!name) return esc(`${wallet.slice(0, 5)}…${wallet.slice(-4)}`);
    return link(`https://www.trix.market/profile/${encodeURIComponent(name)}`, `@${name}`);
  }
  for (const b of coinBuys) {
    const at = Date.parse(b.at);
    if (!(at >= now - EVIDENCE_WINDOW && at <= now && Number.isFinite(b.received) && b.received > 0) ||
        !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(b.signature) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.mint)) continue;
    const quantity = b.received < .001 ? "<0.001" : b.received.toLocaleString("en-US", { maximumFractionDigits: 3 });
    const buyer = b.username ? link(`https://www.trix.market/profile/${encodeURIComponent(b.username)}`, `@${b.username}`) : participant(b.wallet);
    tiles.push({ at: b.at, sol: 0, id: `${b.signature}:${b.mint}`, style: "coin-buy", body:
      `<span><small>COIN BUY · ${esc(new Date(at).toISOString().slice(11,19))} UTC</small><b>${link(`https://solscan.io/token/${b.mint}`, b.symbol ? `$${b.symbol}` : b.mint)}</b><small>Buyer ${buyer}</small><small>${link(`https://solscan.io/tx/${b.signature}`, `${quantity} received`)}</small></span>` });
  }
  const payoutRows = (flow?.payouts || []).filter(p => Date.parse(p.at) >= now - EVIDENCE_WINDOW && Date.parse(p.at) <= now &&
    Number.isSafeInteger(p.lamports) && p.lamports > 0 && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(p.signature));
  for (const p of payoutRows) {
    const amount = p.lamports < 1000000 ? "<0.001" : (p.lamports / 1e9).toFixed(3);
    tiles.push({ at: p.at, sol: p.lamports / 1e9, id: `${p.signature}:${Number(p.index)}`, style: "shop-payout", body: `<span><small>SHOP BUYBACK · ${esc(new Date(p.at).toISOString().slice(11,19))} UTC</small><b title="${p.lamports} lamports">${link(`https://solscan.io/tx/${p.signature}`, `${amount} SOL`)}</b><small>Paid ${participant(p.seller)}</small><small title="The payout identifies the recipient and amount, not a verified card mint or rip ID.">Sold card unknown · no art match</small></span>` });
  }
  for (const r of packAvailable ? flow.records || [] : []) {
    const time = Date.parse(r?.at);
    if (!(time <= now && time >= now - EVIDENCE_WINDOW) || !Number.isSafeInteger(r.packs) || r.packs < 1 ||
        !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(r.signature) || !Array.isArray(r.lamports) || r.lamports.length !== 2 ||
        !r.lamports.every(n => Number.isSafeInteger(n) && n > 0)) continue;
    const sol = (r.lamports[0] + r.lamports[1]) / 1e9;
    const buyer = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(r.buyer || "") ? r.buyer : null;
    const tiers = (r.tiers || []).filter(t => Object.hasOwn(localPackArt, t));
    const art = tiers.map(t => {
      const remote = packArt[t];
      const knownImage = localPackArt[t].split("-").pop().replace(".webp", ".png");
      const url = /^https:\/\//.test(remote || "") && !remote.endsWith("/" + knownImage) ? remote : localPackArt[t];
      return `<img src="${esc(url)}" alt="${t} pack" decoding="async">`;
    }).join("");
    const tierLabel = (r.tiers || []).map(t => tiers.includes(t) ? t[0].toUpperCase() + t.slice(1) : "unknown tier").join(" / ");
    tiles.push({ at: r.at, sol, id: `${r.signature}:pack`, style: "pack-purchase", body: `${art ? `<i>${art}</i>` : ""}<span><small>PACK BUY</small><b>${r.packs} pack${r.packs === 1 ? "" : "s"} · ${esc(tierLabel || "tier unknown")}</b><small>Buyer ${participant(buyer)}</small><small>${link(`https://solscan.io/tx/${r.signature}`, `${sol < 0.001 ? "<0.001" : sol.toFixed(3)} SOL paid`)}</small></span>` });
  }
  tiles.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  // Spread replays around one circuit. Originals retain their chronological order.
  const circuit = [];
  for (const [position, tile] of tiles.entries()) {
    const appearances = tiles.length < 2 ? 1 : tile.sol >= 10 ? 3 : tile.sol >= 1 ? 2 : 1;
    for (let n = 0; n < appearances; n++) {
      circuit.push({ tile, n, position: (position + n * tiles.length / appearances) % tiles.length });
    }
  }
  return circuit.sort((a, b) => a.position - b.position || a.n - b.n)
    .map(({ tile, n }) => `<div class="sale-tile ${tile.style}" data-receipt="${tile.id}:${n}">${tile.body}${n ? '<small class="receipt-replay">Replay</small>' : ""}</div>`)
    .join("") || "No purchases or shop buybacks observed in the current sample.";
}
let lastPackSales = "";
let lastPullBoard = "";
export function renderRankedPulls(board, now = Date.now()) {
  const elapsed = now - Date.parse(board?.checkedAt);
  if (!(elapsed >= 0 && elapsed <= 15 * 60000) || !Array.isArray(board?.rows)) return "Current TRIX rankings unavailable.";
  const rows = board.rows.filter(r => Number.isInteger(r?.rank) && r.rank >= 1 && r.rank <= 10).sort((a,b) => a.rank - b.rank);
  return rows.map(r => {
    const symbol = r.coinSymbol ? `$${r.coinSymbol}` : "Ranked pull";
    const player = /^[\w-]+$/.test(r.player || "") ? link(`https://www.trix.market/profile/${encodeURIComponent(r.player)}`, `@${r.player}`) : esc(r.player);
    const image = /^https:\/\//i.test(r.imageUrl || "") ? `<a href="${esc(r.imageUrl)}" target="_blank" rel="noopener noreferrer"><img src="${esc(r.imageUrl)}" alt="${esc(symbol)} ranked pull" loading="lazy" decoding="async"></a>` : "";
    const value = board.showValue && Number.isFinite(r.valueSol) && r.valueSol >= 0 ? `<b>${r.valueSol > 0 && r.valueSol < .001 ? "&lt;0.001" : r.valueSol.toFixed(3)} SOL</b>` : "";
    return `<article>${image}<div><strong>#${r.rank} ${esc(symbol)}</strong><small>${player}</small><small>${esc([r.rarity, r.packLevel, board.round != null && `Round ${board.round}`].filter(Boolean).join(" · "))}</small>${value}</div></article>`;
  }).join("") || "No ranked pulls reported.";
}
let feedSources;
function updateSalesRail() {
  const rail = document.getElementById("packSalesRail");
  if (!rail || !feedSources) return;
  const flow = feedSources["trix.packflow"];
  const scan = flow?.sellbackScan;
  const coverage = document.getElementById("sellbackCoverage");
  if (coverage) coverage.textContent = !scan?.ok ? "Live scan unavailable · observed receipts only." :
    scan.end ? "Catching up on finalized receipts." : `Live scan through slot ${scan.through} · earlier history sampled.`;
  const money = feedSources["trix.money"];
  const html = packSalesFeed(flow, feedSources["trix.packmints"]?.packArt, Date.now(), money?.coinBuys, money?.marketSales);
  if (html === lastPackSales) return;
  const left = rail.getBoundingClientRect().left;
  const anchor = rail.scrollLeft > 1 && [...rail.children].find(el => el.getBoundingClientRect().right > left);
  const offset = anchor && anchor.getBoundingClientRect().left;
  const template = document.createElement("template");
  template.innerHTML = html;
  const retained = new Map([...rail.children].filter(el => el.dataset.receipt).map(el => [el.dataset.receipt, el]));
  let cursor = rail.firstChild;
  for (const next of [...template.content.childNodes]) {
    const existing = next.dataset?.receipt && retained.get(next.dataset.receipt);
    const node = existing && existing.isEqualNode(next) ? existing : next;
    if (node !== cursor) rail.insertBefore(node, cursor);
    cursor = node.nextSibling;
  }
  while (cursor) { const obsolete = cursor; cursor = cursor.nextSibling; obsolete.remove(); }
  if (anchor?.dataset?.receipt) {
    const el = [...rail.children].find(el => el.dataset.receipt === anchor.dataset.receipt);
    if (el) rail.scrollLeft += el.getBoundingClientRect().left - offset;
  }
  lastPackSales = html;
}
const age = (at) => {
  const minutes = (Date.now() - Date.parse(at)) / 60000;
  return !Number.isFinite(minutes) || minutes < 0 ? "age unknown" : minutes < 1 ? "just checked" : minutes < 60 ? `${Math.floor(minutes)}m ago` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
};
export function initOverview() {
  const rail = document.getElementById("packSalesRail");
  const loop = document.getElementById("salesLoop");
  if (rail && loop) {
    const showLinkedReceipts = () => {
      if (location.hash === "#packSalesTitle") rail.closest("details").open = true;
    };
    window.addEventListener("hashchange",showLinkedReceipts);
    showLinkedReceipts();
    rail.addEventListener("error", e => {
      const img = e.target;
      if (img.tagName === "IMG") img.replaceWith(document.createTextNode(img.alt));
    }, true);
    let paused = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const label = () => { loop.textContent = paused ? "Play loop" : "Pause loop"; };
    label();
    loop.onclick = () => { paused = !paused; label(); };
    window.setInterval(() => {
      if (paused || document.hidden || !rail.clientWidth || rail.matches(":hover, :focus-within") || rail.scrollWidth <= rail.clientWidth) return;
      const left = rail.getBoundingClientRect().left;
      const next = [...rail.children].find(el => el.getBoundingClientRect().left > left + 2);
      if (!next || rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1) rail.scrollLeft = 0;
      else rail.scrollBy({ left: next.getBoundingClientRect().left - left, behavior: "smooth" });
    }, 3000);
  }
  document.querySelector(".desk-intro").insertAdjacentHTML("afterend", '<section id="glance" aria-label="Public visibility overview"><div id="sourceStrip" class="source-strip"></div><div id="latestSignal" class="latest-signal"></div><div class="glance-heading"><div><p class="eyebrow">THE LIVE DESK / OVERVIEW</p><h2>Signals at a glance<span>.</span></h2></div><a href="#diagnosticsWorkspace">Source health ↗</a></div><div id="quickFacts" class="quick-facts"></div><div id="packActivity" class="pack-activity"></div><details class="data-disclosure"><summary>TRIX winner routes · access check, Nov 17</summary><p>The client routes <a href="https://www.trix.market/cards/winners" target="_blank" rel="noopener noreferrer">winners</a>, <a href="https://www.trix.market/cards/winners/above-%241k" target="_blank" rel="noopener noreferrer">above $1k</a> and <a href="https://www.trix.market/cards/winners/above-%2410k" target="_blank" rel="noopener noreferrer">above $10k</a> map to an admin sign-in component. No winner data or payout amounts were publicly verified. Route names are not proof of winners or a release date.</p></details><div class="glance-heading changes-heading"><div><p class="eyebrow">THE LATEST / PUBLIC SOURCES</p><h2>What changed<span>.</span></h2></div><span>LAST 24 HOURS</span></div><div id="quickChanges"></div></section>');
  const briefing = document.querySelector(".stacknet-brief");
  const foldGlance = (title, ...nodes) => {
    const fold = document.createElement("details");
    fold.className = "art-fold";
    const summary = document.createElement("summary");
    summary.textContent = title;
    nodes[0].before(fold);
    fold.append(summary,...nodes);
  };
  foldGlance("Network & market statistics", document.querySelector("#glance .glance-heading"), document.getElementById("quickFacts"), document.getElementById("packActivity"), document.querySelector("#glance .data-disclosure"));
  foldGlance("What changed · last 24 hours", document.querySelector("#glance .changes-heading"), document.getElementById("quickChanges"));
  if (briefing) { const fold = document.createElement("details"); fold.className = "briefing-fold"; fold.innerHTML = "<summary>Research archive · Stacknet calculator</summary>"; briefing.before(fold); fold.append(briefing); }
  for (const [selector,title] of [[".metrics","Public network measurements"],["#trixDesk","TRIX · open full market desk"],["#dibziDesk","DIBZI · open full auction desk"],[".dibzi-about","About DIBZI · editorial brief"],[".dibzi-sales","Top sales · historical ranking"],["#simDesk","SIM · open the simulation desk"],[".audio-lab","Experiments · local audio synthesizer"]]) {
    const node = document.querySelector(selector);
    if (!node) continue;
    const details = document.createElement("details"); details.className = "section-fold overview-fold";
    const summary = document.createElement("summary"); summary.textContent = title;
    node.before(details); details.append(summary,node);
  }
  renderOverview(null, []);
}
export function generationWatch(source, matches = [], now = Date.now()) {
  if (!Array.isArray(source?.records)) return { summary: "GEOFF POSSIBLE · past 420 hours", html: "<p>Generation history unavailable.</p>" };
  const history = source.records.filter(g => g.id && Number.isFinite(Date.parse(g.createdAt)) && Date.parse(g.createdAt) <= now)
    .sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const recent = history.filter(g => Date.parse(g.createdAt) > now - 86400000);
  const stamp = at => Number.isFinite(Date.parse(at)) ? new Date(at).toISOString().replace("T"," ").slice(0,19) + " UTC" : "time unknown";
  const receipt = sig => /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sig || "") ? link(`https://solscan.io/tx/${sig}`, "Payment") : "";
  const cardLink = c => link(`https://www.trix.market/shop/c/${encodeURIComponent(c.ripId)}`, [c.symbol,c.tier,c.round != null && `Round ${c.round}`].filter(Boolean).join(" · ") || "Card");
  const labeled = recent.filter(g => !g.inferred);
  const candidates = history.filter(g => g.inferred && Date.parse(g.createdAt) > now-420*3600000);
  const older = history.filter(g => g.inferred && Date.parse(g.createdAt) <= now-420*3600000);
  const postIds = new Map((source.topMemers?.entries || []).filter(entry => entry[4]).map(entry => [entry[0], entry[4]]));
  function list(title, records) {
    const items = records.map(g => {
      const postId = g.postId || postIds.get(g.id);
      const postUrl = postId && `https://www.trix.market/posts/${encodeURIComponent(postId)}`;
      const preview = /^https:\/\//i.test(g.imageUrl || "") ? `<img loading="lazy" decoding="async" src="${esc(g.imageUrl)}" alt="Generation ${esc(g.id)}">` : "";
      const image = postUrl ? `<a href="${esc(postUrl)}" target="_blank" rel="noopener noreferrer">${preview}<small>Like or comment on TRIX ↗</small></a>` : preview || "<small>Preview unavailable</small>";
      const cards = matches.filter(c => c.generationId === g.id && c.imageUrl === g.imageUrl);
      return `<li>${image}<details><summary><time>${esc(stamp(g.createdAt))}</time></summary>${receipt(g.txSignature)}<br><code>${esc(g.id)}</code>${cards.length ? `<br>${cards.map(cardLink).join(" · ")}` : ""}</details></li>`;
    }).join("");
    return items ? `<ul class="generation-list" aria-label="${title}">${items}</ul>` : "<p>No matching art observed in this window.</p>";
  }
  const oldCards = matches.slice(0,10).map(c => `<li>${cardLink(c)} · ${c.inferred ? "payment-route candidate" : "TRIX-labeled Geoff"} · generated ${esc(stamp(c.generatedAt))} · matched ${esc(stamp(c.observedAt))} · ${receipt(c.signature)}</li>`);
  return {
    summary: `GEOFF POSSIBLE · past 420 hours · ${candidates.length} observed`,
    html: `<small>Last successful scan ${esc(stamp(source.checkedAt))}${source.stale || !source.ok ? " · retained history" : ""}. A matching payment route alone does not identify the generator.</small>` +
      list("Provider unknown · matching payment route", candidates) +
      (older.length ? `<details><summary>Older possible GEOFF art (${older.length})</summary>${list("Older payment-route matches",older)}</details>` : "") +
      `<details><summary>TRIX-labeled GEOFF · past 24 hours (${labeled.length})</summary>${list("TRIX-labeled Geoff", labeled)}</details>` +
      `<details><summary>${matches.length} retained card matches</summary><small>Exact generation ID, image and card mint checks. Older art can be reused.</small><ul>${oldCards.join("")}</ul></details>`,
  };
}
let lastWatchHtml;
let timelineSnapshot;
let timelineEvidence;
export const memeGridBatch = 64;
let timelineLimit = memeGridBatch;
function updateCreatorTimeline(snapshot, evidence) {
  const panel = document.getElementById("creatorTimeline");
  if (!panel) return;
  const select = document.getElementById("memeCreator");
  const search = document.getElementById("memeQuery");
  const more = document.getElementById("moreMemes");
  const container = document.getElementById("memeTimelineRows");
  function render() {
    if (!panel.open) return;
    const entries = timelineSnapshot?.entries || [];
    const people = new Map();
    const name = id => timelineSnapshot?.profiles?.[id]?.username || id;
    for (const [,user] of entries) people.set(user, (people.get(user) || 0) + 1);
    const query = search.value.trim().replace(/^@/,"").toLowerCase();
    const matches = id => !query || `${name(id)} ${id}`.toLowerCase().includes(query);
    const selected = people.has(select.value) && matches(select.value) ? select.value : "";
    const options = `<option value="">${query ? "All matching creators" : "All observed creators"}</option>` + [...people].filter(([id]) => matches(id)).sort(([a],[b]) => name(a).localeCompare(name(b))).map(([id,n]) =>
      `<option value="${esc(id)}">${esc(name(id))} (${n})</option>`).join("");
    if (options !== select.dataset.options) {
      select.innerHTML = options;
      select.dataset.options = options;
      select.value = selected;
    }
    const filtered = entries.filter(([,user]) => selected ? user === selected : matches(user));
    const byId = new Map((timelineEvidence || []).map(record => [record.id, record]));
    container.innerHTML = filtered.slice(0,timelineLimit).map(([id,user,at,image,postId,,generator]) => {
      const url = /^https:\/\//i.test(image || "") ? image : /^original\.(png|jpg|jpeg|webp)$/i.test(image || "")
        ? `https://trix-are-for-kids.atl1.cdn.digitaloceanspaces.com/trix/generated/${encodeURIComponent(id)}/${image}` : null;
      const username = timelineSnapshot?.profiles?.[user]?.username;
      const preview = url ? `<img loading="lazy" decoding="async" src="${esc(url)}" alt="Meme ${esc(id)}">` : "";
      const post = postId
        ? `<a href="https://www.trix.market/posts/${esc(encodeURIComponent(postId))}" target="_blank" rel="noopener noreferrer">${preview}<small>Like or comment on TRIX ↗</small></a>`
        : `${preview}<small>No matching post found yet</small>`;
      const record = byId.get(id);
      const possible = !generator && record?.inferred;
      const labeled = generator ? generator === "geoff" : record && !record.inferred;
      const flag = possible || labeled ? `<small><strong>${possible ? "Possible GEOFF" : "TRIX-labeled GEOFF"}</strong>${possible ? " · payment route matched; provider unknown" : ""}</small>` : "";
      return `<article>${post}${flag}<div>${link(`https://www.trix.market/profile/${encodeURIComponent(username || user)}`, username ? `@${username}` : user)}<small>${esc(new Date(at).toISOString().replace("T"," ").slice(0,19))} UTC</small></div></article>`;
    }).join("") || "No observed images in this window.";
    more.hidden = timelineLimit >= filtered.length;
  }
  if (!panel.ontoggle) {
    panel.ontoggle = render;
    select.onchange = () => { timelineLimit = memeGridBatch; render(); };
    search.oninput = () => { select.value = ""; timelineLimit = memeGridBatch; render(); };
    more.onclick = () => { timelineLimit += memeGridBatch; render(); };
  }
  if (timelineSnapshot !== snapshot || timelineEvidence !== evidence) {
    timelineSnapshot = snapshot;
    timelineEvidence = evidence;
    render();
  }
}
export function renderCreatorActivity(snapshot, timestamps, { fitSample = false } = {}) {
  const end = Date.parse(snapshot?.checkedAt);
  if (!Number.isFinite(end) || !Array.isArray(timestamps)) return "Creator observations unavailable.";
  const day = 86400000;
  const windowDays = Number.isInteger(snapshot.windowDays) && snapshot.windowDays > 0 ? Math.min(snapshot.windowDays,31) : 1;
  const oldest = snapshot.capped || (fitSample && !snapshot.calendarDays) ? Date.parse(snapshot.oldestAt) : NaN;
  const axisEnd = snapshot.calendarDays ? Math.floor(end/day)*day : end;
  const days = fitSample && oldest <= axisEnd && !snapshot.calendarDays
    ? Math.min(windowDays,Math.floor((axisEnd-oldest)/day)+1)
    : windowDays;
  const bins = Array(days).fill(0);
  for (const at of timestamps) {
    if (!Number.isFinite(at) || at > end) continue;
    const bucket = snapshot.calendarDays ? Math.floor(at/day)*day : at;
    const elapsed = axisEnd-bucket;
    if (elapsed >= 0 && elapsed < days*day) bins[days-1-Math.floor(elapsed/day)]++;
  }
  const peak = Math.max(1,...bins);
  return bins.map((count,i) => {
    const date = new Date(axisEnd-(days-1-i)*day);
    const label = date.toISOString().slice(0,10);
    const missing = date.getTime() < oldest;
    const partial = !missing && date.getTime()-day < oldest;
    const title = snapshot.calendarDays ? `${label} UTC${i === days-1 ? " · day in progress" : ""}` : `24h ending ${date.toISOString()}`;
    return `<div title="${title}${missing ? " · outside retained sample" : partial ? " · partial sample" : ""}"><span>${missing ? "—" : count.toLocaleString("en-US")+(partial ? "*" : "")}</span><i style="height:${Math.round(54*count/peak)}px"></i><small>${label.slice(5)}</small></div>`;
  }).join("");
}

let chartRequest;
function updateMemerChart(snapshot) {
  const chart = document.getElementById("memerChart");
  if (!chart) return;
  const select = document.getElementById("memerChartCreator");
  const coverage = document.getElementById("memerChartCoverage");
  const rows = Array.isArray(snapshot?.rows) ? snapshot.rows.slice(0,10) : [];
  const selected = select.value;
  const options = '<option value="">All observed creators</option>' + rows.map(r =>
    `<option value="${esc(r.user)}">${esc(r.username ? `@${r.username}` : r.user.slice(0,8))}</option>`).join("");
  if (select.dataset.options !== options) {
    select.innerHTML = options;
    select.dataset.options = options;
    if (rows.some(r => r.user === selected)) select.value = selected;
  }
  function render() {
    const user = select.value;
    const showSample = message => {
      const timestamps = snapshot?.entries?.filter(([,id]) => !user || user === id).map(([, ,at]) => at);
      chart.innerHTML = renderCreatorActivity(snapshot,timestamps);
      coverage.textContent = snapshot?.capped ? `${message} Shared sample starts ${snapshot.oldestAt?.slice(0,10) || "at an unknown time"} UTC. — outside coverage; * partial.` : message;
    };
    if (!user) {
      chartRequest = null;
      showSample("Shared creator sample · counts are observed images.");
      return;
    }
    if (chartRequest?.user === user && Date.now()-chartRequest.started < 60000) return;
    const request = {user,started:Date.now()};
    chartRequest = request;
    showSample("Loading the creator’s TRIX feed…");
    fetch(`/api/creator-activity?id=${encodeURIComponent(user)}`,{signal:AbortSignal.timeout(15000)})
      .then(response => {
        if (!response.ok) throw Error();
        return response.json();
      }).then(data => {
        if (chartRequest !== request) return;
        chart.innerHTML = renderCreatorActivity(data,data.timestamps);
        const period = `${data.timestamps.length.toLocaleString("en-US")} images over ${data.windowDays} UTC days${data.calendarDays ? " including today" : ""}`;
        const fullFeed = Number.isSafeInteger(data.publicFeedTotal) ? ` · ${data.publicFeedTotal.toLocaleString("en-US")} in the public feed across all dates` : "";
        coverage.textContent = `${period}${fullFeed} · art made by this creator across all coins.`;
      }).catch(() => {
        if (chartRequest === request) showSample("Creator feed unavailable · showing retained sample.");
      });
  }
  select.onchange = render;
  render();
}

export function renderOverview(latest, events = []) {
  const sources = latest?.sources || {};
  updateCreatorTimeline(sources["trix.geoff"]?.topMemers, sources["trix.geoff"]?.records);
  const memers = document.getElementById("topMemers");
  const creatorLead = document.getElementById("creatorLead");
  const sample = sources["trix.geoff"]?.topMemers;
  if (creatorLead) creatorLead.textContent = sample ? `${sample.people} creators · ${sample.images.toLocaleString("en-US")} images sampled` : "Sample unavailable";
  if (memers) {
    const m = sources["trix.geoff"]?.topMemers;
    memers.innerHTML = !Array.isArray(m?.rows) ? "Creator observations unavailable." :
      `<small>${m.capped ? "Ranked within the newest retained images" : m.windowDays === 14 ? "Rolling 14-day sample" : "24-hour sample"} ending ${esc(m.checkedAt)} · ${esc(m.images)} distinct images by ${esc(m.people)} users${m.oldestAt ? ` · oldest retained image ${esc(m.oldestAt.slice(0,10))}` : ""}. Select a creator below for their public feed totals.</small><ol>${m.rows.map(r =>
        `<li>${r.username ? link(`https://www.trix.market/profile/${encodeURIComponent(r.username)}`, `@${r.username}`) : link(`https://www.trix.market/profile/${encodeURIComponent(r.user)}`, r.user.slice(0,8))} <b>${esc(r.count)}</b></li>`).join("")}</ol>`;
  }
  updateMemerChart(sources["trix.geoff"]?.topMemers);
  const watch = document.getElementById("geoffEvidence");
  if (watch) {
    const { summary, html } = generationWatch(sources["trix.geoff"], sources["trix.cardlistings"]?.geoffCards);
    document.querySelector("#geoffWatch summary").textContent = summary;
    if (html !== lastWatchHtml) { watch.innerHTML = html; lastWatchHtml = html; }
  }
  const ranking = sources["trix.rankedpulls"] ?? sources["trix.packflow"]?.rankedPulls;
  const stateLine = document.getElementById("trixRoundState");
  if (stateLine) {
    const m = sources["trix.packmints"];
    const ageMs = Date.now() - Date.parse(m?.dataUpdatedAt);
    if (m?.ok && !m.stale && ageMs >= 0 && ageMs <= 15 * 60000 && Number.isInteger(m.round)) {
      const offers = (m.offers || []).filter(p => p.isNew).map(p => `New in shop: ${p.name || p.tier}${Number.isFinite(p.priceSol) ? ` · ${p.priceSol.toFixed(3)} SOL` : ""}${p.soldOut ? " · sold out" : ""}`);
      stateLine.textContent = [`Shop round ${m.round} · ${m.roundStatus || "status pending"}`,
        ranking?.round != null && `Rankings: round ${ranking.round}`, ...offers].filter(Boolean).join(" | ");
    } else stateLine.textContent = "Current shop round not confirmed.";
  }
  const board = document.getElementById("rankedPulls");
  if (board) {
    const html = renderRankedPulls(ranking);
    if (html !== lastPullBoard) { board.innerHTML = html; lastPullBoard = html; }
  }
  feedSources = sources;
  updateSalesRail();
  document.getElementById("sourceStrip").innerHTML = groups.map(([title,prefix,url]) => {
    const rows = Object.entries(sources).filter(([id]) => id.startsWith(prefix));
    const current = rows.filter(([,s]) => evidenceState(s) === "CURRENT").length;
    const state = rows.length && current === rows.length ? "CURRENT" : current ? "PARTIAL" : "UNAVAILABLE";
    return `<article><h3>${link(url,title)}</h3><b>${state}</b><small>${current}/${rows.length} checks current · not service guarantees</small><details><summary>Source status</summary>${rows.map(([id,s]) => `<p>${esc(id)}<br><strong>${evidenceState(s)}</strong> · HTTP ${esc(s.status)} · ${age(s.dataUpdatedAt || s.checkedAt)}</p>`).join("") || "No observations"}</details></article>`;
  }).join("");
  const d = sources["dibzi.names"];
  const usable = d && ["CURRENT","DELAYED"].includes(evidenceState(d));
  const nft = sources["magma.eth"];
  const nftUsable = nft?.magmaSupplyVersion === 2 && ["CURRENT", "DELAYED"].includes(evidenceState(nft));
  const fmt = (n, digits = 0) => {
    if (!Number.isFinite(n)) return "unread";
    const precision = Math.min(3, digits);
    if (precision && n !== 0 && Math.abs(n) < 10 ** -precision) return n > 0 ? `<${(10 ** -precision).toFixed(precision)}` : `>-${(10 ** -precision).toFixed(precision)}`;
    return n.toLocaleString("en-US", { maximumFractionDigits: precision });
  };
  const current = (s) => ["CURRENT", "DELAYED"].includes(evidenceState(s));
  const docs = sources["geoff.docs.surface"], mining = sources["surface.mining"], azy = sources["azy.chain"];
  const gate = sources["trix.preorder"];
  const shop = current(gate) ? gate.shop : null;
  const packs = Array.isArray(shop?.levels) ? shop.levels : [];
  const hype = packs.find((p) => p.id === "hype"), viral = packs.find((p) => p.id === "viral");
  const price = (p) => {
    if (!Number.isSafeInteger(p?.priceLamports) || p.priceLamports < 0) return "—";
    if (p.priceLamports > 0 && p.priceLamports < 1000000) return "<0.001";
    return (p.priceLamports / 1e9).toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  };
  const exactPrice = (p) => Number.isSafeInteger(p?.priceLamports) && p.priceLamports >= 0 ? `${(p.priceLamports / 1e9).toFixed(9)} SOL` : "not reported";
  const flow = sources["trix.packflow"];
  const census = sources["trix.packcensus"];
  const receiptTiers = ["base", "hype", "viral"];
  if (Number.isSafeInteger(census?.counts?.grail)) receiptTiers.push("grail");
  const mints = sources["trix.packmints"];
  const treasury = sources["trix.holdings"];
  const listings = sources["trix.cardlistings"];
  const deposited = Array.isArray(flow?.depositsLamports24h) && flow.depositsLamports24h.length === 2 && flow.depositsLamports24h.every(Number.isSafeInteger)
    ? flow.depositsLamports24h.reduce((a, b) => a + b, 0) / 1e9 : null;
  const card = (title, value, note, src, target, action, exact = "") => `<article><h3><a href="#${target}" title="${esc(action)}">${esc(title)} ↗</a></h3><p class="glance-value"${exact ? ` title="${esc(exact)}" aria-label="${esc(exact)}"` : ""}>${esc(value)}</p><small>${esc(note)}</small><small class="fact-age">${esc(age(src?.dataUpdatedAt || src?.checkedAt))}</small></article>`;
  const now = Date.now();
  function paceCard(title, records, quantity) {
    if (!current(flow) || !Array.isArray(records)) return "";
    let hour = 0, quarter = 0;
    for (const r of records) {
      const elapsed = now - Date.parse(r?.at);
      if (!(elapsed >= 0 && elapsed < 3600000)) continue;
      const n = quantity(r);
      if (!Number.isSafeInteger(n) || n < 1) continue;
      hour += n;
      if (elapsed < 900000) quarter += n;
    }
    return card(title, `${fmt(hour)} observed / 60m`, `${fmt(quarter)} in last 15m · partial coverage`, flow, "packSalesTitle", "View receipts");
  }
  document.getElementById("quickFacts").innerHTML = [
    paceCard("Sellback pace", flow?.payouts, r => Number.isSafeInteger(r.lamports) && r.lamports > 0 ? 1 : 0),
    current(mints) && Number.isSafeInteger(mints.counts?.grail) && card("Grail packs", `${fmt(mints.counts.grail)} minted`,
      "TRIX shop mint counter",
      mints, "packActivity", "Inspect Grail activity"),
    paceCard("Pack purchase pace", flow?.records, r => r.packs),
    current(treasury) && Number.isFinite(treasury.pricedValue) && card("TRIX void treasury", `≈ ${fmt(treasury.pricedValue)} USDC`, [
      Number.isFinite(treasury.nativeSol) && `${fmt(treasury.nativeSol, 3)} SOL separately`,
      [treasury.priced, treasury.total].every(Number.isFinite) && `${fmt(treasury.priced)}/${fmt(treasury.total)} priced`,
    ].filter(Boolean).join(" · "), treasury, "trixDesk", "Inspect holdings"),
    current(listings) && Number.isSafeInteger(listings.count) && card("Card marketplace", `${fmt(listings.count)} listings`, Number.isFinite(listings.lowest) ? `Lowest ask ${fmt(listings.lowest, 3)} SOL` : "Public asks", listings, "trixDesk", "Inspect marketplace"),
    typeof shop?.open === "boolean" && card("TRIX pack shop", shop.open ? "Open" : "Closed", typeof gate.globalState?.canOpen === "boolean" ? `Opening ${gate.globalState.canOpen ? "enabled" : "disabled"}` : "Global shop gate", gate, "trixDesk", "Inspect shop"),
    current(flow) && Number.isSafeInteger(flow.packs24h) && card("Packs · last 24h", `${fmt(flow.packs24h)} observed`, deposited !== null ? `${fmt(deposited, 3)} SOL · partial scan` : "Partial scan", flow, "packActivity", "Inspect activity"),
    current(census) && receiptTiers.every(t => Number.isSafeInteger(census.counts?.[t])) && card("Pack receipts by tier", receiptTiers.map(t => fmt(census.counts[t])).join(" / "), `${receiptTiers.map(t => t[0].toUpperCase() + t.slice(1)).join(" / ")}${census.counts.unknown ? ` · ${fmt(census.counts.unknown)} unclassified` : ""}`, census, "packActivity", "Inspect receipts"),
    [hype, viral].every(p => Number.isSafeInteger(p?.priceLamports) && p.priceLamports >= 0) && card("Hype / Viral", `≈ ${price(hype)} / ${price(viral)} SOL`, "Mint fee separate", gate, "trixDesk", "Exact prices & fees", `Exact Hype price ${exactPrice(hype)}; exact Viral price ${exactPrice(viral)}`),
    current(docs) && [docs.scraped, docs.total].every(Number.isSafeInteger) && card("Geoff documentation", `${docs.scraped}/${docs.total} responding`, "Tracked pages", docs, "docsDesk", "Inspect docs"),
    nftUsable && Number.isSafeInteger(nft.magmaSupply) && card("The Simulation · NFTs", `Outstanding supply ${fmt(nft.magmaSupply)}`, `${fmt(Math.max(0, nft.magmaSupply - 4500))} to 4,500`, nft, "simCollapse", "Inspect supply"),
    usable && Number.isSafeInteger(d.openAuctionsTotal) && card("DIBZI auctions", `${fmt(d.openAuctionsTotal)} open`, Number.isSafeInteger(d.namesReported) ? `${fmt(d.namesReported)} reported names` : "Auction feed", d, "dibziDesk", "Inspect auctions"),
    current(mining) && Number.isSafeInteger(mining.miners60m) && card("Mining payouts", `${fmt(mining.miners60m)} recipients / 60m`, mining.payoutLatestAt ? `Last payout ${age(mining.payoutLatestAt)}` : "Paid recipients", mining, "miningWorkspace", "Inspect payouts"),
    current(azy) && Number.isFinite(azy.azySolDepositsSol) && card("AZY activity", `${fmt(azy.azySolDepositsSol, 3)} SOL`, "Observed campaign intake", azy, "simDesk", "Inspect intake"),
  ].filter(Boolean).join("") || '<small>No current readings. <a href="#diagnosticsWorkspace">Source health ↗</a></small>';
  const activity = document.getElementById("packActivity");
  if (activity) activity.innerHTML = renderPackCounters(mints, census) + renderPackActivity(current(flow) ? flow : null);
  const seen = new Set();
  const changes = events.filter(e => { const delta=Date.now()-Date.parse(e.at); return delta>=0 && delta<=EVIDENCE_WINDOW && !["agent","baseline"].includes(e.kind); }).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)).filter(e => {
    const key = `${e.kind}:${e.title}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  }).slice(0,3);
  const latestSignal = document.getElementById("latestSignal");
  if (latestSignal) latestSignal.innerHTML = changes.length ? `<span class="signal-live">LATEST</span><span class="signal-dot"></span><strong title="${esc(changes[0].title)}">${esc(compactChange(changes[0].title))}</strong><small>${age(changes[0].at)}</small><a href="#quickChanges">All updates ↗</a>` : '<span class="signal-live">LATEST</span><span class="signal-dot"></span><span>No recent public changes recorded</span><a href="#diagnosticsWorkspace">Source health ↗</a>';
  document.getElementById("quickChanges").innerHTML = changes.map(e => {
    return `<article><strong title="${esc(e.title)}">${esc(compactChange(e.title))}</strong><small>${age(e.at)} · recorded public change</small><p title="${esc(e.summary)}">${esc(compactChange(e.summary))}</p><a href="#sourceStrip">Inspect source visibility ↑</a></article>`;
  }).join("") || '<p>No recent public changes recorded. This does not imply zero activity.</p>';
}

export function renderPackCounters(mints, census, now = Date.now()) {
  const rows = [];
  const tiers = ["base","hype","viral","grail"];
  const currentMintAge = now-Date.parse(mints?.dataUpdatedAt);
  const currentShop = mints?.ok && !mints.stale && currentMintAge >= 0 && currentMintAge <= 15*60000;
  const offers = currentShop && Array.isArray(mints.offers) ? mints.offers : [];
  for (const tier of Object.keys(currentShop ? mints.counts || {} : {})) {
    if (!tiers.includes(tier)) tiers.push(tier);
  }
  for (const [source, at, label] of [[mints, mints?.dataUpdatedAt, "TRIX pack mints"], [census, census?.checkedAt, "Current on-chain pack receipts"]]) {
    const elapsed = now - Date.parse(at);
    if (!source?.ok || source.stale || !(elapsed >= 0 && elapsed <= 15 * 60000)) continue;
    const counts = tiers.map(tier => {
      const value = source.counts?.[tier];
      return `<td>${Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString("en-US") : "—"}</td>`;
    });
    rows.push(`<tr><th scope="row">${link(source.sourceUrl, label)}<br><small>${esc(at)}</small></th>${counts.join("")}</tr>`);
  }
  if (!rows.length) return "";
  return `<h3>Pack counters</h3><p class="activity-footnote">TRIX reports pack mints; Solana counts receipt accounts currently held by the program. The difference is not a count of opened packs or missing cards.</p>
    <table class="sc-table"><thead><tr><th>Source · as of</th>${tiers.map(tier => {
      const offer = offers.find(p => p.tier === tier);
      const label = tier.charAt(0).toUpperCase()+tier.slice(1);
      return `<th scope="col">${esc(label)}${offer?.isNew ? `<br><small>NEW${Number.isFinite(offer.priceSol) ? ` · ${offer.priceSol.toFixed(3)} SOL` : ""}${offer.soldOut ? " · sold out" : ""}</small>` : ""}</th>`;
    }).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

export function renderPackActivity(flow, now = Date.now()) {
  const end = now;
  const start = end - 24 * 3600000;
  const bins = Array.from({ length: 12 }, () => 0);
  const records = Array.isArray(flow?.records) ? flow.records : [];
  for (const record of records) {
    const at = Date.parse(record?.at);
    if (!Number.isFinite(at) || at < start || at >= end || at > now || !Number.isSafeInteger(record?.packs) || record.packs < 1) continue;
    bins[Math.floor((at - start) / 7200000)] += record.packs;
  }
  const hasData = Boolean(flow?.ok && bins.some((count) => count > 0));
  const max = Math.max(1, ...bins);
  const bars = bins.map((count, i) => `<div class="activity-column"><span class="activity-bar" style="--bar-height:${Math.round(count / max * 100)}%" title="${count} observed · ${new Date(start + i * 7200000).toISOString().slice(11, 16)} UTC"></span>${i % 3 === 0 ? `<small>${new Date(start + i * 7200000).toISOString().slice(11, 16)}</small>` : "<small></small>"}</div>`).join("");
  return `<div class="activity-header"><div><p class="eyebrow">ON-CHAIN / TRIX</p><h3>Pack activity</h3><p>Observed BuyPack instructions · UTC · last 24h</p></div><a href="#trixDesk">Open TRIX desk ↗</a></div>${hasData ? `<div class="activity-total"><strong>${bins.reduce((a, b) => a + b, 0).toLocaleString("en-US")}</strong><span>minimum observed · partial scan</span></div><div class="activity-chart" role="img" aria-label="Observed packs in two-hour UTC bins; partial scan, blank bars do not establish zero activity">${bars}</div><p class="activity-footnote">Two-hour bins. Bounded collection can miss transactions; empty bars do not establish zero activity. Last checked ${esc(age(flow.checkedAt))}.</p>` : '<div class="activity-empty">No current pack observations available yet.<small>The chart will appear as the bounded on-chain scan collects records.</small></div>'}`;
}
