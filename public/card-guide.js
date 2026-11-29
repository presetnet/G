const input = document.getElementById("guideInput");
const form = document.getElementById("guideForm");
const status = document.getElementById("guideStatus");
const grid = document.getElementById("guideRows");
const storageKey = "trix-card-guide-v1";
const urls = /https:\/\/(?:www\.)?trix\.market\/shop\/c\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\b/gi;
const cards = new Map();
try {
  for (const card of JSON.parse(localStorage.getItem(storageKey) || "[]")) cards.set(card.mint,card);
} catch { /* Lookup also works without storage. */ }

input.onpaste = event => {
  const html = event.clipboardData?.getData("text/html");
  if (!html) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const links = Array.from(template.content.querySelectorAll('a[href]'),a => a.getAttribute("href"))
    .map(href => href.startsWith("/shop/c/") ? "https://www.trix.market"+href : href)
    .flatMap(href => Array.from(href.matchAll(urls),m => m[0]));
  if (!links.length) return;
  event.preventDefault();
  input.setRangeText([...new Set(links)].join("\n"),input.selectionStart,input.selectionEnd,"end");
};

function render() {
  grid.replaceChildren();
  for (const c of cards.values()) {
    const item = document.createElement("article");
    const link = document.createElement("a");
    const image = document.createElement("img");
    const id = encodeURIComponent(c.ripId);
    link.href = `https://www.trix.market/shop/c/${id}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    image.src = `https://www.trix.market/api/mkt/cards/${id}.webp`;
    image.loading = "lazy";
    image.alt = `Original face: ${c.symbol || c.mint}`;
    link.append(image,c.symbol || c.mint);
    item.append(link);
    for (const line of [`${c.tier || "Unknown tier"} · ${c.rarity || "Unknown rarity"} · ${c.points ?? "Unknown"} points`,
      `Artist: ${c.artist || "Unknown"}`,c.claimedAt ? `Sold to shop: ${c.claimedAt}` : "No dated shop sale reported",c.mint]) {
      const detail = document.createElement("small");
      detail.textContent = line;
      item.append(detail);
    }
    grid.append(item);
  }
}
form.onsubmit = async event => {
  event.preventDefault();
  const ids = [...new Set(Array.from(input.value.matchAll(urls),m => m[1].toLowerCase()))];
  if (!ids.length) { status.textContent = "No card links found. Copy linked History rows or paste /shop/c/ URLs."; return; }
  const button = form.querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  let verified = 0, saved = true;
  try {
    for (let i = 0; i < ids.length; i += 3) {
      status.textContent = `Checking ${i+1}–${Math.min(ids.length,i+3)} of ${ids.length} links…`;
      await Promise.allSettled(ids.slice(i,i+3).map(async id => {
        const r = await fetch(`/api/card-guide?id=${id}`,{signal:AbortSignal.timeout(12000)});
        if (!r.ok) return;
        const c = await r.json();
        if (!c.mint || c.ripId !== id) return;
        cards.set(c.mint,c);
        verified++;
      }));
      try { localStorage.setItem(storageKey,JSON.stringify([...cards.values()])); } catch { saved = false; }
    }
    render();
    status.textContent = `${verified} of ${ids.length} links verified. ${cards.size} cards in your guide.${saved ? "" : " Browser storage unavailable; this session only."}`;
  } finally { button.disabled = false; }
};
render();
