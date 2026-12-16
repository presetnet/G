import { evidenceState, EVIDENCE_WINDOW } from "./evidence.js";

const categories = [
  ["video","Video","/api-reference/video/text-to-video"],
  ["image","Image","/api-reference/image/text-to-image"],
  ["music","Music","/api-reference/music/generate"],
];
const stamp = at => new Date(at).toISOString().slice(5,16).replace("T"," ") + " UTC";
const el = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g,c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);

export function mediaSnapshot(source,events,now = Date.now()) {
  const state = evidenceState(source,now);
  const pages = ["CURRENT","DELAYED"].includes(state) ? source.pages || [] : [];
  const groups = categories.map(([key,label,path]) => {
    const page = pages.find(p => p.ok && p.id === `api-${key}`);
    const tools = Array.isArray(page?.tools) ? page.tools.map(t => ({...t,category:label})) : [];
    return {key,label,path,tools,count:tools.length || null};
  });
  const tools = groups.flatMap(g => g.tools);
  const total = groups.every(g => g.count != null) ? tools.length : null;
  const recent = [...new Map(events.filter(e => {
    const elapsed = now-Date.parse(e.at);
    return elapsed >= 0 && elapsed < EVIDENCE_WINDOW &&
      (e.kind === "docs" || e.title === "Geoff website shipped");
  }).map(e => [e.id || `${e.at}:${e.title}`,e])).values()].sort((a,b) => Date.parse(b.at)-Date.parse(a.at));
  const changes = (key,label,rows) => {
    const bins = Array(24).fill(0);
    for (const e of rows) bins[23-Math.floor((now-Date.parse(e.at))/3600000)]++;
    return {key,label,rows,bins,count:rows.length};
  };
  return {state,groups,cards:[
    {key:"all",label:"All media",tools,count:total}, ...groups,
    changes("deploy","Site updates",recent.filter(e => e.title === "Geoff website shipped")),
    changes("docs","Docs changes",recent.filter(e => e.kind === "docs")),
  ]};
}

function chart(card,total) {
  if (card.bins) {
    const peak = Math.max(1,...card.bins);
    return `<span class="media-bars" aria-hidden="true">${card.bins.map(n => `<i style="height:${n ? Math.ceil(100*n/peak) : 5}%"></i>`).join("")}</span>`;
  }
  return `<span class="media-meter" aria-hidden="true"><i style="width:${total ? 100*card.count/total : 0}%"></i></span>`;
}

let selected;
export function renderMediaDesk(source,latest,events,history) {
  const stats = el("mediaStats");
  if (!stats) return;
  const {cards,groups,state} = mediaSnapshot(source,[...events,...history]);
  const coverage = ["CURRENT","DELAYED"].includes(state);
  el("mediaCoverage").textContent = coverage
    ? `${state === "DELAYED" ? "Delayed · " : ""}${source.scraped}/${source.total} docs read · ${stamp(source.checkedAt)} ↗`
    : "Docs unavailable · check sources ↗";
  const detail = el("mediaDetail");
  const query = el("mediaQuery");
  function show() {
    const card = cards.find(c => c.key === selected);
    detail.hidden = !card;
    for (const button of stats.children) button.setAttribute("aria-expanded",String(button.dataset.key === selected));
    if (!card) return;
    el("mediaTitle").textContent = card.label;
    el("mediaFilter").hidden = Boolean(card.rows);
    const sources = el("mediaSources");
    const count = el("mediaCount");
    const rows = el("mediaRows");
    if (card.rows) {
      sources.innerHTML = '<a href="#docsDesk">Tracked pages &amp; platform ↗</a>';
      count.textContent = `${card.rows.length} recorded in 24 hours · hourly bars run oldest to newest. ${card.key === "docs" ? "Page changes can include wording edits." : "Website builds and deployments can include routine updates."}`;
      rows.innerHTML = card.rows.map(e => `<article><time>${stamp(e.at)}</time><span>${esc(e.summary || e.title)}</span></article>`).join("") || "No retained changes in this window.";
      return;
    }
    sources.innerHTML = groups.filter(g => !card.path || g.key === selected).map(g =>
      `<a href="https://docs.geoff.ai${g.path}" target="_blank" rel="noopener noreferrer">${g.label} reference ↗</a>`).join("");
    const text = query.value.trim().toLowerCase();
    const matches = card.tools.filter(t => [t.id,t.description,t.inputs,t.category].join(" ").toLowerCase().includes(text));
    count.textContent = `${matches.length} of ${card.tools.length} named options shown${card.count == null ? " · incomplete scan" : ""}. Excludes auto. Listings don’t establish separate models or tested availability.`;
    rows.innerHTML = matches.map(t => `<article><div><small>${esc(t.category)}</small><code>${esc(t.id)}</code></div><span>${esc(t.description)}${t.inputs ? `<small>Requires: ${esc(t.inputs)}</small>` : ""}</span></article>`).join("") ||
      (card.tools.length ? "No matches. Try a different search." : "Tool table unavailable. Open the reference above.");
  }
  if (!stats.children.length) {
    stats.innerHTML = cards.map(c => `<button type="button" data-key="${c.key}" aria-controls="mediaDetail"></button>`).join("");
  }
  cards.forEach((card,i) => {
    const button = stats.children[i];
    const value = latest ? card.count ?? "—" : "—";
    const note = card.rows ? "past 24h" : card.key === "music" ? "engines" : card.key === "all" ? "named options" : "tools";
    button.innerHTML = `<span>${card.label}</span><b>${value}</b><small>${note}</small>${chart(card,cards[0].count)}`;
    button.onclick = () => {
      selected = selected === card.key ? undefined : card.key;
      query.value = "";
      show();
      el("mediaRows").scrollTop = 0;
    };
  });
  query.oninput = () => { show(); el("mediaRows").scrollTop = 0; };
  el("mediaClose").onclick = () => {
    stats.querySelector('[aria-expanded="true"]')?.focus();
    selected = undefined;
    show();
  };
  show();
}
