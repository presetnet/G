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
function render({coins,checkedAt}) {
  panel.replaceChildren();
  const heading = add(panel,"h3","Top memed coins ");
  link(heading,"https://www.trix.market/api/mkt/g","TRIX shop ↗");
  const header = add(panel,"div");
  header.className = "coin-counts";
  for (const text of ["Coin","Shop","Feed","24h","GEOFF"]) add(header,"span",text);
  for (const {symbol,name,memes,mint,feed} of coins) {
    const details = add(panel,"details");
    const row = add(details,"summary");
    row.className = "coin-counts";
    add(row,"strong",symbol);
    for (const value of [memes,feed?.images,feed?.lastDay,feed?.geoff]) add(row,"span",number(value));
    add(details,"small",`${name} · ${mint || "No unambiguous mint match"}`);
    if (!feed) {
      add(details,"small","Public image counts unavailable.");
      continue;
    }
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
  add(panel,"small","Shop = TRIX ranking, counting period unspecified. Feed = distinct public image IDs for the coin. 24h = created in the last day. GEOFF = labeled by TRIX across that feed.");
  add(panel,"small",`Checked ${stamp(checkedAt)} · Open a coin for posts and mint. — = unavailable.`);
  if (coins.some(c => c.symbol === "VOID" && c.mint)) add(panel,"small","VOID has two same-name launches. Feed shows 74nSAM…TRiX; the shop doesn’t specify a mint.");
}
async function load() {
  try {
    const response = await fetch("/api/top-memed");
    if (!response.ok) throw Error();
    render(await response.json());
  } catch {
    panel.textContent = "Coin rankings unavailable. ";
    link(panel,"https://www.trix.market/api/mkt/g","Check TRIX shop ↗");
  }
}
load();
