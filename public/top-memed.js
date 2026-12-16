const panel = document.getElementById("topMemed");
const number = n => Number.isSafeInteger(n) ? n.toLocaleString("en-US") : "—";
const stamp = at => new Date(at).toISOString().slice(0,16).replace("T"," ") + " UTC";
function add(parent,tag,text) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  parent.append(element);
  return element;
}
function link(parent,url,text) {
  const a = add(parent,"a",text);
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}
function render({coins,checkedAt,comparisonStart}) {
  const lead = document.getElementById("coinLead");
  if (lead && coins.length) lead.textContent = `#1 ${coins[0].symbol} · ${number(coins[0].memes)} in shop`;
  panel.replaceChildren();
  const heading = add(panel,"h3","Top memed coins ");
  link(heading,"https://www.trix.market/api/mkt/g","TRIX shop ↗");
  const header = add(panel,"div");
  header.className = "coin-counts";
  for (const text of ["Coin","Shop","Recount","Feed","24h"]) add(header,"span",text);
  for (const {symbol,name,memes,mint,feed,comparison,secondMint,secondCount} of coins) {
    const details = add(panel,"details");
    const row = add(details,"summary");
    row.className = "coin-counts";
    add(row,"strong",symbol);
    for (const value of [memes,comparison,feed?.images,feed?.lastDay]) add(row,"span",number(value));
    add(details,"small",`${name} · ${mint || "No unambiguous mint match"}`);
    if (!feed) {
      add(details,"small","Public image counts unavailable.");
      continue;
    }
    if (secondMint) {
      const note = add(details,"small",`Recount: ${number(feed.since)} from this mint + ${number(secondCount)} from `);
      link(note,`https://www.trix.market/api/meme-image/token/${secondMint}`,`${secondMint} ↗`);
    }
    add(details,"small",`TRIX-labeled GEOFF: ${number(feed.geoff)} across this mint’s public feed.`);
    if (feed.oldest) add(details,"small",`Oldest returned image: ${stamp(feed.oldest)}. Recent previews open the original posts.`);
    const previews = add(details,"div");
    previews.className = "coin-previews";
    for (const {image,post,at} of feed.previews) {
      const a = link(previews,`https://www.trix.market/posts/${encodeURIComponent(post)}`);
      const img = add(a,"img");
      img.alt = `${symbol} · ${stamp(at)}`;
      img.loading = "lazy";
      img.src = image;
    }
    link(details,`https://www.trix.market/api/meme-image/token/${encodeURIComponent(mint)}`,"Public image feed ↗");
  }
  add(panel,"small",`Shop = TRIX ranking. Recount = public images since ${stamp(comparisonStart)}, a test of the cutoff, not a published TRIX rule.`);
  add(panel,"small","Feed = distinct public image IDs for the displayed mint across all returned dates. 24h = created in the last day.");
  add(panel,"small",`Checked ${stamp(checkedAt)} · Open a coin for posts and mint. — = unavailable.`);
  if (coins.some(c => c.secondMint)) add(panel,"small","VOID recount combines two same-name launches. Feed and 24h show 74nSAM…TRiX only.");
}
async function load() {
  try {
    const response = await fetch("/api/top-memed?v=2");
    if (!response.ok) throw Error();
    render(await response.json());
  } catch {
    panel.textContent = "Coin rankings unavailable. ";
    link(panel,"https://www.trix.market/api/mkt/g","Check TRIX shop ↗");
  }
}
load();
