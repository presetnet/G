import { createHash } from "node:crypto";
import { packPace } from "../public/pack-pace.js";
import { collectPackFlow, collectPackCensus } from "./pack-flow.js";
import { collectVoidHoldings } from "./trix-holdings.js";
import { readCardInventory, readCardMarket } from "./trix-card-inventory.js";
import { config } from "./config.js";
import { collectVoids } from "./trix-voids.js";
import { loadMiningSurfaceCache, saveMiningSurfaceCache } from "./store.js";
import {
  TOKEN_PLAN_URLS,
  parseTokenPlanHtml,
  fingerprintTokenPlan,
} from "./token-plan.js";

const DEFAULT_TIMEOUT_MS = 18_000;
const MINING_SURFACE_CACHE_MS = 4 * 60 * 60 * 1000;
const configuredOutboundConcurrency = Number(process.env.GT_MAX_OUTBOUND_CONCURRENCY || 3);
const MAX_OUTBOUND_CONCURRENCY = Number.isFinite(configuredOutboundConcurrency)
  ? Math.max(1, Math.floor(configuredOutboundConcurrency))
  : 3;
let outboundActive = 0;
const outboundQueue = [];

async function limitedFetch(url, init, timing) {
  if (outboundActive >= MAX_OUTBOUND_CONCURRENCY) {
    await new Promise((resolve) => outboundQueue.push(resolve));
  } else {
    outboundActive += 1;
  }
  try {
    if (timing) timing.start = Date.now();
    const response = await fetch(url, init);
    if (timing) timing.headersMs = Date.now() - timing.start;
    return response;
  } finally {
    const next = outboundQueue.shift();
    if (next) next();
    else outboundActive -= 1;
  }
}

async function fetchJson(url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, waitFor = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    if (waitFor) await waitFor;
    controller.signal.throwIfAborted();
    const timing = {};
    const res = await limitedFetch(url, {
      headers: {
        Accept: "application/json, text/html;q=0.8, */*;q=0.5",
        "User-Agent": "GeoffThermometer/1.0 (+local sniffer)",
        ...headers,
      },
      signal: controller.signal,
      redirect: "follow",
    }, timing);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      url: res.url,
      headersMs: timing.headersMs,
      ms: Date.now() - started,
      json,
      text,
      headers: Object.fromEntries(res.headers.entries()),
    };
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders() {
  const headers = {};
  if (config.geoffCookie) headers.Cookie = config.geoffCookie;
  if (config.geoffPreviewCode) {
    headers.Authorization = `Bearer ${config.geoffPreviewCode}`;
    headers["x-preview-code"] = config.geoffPreviewCode;
  }
  return headers;
}

function extractDeployId(html) {
  if (!html) return null;
  const dpl = html.match(/dpl_[A-Za-z0-9]+/);
  return dpl?.[0] ?? null;
}

function extractChunkFingerprint(html) {
  if (!html) return null;
  const chunks = [...html.matchAll(/\/_next\/static\/chunks\/([^\"'?\s]+\.js)/g)].map((m) => m[1]);
  const unique = [...new Set(chunks)].sort();
  return {
    count: unique.length,
    sample: unique.slice(0, 8),
    hash: simpleHash(unique.join("|")),
  };
}

function simpleHash(input) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function normalizeList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(String))].sort();
}

async function sniffGeoffVersion() {
  const res = await fetchJson(`${config.geoffBaseUrl}/api/version`);
  return {
    source: "geoff.version",
    ok: res.ok,
    status: res.status,
    ms: res.ms,
    buildId: res.json?.buildId ?? null,
    raw: res.json,
  };
}

async function sniffGeoffDeploy() {
  const res = await fetchJson(config.geoffBaseUrl, {
    headers: { Accept: "text/html" },
  });
  return {
    source: "geoff.deploy",
    ok: res.ok,
    status: res.status,
    ms: res.ms,
    deployId: extractDeployId(res.text),
    chunks: extractChunkFingerprint(res.text),
  };
}

async function sniffGeoffCatalog() {
  if (!config.geoffCookie && !config.geoffPreviewCode) {
    return {
      source: "geoff.catalog",
      ok: false,
      status: 0,
      skipped: true,
      reason: "Set GEOFF_COOKIE or GEOFF_PREVIEW_CODE to sniff authenticated catalogs",
      models: [],
      tools: [],
      mcpTools: [],
    };
  }

  const headers = authHeaders();
  const [models, tools, mcp] = await Promise.all([
    fetchJson(`${config.geoffBaseUrl}/api/catalog/models`, { headers }),
    fetchJson(`${config.geoffBaseUrl}/api/catalog/tools?scope=all`, { headers }),
    fetchJson(`${config.geoffBaseUrl}/api/catalog/remote-mcp-tools`, { headers }),
  ]);

  const modelIds = normalizeList(
    (models.json?.data ?? models.json?.models ?? models.json ?? [])
      .map?.((m) => m.id || m.name || m)
      .filter(Boolean) ?? [],
  );
  const toolIds = normalizeList(
    (tools.json?.data ?? tools.json?.tools ?? tools.json ?? [])
      .map?.((t) => t.id || t.name || t)
      .filter(Boolean) ?? [],
  );
  const mcpIds = normalizeList(
    (mcp.json?.data ?? mcp.json?.tools ?? mcp.json ?? [])
      .map?.((t) => t.id || t.name || t)
      .filter(Boolean) ?? [],
  );

  return {
    source: "geoff.catalog",
    ok: models.ok || tools.ok || mcp.ok,
    status: models.status,
    skipped: false,
    models: modelIds,
    tools: toolIds,
    mcpTools: mcpIds,
    ms: Math.max(models.ms, tools.ms, mcp.ms),
  };
}

async function sniffStacknetHealth(options = {}) {
  const res = await fetchJson(`${config.stacknetBaseUrl}/health`, options);
  // Application health string (e.g. "healthy") — never confuse with HTTP status codes.
  const rawStatus = res.json?.status;
  const statusText =
    res.ok && typeof rawStatus === "string" && !/^\d{3}$/.test(rawStatus)
      ? rawStatus
      : null;
  return {
    source: "stacknet.health",
    headersMs: res.headersMs,
    ok: res.ok && Boolean(statusText),
    status: res.status,
    ms: res.ms,
    statusText,
    reachable: res.ok,
    httpError: res.ok ? null : res.status || "fetch_failed",
    version: res.json?.version ?? null,
    nodeId: res.json?.node_id ?? null,
    inFlight: res.json?.in_flight ?? null,
    maxInFlight: res.json?.max_in_flight ?? null,
    remoteMcp: res.json?.remote_mcp ?? null,
    error: res.ok
      ? statusText
        ? null
        : "Health JSON missing a string status field"
      : `HTTP ${res.status || 0} from /health`,
  };
}

async function sniffStacknetRoot(options = {}) {
  const res = await fetchJson(`${config.stacknetBaseUrl}/`, options);
  return {
    source: "stacknet.root",
    ok: res.ok,
    status: res.status,
    ms: res.ms,
    version: res.json?.v ?? null,
  };
}

async function sniffStacknetNetwork(options = {}) {
  const res = await fetchJson(`${config.stacknetBaseUrl}/network/summary`, options);
  const network = res.json?.network ?? {};
  return {
    source: "stacknet.network",
    ok: res.ok,
    status: res.status,
    ms: res.ms,
    totalNodes: network.totalNodes ?? null,
    availableNodes: network.availableNodes ?? null,
    totalGpus: network.totalGpus ?? null,
    totalVramGb: network.totalVramGb ?? null,
    availableVramGb: network.availableVramGb ?? null,
    averageLoad: network.averageLoad ?? null,
    totalModels: network.totalModels ?? null,
    models: normalizeList(network.models),
    capabilities: normalizeList(network.capabilities),
    treasury: res.json?.treasury
      ? {
          solPriceUsd: res.json.treasury.solPriceUsd ?? null,
          cluster: res.json.treasury.cluster ?? null,
          pendingObligations: res.json.treasury.pendingObligations ?? null,
          totalUsd: res.json.treasury.totalUsd ?? null,
          receivableUsd: res.json.treasury.receivableUsd ?? null,
          totalLamports: res.json.treasury.totalLamports ?? null,
          staleSeconds: res.json.treasury.staleSeconds ?? null,
          treasuryAddress: res.json.treasury.treasuryAddress ?? null,
          warnings: Array.isArray(res.json.treasury.warnings)
            ? res.json.treasury.warnings
            : [],
        }
      : null,
    metaproofs: res.json?.metaproofs
      ? {
          total: res.json.metaproofs.total ?? null,
          totalPaperworkUsd: res.json.metaproofs.totalPaperworkUsd ?? null,
          paidPaperworkUsd:
            res.json.metaproofs.totalPaidPaperworkMetaproofUsd ??
            res.json.metaproofs.paidPaperworkUsd ??
            null,
          outstandingUsd: res.json.metaproofs.outstandingUsd ?? null,
        }
      : null,
    timestamp: res.json?.timestamp ?? null,
  };
}

async function sniffStacknetPile() {
  const res = await fetchJson(`${config.stacknetBaseUrl}/api/v2/node-keys/pile`);
  const raw = res.json?.pile ?? null;
  const value = raw == null ? null : Number(raw);
  return {
    source: "stacknet.pile",
    ok: res.ok && Number.isFinite(value),
    status: res.status,
    ms: res.ms,
    pile: Number.isFinite(value) ? value : null,
    raw,
    docsUrl: "https://devconsole-indol.vercel.app/aisp/node-keys",
  };
}

async function sniffStacknetKeySale() {
  const res = await fetchJson(`${config.stacknetBaseUrl}/api/v2/node-keys/pricing`);
  const j = res.json || {};
  const keysSold = Number(j.keysSold);
  return {
    source: "stacknet.keysale",
    ok: res.ok && Number.isFinite(keysSold),
    status: res.status,
    ms: res.ms,
    saleActive: Boolean(j.saleActive),
    epoch: isFiniteNumber(j.currentEpoch) ? j.currentEpoch : null,
    day: isFiniteNumber(j.currentDay) ? j.currentDay : null,
    daysUntilHalving: isFiniteNumber(j.daysUntilHalving) ? j.daysUntilHalving : null,
    keysSold: Number.isFinite(keysSold) ? keysSold : null,
    priceUsd: isFiniteNumber(j.priceUsd) ? j.priceUsd : null,
    priceCents: isFiniteNumber(j.priceCents) ? j.priceCents : null,
    // NOTE: tokenAllocation in this response is NOT the per-key token grant.
    // Docs (/aisp/node-keys) state each Node Key carries +1B inference tokens.
    // The API's 15.6M figure is a sale-ticker unit, not the key grant — deliberately omitted
    // to avoid misreading it as "15.6M tokens per key."
    nextHalvingDate: j.nextHalvingDate ?? null,
    saleStartDate: j.saleStartDate ?? null,
    docsUrl: "https://devconsole-indol.vercel.app/aisp/node-keys",
    fingerprint: simpleHash(
      `${j.saleActive}|${j.currentEpoch ?? 0}|${j.currentDay ?? 0}|${keysSold || 0}|${j.priceUsd ?? 0}`,
    ),
  };
}

async function sniffStacknetX402() {
  const [latest, downloads] = await Promise.all([
    fetchJson("https://registry.npmjs.org/@stacknet/x402payg/latest"),
    fetchJson("https://api.npmjs.org/downloads/point/last-week/@stacknet/x402payg"),
  ]);
  const weeklyDownloads = Number(downloads.json?.downloads);
  const version = latest.json?.version ?? null;
  return {
    source: "stacknet.x402",
    ok: latest.ok && downloads.ok && Boolean(version) && Number.isFinite(weeklyDownloads),
    status: latest.ok && downloads.ok ? 200 : latest.status || downloads.status,
    ms: Math.max(latest.ms, downloads.ms),
    version,
    weeklyDownloads: Number.isFinite(weeklyDownloads) ? weeklyDownloads : null,
    periodStart: downloads.json?.start ?? null,
    periodEnd: downloads.json?.end ?? null,
    package: "@stacknet/x402payg",
    paymentMints: ["SOL", "USDC", "PAPER"],
    docsUrl: "https://docs.geoff.ai/introduction/x402-payg",
    fingerprint: simpleHash(`${version || ""}|${weeklyDownloads || 0}|${downloads.json?.end || ""}`),
  };
}

/**
 * Free SOL/USD spot as an independent fallback for the treasury price.
 * stacknet.network carries solPriceUsd but is auth-gated (401) whenever its
 * /network/summary route is private; this keeps a real price on the desk from
 * a public source rather than leaving the figure blank or stale.
 */
export async function sniffPoolVoid() {
  const base = "https://poolvoid.app";
  const [status, transfers] = await Promise.all([
    fetchJson(`${base}/api/status`),
    fetchJson(`${base}/api/transfers?target=all&category=all`),
  ]);
  const count = (value) => typeof value === "string" && /^\d+(\.\d+)?$/.test(value)
    ? value : typeof value === "number" && Number.isFinite(value) && value >= 0 ? String(value) : null;
  const valid = status.ok && status.json?.configured === true && Array.isArray(status.json?.targets) && status.json?.counts;
  const targets = (valid ? status.json.targets : []).filter((t) => [1, 8453].includes(t.chain_id)).map((t) => ({
    name: t.name, address: t.address, chainId: t.chain_id, syncedAt: t.last_synced_at,
    backfillComplete: t.backfill_complete === true, enabled: t.enabled === true,
  }));
  const items = (transfers.ok && Array.isArray(transfers.json?.items) ? transfers.json.items : [])
    .filter((r) => [1, 8453].includes(r.chain_id) && /^0x[a-fA-F0-9]{64}$/.test(r.hash || ""))
    .slice(0, 12).map((r) => ({ hash: r.hash, chainId: r.chain_id, from: r.from_address,
      target: r.target_name, category: r.category, asset: r.asset, value: count(r.value), at: r.timestamp }));
  return {
    source: "poolvoid.archive", ok: !!valid, status: status.status,
    sourceUrl: `${base}/#void`, statusUrl: `${base}/api/status`,
    transfersUrl: `${base}/api/transfers?target=all&category=all`,
    counts: Object.fromEntries(["transactions", "transfers", "wallets", "eth"].map((k) => [k, valid ? count(status.json.counts[k]) : null])),
    targets, items, transfersOk: transfers.ok && Array.isArray(transfers.json?.items),
    hasMore: transfers.json?.hasMore === true,
    reason: !valid ? "Pool Void status unavailable or invalid" : !transfers.ok || !Array.isArray(transfers.json?.items) ? "Recent transfers unavailable" : null,
    note: "Pool Void-reported archive on Ethereum and Base. Not independently receipt-verified here; not merged with Solana TRIX credits.",
  };
}

async function sniffSolPrice() {
  const res = await fetchJson(
    "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd",
    { timeoutMs: 8000 },
  );
  const price = Number(res.json?.solana?.usd);
  return {
    source: "solana.price",
    ok: res.ok && Number.isFinite(price),
    status: res.status,
    ms: res.ms,
    priceUsd: Number.isFinite(price) ? price : null,
    provider: "coingecko",
    fingerprint: simpleHash(`sol|${Number.isFinite(price) ? price : ""}`),
  };
}

async function sniffStacknetNode(options = {}) {
  const res = await fetchJson(`${config.stacknetBaseUrl}/node`, options);
  return {
    source: "stacknet.node",
    ok: res.ok,
    status: res.status,
    ms: res.ms,
    nodeId: res.json?.node_id ?? null,
    version: res.json?.version ?? null,
    coprocessorCount: res.json?.coprocessor_count ?? null,
    taskCount: res.json?.task_count ?? null,
  };
}

async function sniffStacknetModels(options = {}) {
  const res = await fetchJson(`${config.stacknetBaseUrl}/v1/models`, options);
  const rows = Array.isArray(res.json?.data) ? res.json.data : [];
  const models = rows
    .map((m) => ({
      id: m.id,
      displayName: m.display_name || m.displayName || m.id,
      ownedBy: m.owned_by || m.ownedBy || null,
      description: m.description || null,
      capabilities: normalizeList(m.capabilities),
      contentTypes: normalizeList(m.content_types || m.contentTypes),
      created: m.created ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    source: "stacknet.models",
    ok: res.ok,
    status: res.status,
    ms: res.ms,
    count: models.length,
    ids: models.map((m) => m.id),
    models,
  };
}

async function sniffStacknetWidgets() {
  const res = await fetchJson(`${config.stacknetBaseUrl}/widgets`);
  const rows = Array.isArray(res.json?.widgets) ? res.json.widgets : [];
  const widgets = rows
    .map((w) => ({
      id: w.id,
      name: w.name || w.id,
      description: w.description || null,
      version: w.version || null,
      tags: normalizeList(w.tags),
      isSystem: Boolean(w.is_system ?? w.isSystem),
      isPublic: w.is_public ?? w.isPublic ?? true,
      usageCount: w.usage_count ?? w.usageCount ?? null,
      updatedAt: w.updated_at ?? w.updatedAt ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    source: "stacknet.widgets",
    ok: res.ok,
    status: res.status,
    ms: res.ms,
    count: widgets.length,
    ids: widgets.map((w) => w.id),
    widgets,
  };
}

/** Internal fleet taxonomy: stack-<line>-<base> naming axis + standalone bases. */
function fleetTaxonomy(models = []) {
  const bases = new Set();
  const lines = new Set();
  for (const id of models) {
    const m = /^stack-([a-z0-9]+)-([a-z0-9:.+-]+)$/.exec(String(id));
    if (m) {
      lines.add(m[1]);
      bases.add(m[2]);
    } else {
      bases.add(String(id));
    }
  }
  return { bases: [...bases].sort(), lines: [...lines].sort() };
}

const OPENCODE_ZEN_URL = "https://opencode.ai/zen/v1/models";
const ZEN_GHOST_WATCHLIST = [
  "big-pickle",
  "hy3-free",
  "laguna-s-2.1-free",
  "x-preview-f-free",
  "muse-spark-1.2-contributor-free",
];

export async function sniffOpencodeZen() {
  const res = await fetchJson(OPENCODE_ZEN_URL);
  const rows = Array.isArray(res.json?.data) ? res.json.data : [];
  const ids = rows.map((m) => String(m.id || "")).filter(Boolean).sort();
  const contexts = new Map();
  for (const m of rows) {
    const id = String(m.id || "");
    if (!id) continue;
    const raw =
      m.context_length ?? m.top_provider?.context_length ?? m.limit?.context ?? null;
    const n = Number(raw);
    contexts.set(id, Number.isFinite(n) && n > 0 ? n : null);
  }
  const ctxSum = (list) =>
    list.reduce((acc, id) => acc + (contexts.get(id) || 0), 0);
  const freeIds = ids.filter((id) => /(^|[-_])free$|free[-_]/.test(id) || id.endsWith("free"));
  const ghosts = ids.filter((id) => ZEN_GHOST_WATCHLIST.includes(id));
  return {
    source: "opencode.zen",
    ok: res.ok && ids.length > 0,
    status: res.status,
    ms: res.ms,
    count: ids.length,
    ids,
    freeCount: freeIds.length,
    freeIds,
    ghostIds: ghosts,
    missingGhosts: ZEN_GHOST_WATCHLIST.filter((g) => !ids.includes(g)),
    freeContextTotal: ctxSum(freeIds) || null,
    ghostContextTotal: ctxSum(ghosts) || null,
    fingerprint: simpleHash(ids.join("|")),
    reason: res.ok ? (ids.length ? null : "Zen catalog empty") : `HTTP ${res.status || 0} from zen`,
  };
}

const OPENCODE_REGISTRY_URL = "https://models.dev/api.json";
const MINING_SURFACE_URL =
  process.env.MINING_SURFACE_URL || "https://wpond-mining-dashboard.vercel.app/";
const MINING_PAYOUT_WALLET = "AYg4dKoZJudVkD7Eu3ZaJjkzfoaATUqfiv8w8pS53opT";
const MINING_PAYOUT_TOKEN_ACCOUNT = "2Ag1QgyyJj2nS6nD6SLbpAUFaWPhaDrmHwrGwWpMqV9K";
const WPOND_MINT = "3JgFwoYV74f6LwWjQWnr3YDPFnmBdwQfNyubv99jqUoq";
const MINING_CLAIM_MIN = 100_000_000;
const MINING_TX_DECODE_LIMIT = 24;
// The mining dashboard itself excludes these house / relay / token accounts
// from its miner roster. We mirror that so the 60-minute estimate counts only
// wallets that look like individual miners, and we never show a wPOND total.
const MINING_HOUSE_WALLETS = new Set([
  "2Ag1QgyyJj2nS6nD6SLbpAUFaWPhaDrmHwrGwWpMqV9K",
  "HwyJtiPXQ5ZosJQRpUmcmV6E2J9ffKfhqjNcY1R8Gt29",
  "7VocnjpSyCAvhk3zNVu5DqeGAvxbi8MMxEUvLznDFnok",
  "Hjzfr1BzWizuasoYJLa5Z7b1GFG9xWJcMSLpqfvctK82",
  "AYg4dKoZJudVkD7Eu3ZaJjkzfoaATUqfiv8w8pS53opT",
  "1orFCnFfgwPzSgUaoK6Wr3MjgXZ7mtk8NGz9Hh4iWWL",
  "HdM9481g5mXApUUsMSMxwVcRVcTde7nqLjGsgqMMf4P2",
  "5KXZCyUaqHJ1T2wbcMXvLt9jYR87tDJS2Bf71gxYSZNt",
  "9z9H5dA6AejJ1LpXbyENhXog3jfpjVFdDEFbuymHjFSL",
  "Fk6PvoxW9LcjSg9ix7EJAnrAViHmqoKonX15WDau2NYv",
  "G5YGpBWvwFo2Ah1HXmCrmMMMPrnmvsaNs7TwW3win4Qw",
  "CYaXLzjVneHu2tXNN5KtyiithTeiyEZFdniu8nk4wNGi",
  "HvYahPhM2ANz4cWKDmN8NCDP4aFbdrsRdrPNJEk8KQpQ",
]);
const MINING_60M_WINDOW_MS = 60 * 60 * 1_000;
const MINING_60M_TTL_MS = 6 * 60 * 1_000; // the 60m estimate refreshes every full pass

let mining60mCache = { at: 0, value: null };

async function sniffMiningPayouts({ force = false } = {}) {
  if (!force && mining60mCache.at && Date.now() - mining60mCache.at < MINING_60M_TTL_MS) {
    return mining60mCache.value;
  }
  const signatures = await solanaRpc("getSignaturesForAddress", [
    MINING_PAYOUT_TOKEN_ACCOUNT,
    { limit: 100, commitment: "confirmed" },
  ]);
  const successful = (Array.isArray(signatures) ? signatures : []).filter((row) => !row.err);
  const latestActivityDay = successful[0]?.blockTime != null
    ? new Date(successful[0].blockTime * 1000).toISOString().slice(0, 10)
    : null;
  const latestActivity = latestActivityDay
    ? successful.filter(
        (row) =>
          row.blockTime != null &&
          new Date(row.blockTime * 1000).toISOString().startsWith(latestActivityDay),
      )
    : [];
  const minBlockTime = (Date.now() - MINING_60M_WINDOW_MS) / 1000;
  const inWindow = successful.filter(
    (row) => row.blockTime != null && row.blockTime >= minBlockTime,
  );
  const payouts = [];
  const windowRecipients = new Set();
  let payouts60m = 0;
  const decodeRows = (inWindow.length ? inWindow : latestActivity).slice(0, MINING_TX_DECODE_LIMIT);
  for (const row of decodeRows) {
    const tx = await solanaRpc("getTransaction", [
      row.signature,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
    ]);
    if (!tx?.transaction?.message || tx.meta?.err) continue;
    const keys = (tx.transaction.message.accountKeys || []).map((key) =>
      typeof key === "string" ? key : key.pubkey,
    );
    const instructions = [
      ...(tx.transaction.message.instructions || []),
      ...((tx.meta?.innerInstructions || []).flatMap((group) => group.instructions || [])),
    ];
    for (const instruction of instructions) {
      const info = instruction?.parsed?.info;
      if (instruction?.parsed?.type !== "transfer" || info?.authority !== MINING_PAYOUT_WALLET) {
        continue;
      }
      const accountIndex = keys.indexOf(info.destination);
      const balance = (tx.meta?.postTokenBalances || []).find(
        (entry) => entry.accountIndex === accountIndex && entry.mint === WPOND_MINT,
      );
      if (!balance) continue;
      const decimals = Number(balance.uiTokenAmount?.decimals || 0);
      const amount = Number(info.amount) / 10 ** decimals;
      if (!Number.isFinite(amount) || amount < MINING_CLAIM_MIN) continue;
      const recipient = balance.owner || info.destination || null;
      payouts.push({
        signature: row.signature,
        at: row.blockTime != null ? new Date(row.blockTime * 1000).toISOString() : null,
        amount,
        recipient,
        destination: info.destination,
      });
      if (inWindow.length && row.blockTime >= minBlockTime) {
        payouts60m += 1;
        if (recipient && !MINING_HOUSE_WALLETS.has(recipient)) windowRecipients.add(recipient);
      }
    }
  }
  payouts.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
  const latestDay = payouts[0]?.at?.slice(0, 10) || null;
  const latestBatch = latestDay ? payouts.filter((row) => row.at?.startsWith(latestDay)) : [];
  const silentSince = successful[0]?.blockTime != null
    ? new Date(successful[0].blockTime * 1000).toISOString()
    : null;
  const result = {
    payouts,
    latestDay,
    latestBatch,
    latestSignature: payouts[0]?.signature || null,
    latestAt: payouts[0]?.at || null,
    latestTotal: latestBatch.reduce((sum, row) => sum + row.amount, 0),
    activityCount: latestActivity.length,
    truncated: latestActivity.length > MINING_TX_DECODE_LIMIT,
    miners60m: windowRecipients.size || 0,
    payouts60m,
    miners60mWindowMs: MINING_60M_WINDOW_MS,
    miners60mAt: new Date().toISOString(),
    silentSince,
  };
  mining60mCache = { at: Date.now(), value: result };
  return result;
}

function bodyHash(input) {
  return createHash("sha256").update(input || "", "utf8").digest("hex").slice(0, 16);
}

function miningPayoutFields(payoutData) {
  return {
    payoutCount: payoutData.latestBatch.length,
    payoutTotal: payoutData.latestTotal,
    payoutDate: payoutData.latestDay,
    payoutLatestAt: payoutData.latestAt,
    payoutLatestSignature: payoutData.latestSignature,
    payoutActivityCount: payoutData.activityCount,
    payoutTruncated: payoutData.truncated,
    payouts: payoutData.latestBatch,
    miners60m: payoutData.miners60m,
    payouts60m: payoutData.payouts60m,
    miners60mWindowMs: payoutData.miners60mWindowMs,
    miners60mAt: payoutData.miners60mAt,
    silentSince: payoutData.silentSince,
  };
}

export async function sniffMiningSurface(force = false) {
  const payoutData = await sniffMiningPayouts();
  if (!force) {
    const cached = await loadMiningSurfaceCache().catch(() => null);
    const cachedAt = cached?.cachedAt ? Date.parse(cached.cachedAt) : NaN;
    if (
      cached?.source?.payoutWallet === MINING_PAYOUT_WALLET &&
      Number.isFinite(cachedAt) &&
      Date.now() - cachedAt < MINING_SURFACE_CACHE_MS
    ) {
      return {
        ...cached.source,
        cached: true,
        ageMs: Date.now() - cachedAt,
        ...miningPayoutFields(payoutData),
      };
    }
  }
  try {
    const [res, archiveRes] = await Promise.all([
      fetchJson(MINING_SURFACE_URL, { timeoutMs: 9_000 }),
      fetchJson(`${MINING_SURFACE_URL}band-claims-archive.json`, { timeoutMs: 18_000 }),
    ]);
    const text = res.text || "";
    const title = (text.match(/<title>([^<]{0,120})<\/title>/i) || [])[1] || null;
    const claimsClass = (text.match(/body class="[^"]*claims-(on|off)/i) || [])[1] || null;
    const facet =
      (text.match(/id="facetState"[^>]*>\s*([^<]{0,60})</i) || [])[1]?.trim() || null;
    const band = (text.match(/class="subtitle"[^>]*>\s*([^<]{0,160})</i) || [])[1]?.trim() || null;
    const source = {
      source: "surface.mining",
      checkedAt: new Date().toISOString(),
      ok: true,
      status: res.status,
      ms: res.ms,
      bytes: text.length,
      title,
      claimsOn: claimsClass ? claimsClass.toLowerCase() === "on" : null,
      facetState: facet,
      band,
      payoutWallet: MINING_PAYOUT_WALLET,
      payoutTokenAccount: MINING_PAYOUT_TOKEN_ACCOUNT,
      payoutMint: WPOND_MINT,
      payoutMinimum: MINING_CLAIM_MIN,
      ...miningPayoutFields(payoutData),
      archiveClaims: archiveRes.json?.summary?.totalClaims ?? null,
      archiveWallets: archiveRes.json?.summary?.uniqueWallets ?? null,
      archiveTotalWpond: archiveRes.json?.summary?.periods?.all?.totalWpond ?? null,
      archiveGeneratedAt: archiveRes.json?.summary?.dateGenerated ?? null,
      archiveMinimum: archiveRes.json?.summary?.claimBands?.normal?.[0] ?? null,
      fingerprint: simpleHash(
        `${res.status}:${text.length}:${title}:${claimsClass}:${facet}:${payoutData.latestSignature || "none"}`,
      ),
      reason: null,
    };
    await saveMiningSurfaceCache({ cachedAt: new Date().toISOString(), source }).catch(() => {});
    return source;
  } catch (error) {
    const source = {
      source: "surface.mining",
      checkedAt: new Date().toISOString(),
      ok: false,
      status: 0,
      ms: null,
      bytes: 0,
      title: null,
      claimsOn: null,
      facetState: null,
      band: null,
      ...miningPayoutFields(payoutData),
      fingerprint: null,
      reason: error?.message || String(error),
    };
    return source;
  }
}
const OPENCODE_RELEASES_URL =
  "https://api.github.com/repos/anomalyco/opencode/releases?per_page=5";
const OPENCODE_GO_URL = "https://opencode.ai/go";
const GO_LINEUP_NAMES = [
  "Kimi K3",
  "Grok 4.5",
  "Qwen3.8 Max",
  "GLM-5.2",
  "DeepSeek V4 Pro",
  "GPT 5.6 Luna",
  "MiniMax M3",
  "Qwen3.7 Plus",
  "DeepSeek V4 Flash",
  "MiMo-V2.5",
  "Hy3",
  "Muse Spark 1.2 Contributor",
  "Ox Alpha Free",
];
const RELEASES_CACHE_TTL_MS = 15 * 60 * 1000;
let releasesCache = { at: 0, value: null };

export async function sniffOpencodeRegistry() {
  const res = await fetchJson(OPENCODE_REGISTRY_URL);
  const providers =
    res.json && typeof res.json === "object" && !Array.isArray(res.json)
      ? res.json
      : {};
  const rows = [];
  for (const [providerId, provider] of Object.entries(providers)) {
    const models =
      provider?.models && typeof provider.models === "object"
        ? provider.models
        : {};
    for (const [modelId, model] of Object.entries(models)) {
      const name = String(model?.name || "").toLowerCase();
      const ghost = ZEN_GHOST_WATCHLIST.some(
        (g) => modelId === g || name.includes(g),
      );
      rows.push({
        key: `${providerId}/${modelId}`,
        provider: providerId,
        id: modelId,
        ghost,
      });
    }
  }
  const tracked = rows.filter(
    (r) => /opencode|zen/i.test(r.provider) || r.ghost,
  );
  const keys = tracked.map((r) => r.key).sort();
  const ghostSpecs = [];
  for (const r of tracked) {
    if (!r.ghost) continue;
    const raw =
      providers[r.provider]?.models?.[r.id] ?? {};
    ghostSpecs.push({
      key: r.key,
      id: r.id,
      displayName: raw.name ?? null,
      description: raw.description ? String(raw.description).slice(0, 160) : null,
      reasoning: Boolean(raw.reasoning),
      toolCall: Boolean(raw.tool_call),
      structuredOutput: Boolean(raw.structured_output),
      openWeights: raw.open_weights === true,
      knowledge: raw.knowledge ?? null,
      releaseDate: raw.release_date ?? null,
      lastUpdated: raw.last_updated ?? null,
      status: raw.status ?? null,
      contextLimit: Number(raw.limit?.context) || null,
      inputLimit: Number(raw.limit?.input) || null,
      outputLimit: Number(raw.limit?.output) || null,
      costInput: raw.cost?.input ?? null,
      costOutput: raw.cost?.output ?? null,
    });
  }
  return {
    source: "opencode.registry",
    ok: res.ok && rows.length > 0,
    status: res.status,
    ms: res.ms,
    registryProviders: Object.keys(providers).length,
    registryModels: rows.length,
    count: tracked.length,
    keys,
    ghostHits: tracked.filter((r) => r.ghost).map((r) => r.key),
    ghostSpecs,
    fingerprint: simpleHash(keys.join("|")),
    reason: res.ok
      ? rows.length
        ? null
        : "models.dev payload empty"
      : `HTTP ${res.status || 0} from models.dev`,
  };
}

function parseGoLadder(flatText, names) {
  const tokens = flatText.split(/\s+/);
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const isQuota = t === "∞" || /^[\d,]+$/.test(t);
    if (!isQuota) continue;
    for (const n of names) {
      if (out.some((row) => row.name === n)) continue;
      const words = n.split(/\s+/);
      if (words.every((w, j) => tokens[i + 1 + j] === w)) {
        out.push({ name: n, quota: t === "∞" ? "unlimited" : Number(t.replaceAll(",", "")) });
        i += words.length;
        break;
      }
    }
  }
  return names.map((n) => out.find((row) => row.name === n) ?? { name: n, quota: null });
}

export async function sniffOpencodeGo() {
  const res = await fetchJson(OPENCODE_GO_URL);
  const html = res.text || "";
  const flat = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  const introMatch = html.match(/\$(\d+)\s*(?:for your first month|first month)/i);
  const monthlyMatches = [...html.matchAll(/\$(\d+)\s*\/\s*month/g)].map((m) => Number(m[1]));
  const freeQuotaMatch = html.match(/(\d+)\s*requests\s*\/\s*day/i);
  const equiv5h = html.match(/\$(\d+)\s*per 5 hours/i);
  const equivWeek = html.match(/\$(\d+)\s*per week/i);
  const equivMonth = html.match(/\$(\d+)\s*per month/i);
  const ladder = parseGoLadder(flat, GO_LINEUP_NAMES);
  const lineup = ladder.filter((r) => r.quota != null).map((r) => r.name);
  const bits = [
    introMatch?.[1] ?? "-",
    monthlyMatches[0] != null ? String(monthlyMatches[0]) : "-",
    freeQuotaMatch?.[1] ?? "-",
    equiv5h?.[1] ?? "-",
    equivWeek?.[1] ?? "-",
    equivMonth?.[1] ?? "-",
    String(lineup.length),
    ladder.map((r) => `${r.name}:${r.quota ?? "?"}`).join(","),
    html.includes("available on Go for a limited time") ? "promo" : "nopromo",
  ];
  return {
    source: "opencode.go",
    ok: res.ok && html.length > 200,
    status: res.status,
    ms: res.ms,
    priceIntroUsd: introMatch ? Number(introMatch[1]) : null,
    priceMonthlyUsd: monthlyMatches[0] ?? null,
    freeDailyRequests: freeQuotaMatch ? Number(freeQuotaMatch[1]) : null,
    equiv5hUsd: equiv5h ? Number(equiv5h[1]) : null,
    equivWeekUsd: equivWeek ? Number(equivWeek[1]) : null,
    equivMonthUsd: equivMonth ? Number(equivMonth[1]) : null,
    lineupCount: lineup.length,
    lineupNames: lineup,
    goLadder: ladder,
    oxAlphaPromo: html.includes("available on Go for a limited time"),
    gptLunaListed: html.includes("GPT 5.6 Luna"),
    tierTabs: [
      ...new Set([...flat.matchAll(/(\d+)x(?=\s)/g)].map((m) => Number(m[1]))),
    ].filter((v) => [1, 10, 25, 50, 100, 250].includes(v)),
    fingerprint: simpleHash(bits.join("|")),
    reason: res.ok ? null : `HTTP ${res.status || 0} from opencode.ai/go`,
  };
}

export async function sniffOpencodeReleases() {
  const started = Date.now();
  if (releasesCache.value && Date.now() - releasesCache.at < RELEASES_CACHE_TTL_MS) {
    return { ...releasesCache.value, cached: true, ms: Date.now() - started };
  }
  try {
    const res = await fetchJson(OPENCODE_RELEASES_URL, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "geoff-thermometer",
      },
    });
    const rows = Array.isArray(res.json) ? res.json : [];
    const latest = rows.find((r) => !r.draft) ?? null;
    const value = {
      source: "opencode.releases",
      checkedAt: new Date().toISOString(),
      ok: res.ok && rows.length > 0,
      status: res.status,
      ms: Date.now() - started,
      latestTag: latest?.tag_name ?? null,
      latestName: latest?.name ?? null,
      latestAt: latest?.published_at ?? null,
      recentTags: rows.map((r) => r.tag_name).filter(Boolean),
      fingerprint: simpleHash(rows.map((r) => String(r.tag_name)).join("|")),
      reason: res.ok
        ? rows.length
          ? null
          : "No releases returned"
        : `HTTP ${res.status || 0} from GitHub`,
    };
    if (value.ok) releasesCache = { at: Date.now(), value };
    return value;
  } catch (error) {
    return {
      source: "opencode.releases",
      checkedAt: new Date().toISOString(),
      latestCheckedAt: releasesCache.value?.checkedAt ?? null,
      ok: false,
      status: 0,
      ms: Date.now() - started,
      latestTag: releasesCache.value?.latestTag ?? null,
      latestName: releasesCache.value?.latestName ?? null,
      latestAt: releasesCache.value?.latestAt ?? null,
      recentTags: [],
      fingerprint: null,
      reason: error?.message || String(error),
    };
  }
}

let zenErrCache = { at: 0, value: null };

export async function sniffZenErrorShape() {
  const started = Date.now();
  if (zenErrCache.value && Date.now() - zenErrCache.at < 60 * 60 * 1000) {
    return { ...zenErrCache.value, cached: true, ms: Date.now() - started };
  }
  try {
    const res = await fetchJson("https://opencode.ai/zen/v1/models/__gt_probe_nonexistent__", {
      timeoutMs: 9_000,
    });
    const body = res.text || "";
    const keys = Object.keys(res.json || {}).sort().join(",");
    const shape = res.json ? `json:${keys}` : `html:${body.length}`;
    const leakHit = /magma|stacknet|metaproof|6008/i.test(body);
    const value = {
      source: "opencode.zenerr",
      checkedAt: new Date().toISOString(),
      ok: true,
      status: res.status,
      ms: Date.now() - started,
      shape,
      leakHit,
      snippet: body.slice(0, 200),
      fingerprint: simpleHash(shape),
      reason: null,
    };
    zenErrCache = { at: Date.now(), value };
    return value;
  } catch (error) {
    return {
      source: "opencode.zenerr",
      checkedAt: new Date().toISOString(),
      ok: false,
      status: 0,
      ms: Date.now() - started,
      shape: null,
      leakHit: false,
      fingerprint: null,
      reason: error?.message || String(error),
    };
  }
}

const SOLANA_RPC_URL =
  process.env.SOLANA_RPC_URL ||
  (process.env.HELIUS_API_KEY
    ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`
    : "https://api.mainnet-beta.solana.com");
const SIM_SOL_CATCH_UP_BURST = Number(process.env.SIM_SOL_CATCH_UP_BURST || (process.env.HELIUS_API_KEY ? 350 : 60));
const SIM_SOL_CATCH_UP_PACE_MS = Number(process.env.SIM_SOL_CATCH_UP_PACE_MS || (process.env.HELIUS_API_KEY ? 15 : 60));
// Only deposits received from the campaign inception onward (default: Thu Sep 24,
// 9am ET) are shared on the desk. Older wallet history is real but not "our"
// deposits; the carried totals are scoped to this window so the pot is never a
// lifetime figure. Override via SIM_CAMPAIGN_START (ISO 8601).
const SIM_CAMPAIGN_START =
  Date.parse(process.env.SIM_CAMPAIGN_START || "2026-09-24T09:00:00-04:00");
const SIM_CAMPAIGN_START_SEC = Number.isFinite(SIM_CAMPAIGN_START) ? SIM_CAMPAIGN_START / 1000 : 0;
const SIM_CAMPAIGN_START_AT = new Date(SIM_CAMPAIGN_START_SEC * 1000).toISOString();
// Bump whenever a SOL-rail walker/scope change means carried totals must be
// rebuilt from the campaign cutoff instead of carried forward (e.g. the shared
// desk accumulated a mismatched base). Two rails: sim.chain and azy.chain.
const SOL_RAIL_SCOPE = "2026-09-25-solid";
// Semantics version for the ETH rail walker. Bump when the walk rules change: a
// carried ethScanDone=true from an older build would otherwise trick the new
// walker into stopping at the first all-known page and never backfilling the
// freshly-defined coverage.
const SIM_ETH_SCAN_EPOCH = 6;
/** StackNet's devnet-era TEST treasury. On mainnet it holds a single 0.0016 SOL dust
 * ping from a spam-distribution blaster (the ETUdaF4… → G2YxRa6w… tree), no other
 * transaction ever. It is NOT a live treasury: only used as a last-resort fallback
 * when stacknet.network publishes no treasuryAddress. If this is ever flagged as a
 * 9G funding hit it is a dust event, not StackNet capital. */
const DEVNET_TEST_TREASURY_ADDRESS = "2W5gxAio1Bz76P58EaDtGC71MuyH4ZAdXHu3qqmeGy7g";
const SIG_CACHE_TTL_MS = 10 * 60 * 1000;
let sigCache = { at: 0, value: null };

async function solanaRpc(method, params = [], { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await limitedFetch(SOLANA_RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status || 0}`);
    const json = await res.json().catch(() => null);
    if (json?.error) throw new Error(json.error.message || "solana rpc error");
    return json?.result ?? null;
  } finally {
    clearTimeout(timer);
  }
}

export async function sniffSolanaTreasury(address = DEVNET_TEST_TREASURY_ADDRESS) {
  const started = Date.now();
  const isDevnetTest = address === DEVNET_TEST_TREASURY_ADDRESS;
  try {
    const balRes = await solanaRpc("getBalance", [address, { commitment: "confirmed" }]);
    const lamports = typeof balRes?.value === "number" ? balRes.value : null;
    let sigs;
    if (sigCache.value && Date.now() - sigCache.at < SIG_CACHE_TTL_MS) {
      sigs = sigCache.value;
    } else {
      const sigRes = await solanaRpc("getSignaturesForAddress", [
        address,
        { limit: 1000, commitment: "confirmed" },
      ]);
      const rows = Array.isArray(sigRes) ? sigRes : [];
      sigs = {
        checkedAt: new Date().toISOString(),
        count: rows.length,
        pageFull: rows.length >= 1000,
        latestSlot: rows[0]?.slot ?? null,
        latestAt:
          rows[0]?.blockTime != null
            ? new Date(rows[0].blockTime * 1000).toISOString()
            : null,
      };
      sigCache = { at: Date.now(), value: sigs };
    }
return {
      source: "solana.treasury",
      ok: lamports !== null,
      status: lamports !== null ? 200 : 0,
      ms: Date.now() - started,
      address,
      cluster: "mainnet",
      devnetTest: isDevnetTest,
      knownDustTarget: isDevnetTest,
      lamports,
      sol: lamports !== null ? lamports / 1e9 : null,
      sigCount: sigs.count,
      signaturesCheckedAt: sigs.checkedAt ?? null,
      sigPageFull: sigs.pageFull,
      latestActivitySlot: sigs.latestSlot,
      latestActivityAt: sigs.latestAt,
      rpcUrl: SOLANA_RPC_URL,
      reason: lamports !== null ? null : "getBalance returned no value",
    };
  } catch (error) {
    return {
      source: "solana.treasury",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      address,
      cluster: "mainnet",
      devnetTest: isDevnetTest,
      knownDustTarget: isDevnetTest,
      lamports: null,
      sol: null,
      sigCount: sigCache.value?.count ?? null,
      signaturesCheckedAt: sigCache.value?.checkedAt ?? null,
      sigPageFull: false,
      latestActivitySlot: null,
      latestActivityAt: null,
      rpcUrl: SOLANA_RPC_URL,
      reason: error?.message || String(error),
    };
  }
}

export const DEFAULT_TOKEN_OWNER =
  process.env.GEOFF_TOKEN_OWNER ||
  process.env.GEOFF_TOKEN_AUTHORITY ||
  "D2KL4HWbc5URqBti9XLf2DwtiDYJs9wbX6z7tyWLoiH2";

function symbolFromMint(mint) {
  const known = [
    ["PAPERu8xjrqfjBLj8XG6FCiokuk7pG1GzUbRTYwX1nU", "PAPER"],
    ["CCPU6wgqmMiWigL3Tffpg7NgPfKuBRePTmrhxqqizWSa", "CCU"],
    ["CUSDxMH4nG6KeB5Qwf8ZWzEugHJBLnfcTAqk9GQy211u", "CUSD"],
    ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC"],
    ["mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", "mSOL"],
  ];
  const hit = known.find(([addr]) => addr === mint);
  if (hit) return hit[1];
  const vanity = mint.match(/^[A-Z]{3,6}/);
  return vanity ? vanity[0] : `${mint.slice(0, 4)}…`;
}

export async function sniffSolanaTokens(owner = DEFAULT_TOKEN_OWNER) {
  const started = Date.now();
  try {
    const accountsRes = await solanaRpc("getTokenAccountsByOwner", [
      owner,
      { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
      { encoding: "jsonParsed" },
    ]);
    const accounts = accountsRes?.value ?? [];
    const mints = [];
    for (const acc of accounts) {
      const info = acc?.account?.data?.parsed?.info;
      if (!info?.mint) continue;
      const supplyRes = await solanaRpc("getTokenSupply", [info.mint]);
      const sv = supplyRes?.value ?? {};
      const supplyRaw = Number(sv.amount ?? 0);
      const decimals = Number(sv.decimals ?? info.tokenAmount?.decimals ?? 0);
      mints.push({
        mint: info.mint,
        symbol: symbolFromMint(info.mint),
        balanceUi: Number(info.tokenAmount?.uiAmountString ?? 0),
        supplyUi: decimals > 0 ? supplyRaw / 10 ** decimals : supplyRaw,
        decimals,
        mintAuthority: null,
      });
    }
    for (const row of mints) {
      try {
        const mi = await solanaRpc("getAccountInfo", [row.mint, { encoding: "jsonParsed" }]);
        row.mintAuthority = mi?.value?.data?.parsed?.info?.mintAuthority ?? null;
      } catch {}
    }
    const order = [...mints].sort((a, b) => a.mint.localeCompare(b.mint));
    return {
      source: "solana.tokens",
      ok: true,
      status: 200,
      ms: Date.now() - started,
      owner,
      mints: order,
      fingerprint: simpleHash(
        order.map((m) => `${m.mint}:${m.supplyUi}`).join("|"),
      ),
      reason: null,
    };
  } catch (error) {
    return {
      source: "solana.tokens",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      owner,
      mints: [],
      fingerprint: null,
      reason: error?.message || String(error),
    };
  }
}

const POND0X_PROGRAM = "T1pyyaTNZsKv2WcRAB8oVnk93mLJw2XzjtVYqCsaHqt";
const POND0X_TREASURY = "cPUtmyb7RZhCaTusCb4qnPJjVTbwpJ6SpXUCvnBDU4a";
const POND0X_SAMPLE_TARGET = 10;
const POND0X_QUIET_MS = 90 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getTransactionWithRetry(signature) {
  const attempt = () =>
    solanaRpc("getTransaction", [
      signature,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
    ]).catch(() => null);
  let tx = await attempt();
  if (!tx) {
    await sleep(250);
    tx = await attempt();
  }
  return tx;
}

/** All system-transfer destinations of a parsed transaction, if any. */
function trixTransferDestinations(tx) {
  const destinations = new Set();
  const instructions = [
    ...(tx?.meta?.innerInstructions || []).flatMap((entry) => entry.instructions || []),
    ...(tx?.transaction?.message?.instructions || []),
  ];
  for (const instruction of instructions) {
    if (
      instruction?.program === "system" &&
      instruction?.parsed?.type === "transfer" &&
      instruction.parsed.info?.destination
    ) {
      destinations.add(instruction.parsed.info.destination);
    }
  }
  return destinations;
}

async function samplePond0xMiners(rows, target = POND0X_SAMPLE_TARGET) {
  const feePayers = new Set();
  let decoded = 0;
  const span = Math.max(1, (rows || []).length - 1);
  for (let k = 0; k < target; k += 1) {
    const idx = Math.round((k * span) / Math.max(1, target - 1));
    const row = rows?.[idx];
    if (!row?.signature) continue;
    const tx = await getTransactionWithRetry(row.signature);
    if (tx?.meta?.err || !tx?.transaction?.message?.accountKeys?.length) continue;
    decoded += 1;
    const first = tx.transaction.message.accountKeys[0];
    const payer = typeof first === "string" ? first : first?.pubkey || null;
    if (payer) feePayers.add(payer);
  }
  const unique = feePayers.size;
  const ratio = decoded > 0 ? unique / decoded : null;
  return {
    sampleCount: decoded,
    sampledUnique: unique,
    sampledUniqueRatio: ratio,
    estActiveMiners:
      ratio != null && (rows || []).length > 0
        ? Math.max(1, Math.round(rows.length * ratio))
        : null,
  };
}

/** On-chain Pond0x mining desk: aggregate activity + unique-signer estimate. No user wallets. */
export async function sniffPond0x({ previous = null } = {}) {
  const checkedAt = new Date().toISOString();
  const started = Date.now();
  const base = {
    source: "pond0x.mining",
    ok: false,
    status: 0,
    ms: null,
    checkedAt,
    program: POND0X_PROGRAM,
    treasury: POND0X_TREASURY,
    cluster: "mainnet",
    rpcUrl: SOLANA_RPC_URL,
    reason: null,
  };
  try {
    const sigRes = await solanaRpc("getSignaturesForAddress", [
      POND0X_PROGRAM,
      { limit: 1000, commitment: "confirmed" },
    ]);
    const rows = (Array.isArray(sigRes) ? sigRes : []).filter(
      (row) => !row.err && row.blockTime != null,
    );
    if (!rows.length) {
      return {
        ...base,
        ms: Date.now() - started,
        status: 200,
        reason: "No successful program signatures in window",
      };
    }

    const newestAt = new Date(rows[0].blockTime * 1000).toISOString();
    const oldestAt = new Date(rows[rows.length - 1].blockTime * 1000).toISOString();
    const spanSeconds = Math.max(1, rows[0].blockTime - rows[rows.length - 1].blockTime);
    const activityCount = rows.length;
    const pageFull = Array.isArray(sigRes) && sigRes.length >= 1000;
    const rawRate = (activityCount - 1) * 60 / spanSeconds;
    const ratePerMinute = Number.isFinite(rawRate)
      ? Math.round(rawRate * 10) / 10
      : null;

    const prevChecked = previous?.checkedAt ? Date.parse(previous.checkedAt) : NaN;
    const quiet =
      Number.isFinite(prevChecked) &&
      Date.now() - prevChecked < POND0X_QUIET_MS &&
      previous?.latestSignature === rows[0].signature;

    let sampled = false;
    let cached = quiet;
    let sampleCount = 0;
    let sampledUnique = 0;
    let sampledUniqueRatio = null;
    let estActiveMiners = null;
    if (!quiet) {
      const sample = await samplePond0xMiners(rows);
      sampled = true;
      sampleCount = sample.sampleCount;
      sampledUnique = sample.sampledUnique;
      sampledUniqueRatio = sample.sampledUniqueRatio;
      estActiveMiners = sample.estActiveMiners;
    }

    const balanceAttempt = () =>
      solanaRpc("getBalance", [POND0X_TREASURY, { commitment: "confirmed" }]).catch(() => null);
    let balRes = await balanceAttempt();
    if (!balRes) {
      await sleep(250);
      balRes = await balanceAttempt();
    }
    const treasuryLamports =
      typeof balRes?.value === "number" ? balRes.value : null;

    return {
      ...base,
      ok: true,
      status: 200,
      ms: Date.now() - started,
      latestSignature: rows[0].signature,
      activityCount,
      pageFull,
      windowSeconds: spanSeconds,
      windowMinutes: Math.round((spanSeconds / 60) * 10) / 10,
      ratePerMinute,
      sampled,
      cached,
      sampleCount,
      sampledUnique,
      sampledUniqueRatio,
      estActiveMiners,
      treasurySol: treasuryLamports != null ? treasuryLamports / 1e9 : null,
      newestAt,
      oldestAt,
      latestAt: newestAt,
    };
  } catch (error) {
    return {
      ...base,
      ms: Date.now() - started,
      reason: error?.message || String(error),
    };
  }
}

export function summarizePond0x(source) {
  if (!source || typeof source !== "object") {
    return {
      pond0xOk: false,
      pond0xRatePerMinute: null,
      pond0xActivityCount: null,
      pond0xWindowMinutes: null,
      pond0xEstActiveMiners: null,
      pond0xUniqueRatio: null,
      pond0xTreasurySol: null,
      pond0xLatestAt: null,
      pond0xSampled: false,
      pond0xReason: null,
    };
  }
  return {
    pond0xOk: Boolean(source.ok),
    pond0xRatePerMinute: source.ratePerMinute ?? null,
    pond0xActivityCount: source.activityCount ?? null,
    pond0xWindowMinutes: source.windowMinutes ?? null,
    pond0xEstActiveMiners: source.estActiveMiners ?? null,
    pond0xUniqueRatio: source.sampledUniqueRatio ?? null,
    pond0xTreasurySol: source.treasurySol ?? null,
    pond0xLatestAt: source.latestAt ?? null,
    pond0xSampled: Boolean(source.sampled),
    pond0xReason: source.reason ?? null,
  };
}

const POND0X_HOME_BASE = "https://www.pond0x.com";
const POND0X_HOME_TTL_MS = 60 * 1000;
let pond0xHomeCache = { at: 0, text: null };

/** Shared homepage read for pond0x.stats / pond0x.geoff: one fetch per pass. */
async function fetchPond0xHome() {
  if (pond0xHomeCache.text && Date.now() - pond0xHomeCache.at < POND0X_HOME_TTL_MS) {
    return pond0xHomeCache.text;
  }
  const res = await fetchJson(`${POND0X_HOME_BASE}/`, { timeoutMs: DEFAULT_TIMEOUT_MS });
  if (!res.ok || !res.text) throw new Error(`pond0x homepage HTTP ${res.status || 0}`);
  pond0xHomeCache = { at: Date.now(), text: res.text };
  return res.text;
}

/** Decode the statsData flight payload: unescape the `[1,"..."]` push, then read the RSC JSON. */
export function extractPond0xStatsBlock(html) {
  const flock = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*?statsData[\s\S]*?)"\]\)/.exec(html);
  if (!flock) return null;
  let decoded;
  try {
    decoded = JSON.parse('"' + flock[1] + '"');
  } catch {
    return null;
  }
  const keyIdx = decoded.indexOf('"statsData"');
  if (keyIdx < 0) return null;
  const open = decoded.indexOf("{", keyIdx);
  if (open < 0) return null;
  let depth = 0;
  let quote = null;
  let i = open;
  for (; i < decoded.length; i++) {
    const ch = decoded[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) return JSON.parse(decoded.slice(open, i + 1)); }
  }
  return null;
}

function roundStep(value, step) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value / step) * step
    : null;
}

/** pond0x.stats — homepage "Total Rewards Distributed" block from the flight payload. */
export async function sniffPond0xStats({ previous = null } = {}) {
  const started = Date.now();
  const base = {
    source: "pond0x.stats",
    ok: false,
    status: 0,
    ms: null,
    checkedAt: new Date().toISOString(),
    baseUrl: POND0X_HOME_BASE,
    reason: null,
  };
  const retain = (reason, status) =>
    previous?.ok && previous?.fingerprint != null
      ? {
          ...base,
          ms: Date.now() - started,
          status,
          checkedAt: previous.checkedAt,
          lastAttemptAt: new Date().toISOString(),
          stale: true,
          reason,
          usdTotal: previous.usdTotal,
          usdEthRewards: previous.usdEthRewards,
          usdSolRewards: previous.usdSolRewards,
          usdClaims: previous.usdClaims,
          usdRefRewards: previous.usdRefRewards,
          usdSwapVolume: previous.usdSwapVolume,
          numSwaps: previous.numSwaps,
          fingerprint: previous.fingerprint,
        }
      : { ...base, ms: Date.now() - started, status, reason };
  try {
    const html = await fetchPond0xHome();
    const stats = extractPond0xStatsBlock(html);
    if (!stats) throw new Error("pond0x statsData block not found");
    const num = (key) => (typeof stats[key] === "number" ? stats[key] : null);
    const usdTotal = num("usd_total");
    if (usdTotal == null) throw new Error("pond0x statsData usd_total missing");
    const fingerprint = simpleHash([
      roundStep(usdTotal, 1000),
      roundStep(num("num_swaps"), 10000),
      roundStep(num("usd_swap_volume"), 1000),
    ].map((v) => (v == null ? "n" : String(v))).join("|"));
    return {
      ...base,
      ok: true,
      status: 200,
      ms: Date.now() - started,
      usdTotal,
      usdEthRewards: num("usd_eth_rewards"),
      usdSolRewards: num("usd_sol_rewards"),
      usdClaims: num("usd_claims"),
      usdRefRewards: num("usd_ref_rewards"),
      usdSwapVolume: num("usd_swap_volume"),
      numSwaps: num("num_swaps"),
      fingerprint,
    };
  } catch (error) {
    return retain(error?.message || String(error), 0);
  }
}

/** pond0x.geoff — live probe of the embedded Geoff search/chat pairing rail on pond0x.com. */
export async function sniffPond0xGeoff({ previous = null } = {}) {
  const started = Date.now();
  const base = {
    source: "pond0x.geoff",
    ok: false,
    status: 0,
    ms: null,
    checkedAt: new Date().toISOString(),
    baseUrl: POND0X_HOME_BASE,
    reason: null,
  };
  const retain = (reason, status) =>
    previous?.ok && previous?.fingerprint != null
      ? {
          ...base,
          ms: Date.now() - started,
          status,
          checkedAt: previous.checkedAt,
          lastAttemptAt: new Date().toISOString(),
          stale: true,
          reason,
          pairOk: previous.pairOk ?? null,
          paired: previous.paired,
          chatEmbedded: previous.chatEmbedded,
          providerEmbedded: previous.providerEmbedded,
          fingerprint: previous.fingerprint,
        }
      : { ...base, ms: Date.now() - started, status, reason };
  let pair = null;
  try {
    const [pairRes, html] = await Promise.all([
      fetchJson(`${POND0X_HOME_BASE}/api/geoff/pair`, { timeoutMs: DEFAULT_TIMEOUT_MS }),
      fetchPond0xHome().catch(() => null),
    ]);
    pair = pairRes;
    const paired = pair?.ok && pair.json && typeof pair.json.paired === "boolean"
      ? pair.json.paired
      : null;
    const chatEmbedded = Boolean(html?.includes('placeholder="Search or ask Geoff"'));
    const providerEmbedded = Boolean(html?.includes("GeoffProvider"));
    const fingerprint = simpleHash(`${paired}|${chatEmbedded}|${providerEmbedded}`);
    if (paired == null) throw new Error(`pond0x /api/geoff/pair did not answer (HTTP ${pair?.status || 0})`);
    return {
      ...base,
      ok: true,
      status: pair.status,
      ms: Date.now() - started,
      pairOk: true,
      paired,
      chatEmbedded,
      providerEmbedded,
      fingerprint,
    };
  } catch (error) {
    return retain(error?.message || String(error), pair?.status ?? 0);
  }
}

/** Node-key payout wallet on the public 9G SOL leaderboard. Sender identities are hashed, never kept in full. */
const GEOF_KEYS_9G_WALLET = "9GjEVnpWiLe2uknUmtaH6DSfgcBvL66DtSKGREXDctZU";
const GEOF_KEYS_9G_DECODE_LIMIT = 10;
const GEOF_KEYS_9G_HISTORY_DAYS = 14;
const GEOF_KEYS_9G_HISTORY_MS = GEOF_KEYS_9G_HISTORY_DAYS * 24 * 60 * 60 * 1000;
const GEOF_KEYS_9G_HISTORY_DECODE_LIMIT = 25;
const GEOF_KEYS_9G_HISTORY_SEED_LIMIT = 25;
const GEOF_KEYS_9G_HISTORY_SEEN_LIMIT = 1_200;
const GEOF_KEYS_9G_CACHE_MS = 15 * 60 * 1000;
let geof9gCache = { at: 0, value: null };

const hash9gAddr = (addr) =>
  createHash("sha256").update(String(addr)).digest("hex").slice(0, 16);

function decode9gInbound(row, tx) {
  if (!tx?.meta?.preBalances || tx.meta.err || !Array.isArray(tx.meta.preBalances) || !Array.isArray(tx.meta.postBalances)) return null;
  const keys = tx.transaction?.message?.accountKeys || [];
  const index = keys.findIndex(
    (key) => (typeof key === "string" ? key : key?.pubkey) === GEOF_KEYS_9G_WALLET,
  );
  if (index < 0) return null;
  const lamports = tx.meta.postBalances[index] - tx.meta.preBalances[index];
  if (lamports <= 0) return null;
  const payer = keys[0] ? (typeof keys[0] === "string" ? keys[0] : keys[0]?.pubkey) : null;
  return {
    signature: row.signature,
    at: row.blockTime * 1000,
    sol: lamports / 1e9,
    senderHash: payer ? hash9gAddr(payer) : null,
  };
}

function prune9gLedger(entries, now) {
  const cutoff = now - GEOF_KEYS_9G_HISTORY_MS;
  return entries
    .filter((entry) => entry?.signature && Number.isFinite(entry.at) && entry.at >= cutoff)
    .sort((a, b) => b.at - a.at);
}

export async function sniffNodeKeys9g({ previous = null } = {}) {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const base = {
    source: "geoff.keys.9g",
    ok: false,
    status: 0,
    ms: null,
    checkedAt: startedAt,
    wallet: GEOF_KEYS_9G_WALLET,
    cluster: "mainnet",
    reason: null,
  };
  if (geof9gCache.value && Date.now() - geof9gCache.at < GEOF_KEYS_9G_CACHE_MS) {
    return { ...geof9gCache.value, cached: true, ms: Date.now() - started };
  }
  try {
    const sigRes = await solanaRpc("getSignaturesForAddress", [
      GEOF_KEYS_9G_WALLET,
      { limit: 1000, commitment: "confirmed" },
    ]);
    const rows = (Array.isArray(sigRes) ? sigRes : []).filter(
      (row) => !row.err && row.blockTime != null,
    );
    const inbound = [];
    const decodeCount = Math.min(GEOF_KEYS_9G_DECODE_LIMIT, rows.length);
    for (let k = 0; k < decodeCount; k += 1) {
      const row = rows[k];
      const tx = await getTransactionWithRetry(row.signature);
      const decoded = decode9gInbound(row, tx);
      if (decoded) inbound.push(decoded);
    }
    inbound.sort((a, b) => b.at - a.at);
    const now = Date.now();
    const dayAgo = now - 24 * 3600 * 1000;
    const recent24h = inbound.filter((r) => r.at >= dayAgo);
    const solIn = inbound.reduce((sum, r) => sum + r.sol, 0);

    const previousLedger = Array.isArray(previous?.inflowLedger) ? previous.inflowLedger : [];
    const previousSeen = new Set(Array.isArray(previous?.historySeen) ? previous.historySeen : []);
    const previousQueue = Array.isArray(previous?.historyQueue) ? previous.historyQueue : [];
    let historyRows = rows.map((row) => ({ signature: row.signature, blockTime: row.blockTime }));
    let historyBefore = previous?.historyBefore || historyRows.at(-1)?.signature || null;
    let historyScannedOldestAt = previous?.historyScannedOldestAt || (historyRows.at(-1)?.blockTime ? historyRows.at(-1).blockTime * 1000 : null);
    if (!previousQueue.length && previous?.historyComplete !== true && previous?.historyBefore) {
      const older = await solanaRpc("getSignaturesForAddress", [
        GEOF_KEYS_9G_WALLET,
        { limit: 1000, before: previous.historyBefore, commitment: "confirmed" },
      ]);
      const olderRows = (Array.isArray(older) ? older : [])
        .filter((row) => !row.err && row.blockTime != null)
        .map((row) => ({ signature: row.signature, blockTime: row.blockTime }));
      if (olderRows.length) {
        historyRows = [...historyRows, ...olderRows];
        historyBefore = olderRows.at(-1).signature;
        historyScannedOldestAt = olderRows.at(-1).blockTime * 1000;
      } else {
        historyScannedOldestAt = 0;
      }
    }
    const currentRows = historyRows;
    const queued = new Set(previousQueue.map((row) => row.signature));
    const historyQueue = [...previousQueue];
    for (const row of currentRows) {
      if (!row.signature || previousSeen.has(row.signature) || queued.has(row.signature)) continue;
      historyQueue.push(row);
      queued.add(row.signature);
    }
    const historyDecodeLimit = previous?.historySeeded === true
      ? GEOF_KEYS_9G_HISTORY_DECODE_LIMIT
      : GEOF_KEYS_9G_HISTORY_SEED_LIMIT;
    const historyBatch = historyQueue.splice(0, historyDecodeLimit);
    const historyDecoded = [];
    for (const row of historyBatch) {
      const tx = await getTransactionWithRetry(row.signature);
      const decoded = decode9gInbound(row, tx);
      if (decoded) historyDecoded.push(decoded);
    }
    const ledgerBySignature = new Map(previousLedger.map((entry) => [entry.signature, entry]));
    for (const entry of historyDecoded) ledgerBySignature.set(entry.signature, entry);
    const inflowLedger = prune9gLedger([...ledgerBySignature.values()], now);
    const historySeen = [...new Set([
      ...currentRows.map((row) => row.signature).filter(Boolean),
      ...(Array.isArray(previous?.historySeen) ? previous.historySeen : []),
    ])].slice(0, GEOF_KEYS_9G_HISTORY_SEEN_LIMIT);
    const historyOldestAt = inflowLedger.at(-1)?.at ?? null;
    const historyComplete = historyQueue.length === 0 && historyScannedOldestAt !== null && historyScannedOldestAt <= now - GEOF_KEYS_9G_HISTORY_MS;
    const sol14d = inflowLedger.reduce((sum, entry) => sum + entry.sol, 0);
    const bySender = new Map();
    for (const r of inbound) {
      const key = r.senderHash || "unknown";
      const entry = bySender.get(key) || { first: r.at, last: r.at, tx: 0, sol: 0 };
      entry.first = Math.min(entry.first, r.at);
      entry.last = Math.max(entry.last, r.at);
      entry.tx += 1;
      entry.sol += r.sol;
      bySender.set(key, entry);
    }
    const cohorts = [...bySender.entries()]
      .map(([sender, entry]) => ({
        sender: sender.slice(0, 12),
        first: new Date(entry.first).toISOString(),
        last: new Date(entry.last).toISOString(),
        tx: entry.tx,
        sol: Math.round(entry.sol * 1000) / 1000,
      }))
      .sort((a, b) => b.sol - a.sol)
      .slice(0, 5);

    const senderHashes = [...bySender.keys()].filter((key) => key !== "unknown");

    const value = {
      ...base,
      ok: true,
      status: 200,
      ms: Date.now() - started,
      windowTx: rows.length,
      decoded: inbound.length,
      solIn: Math.round(solIn * 1000) / 1000,
      senders: bySender.size,
      senderHashes,
      avgSolPerTx: inbound.length ? Math.round((solIn / inbound.length) * 1000) / 1000 : null,
      sol24h: inbound.length ? Math.round(recent24h.reduce((sum, r) => sum + r.sol, 0) * 1000) / 1000 : null,
      tx24h: recent24h.length,
      sol14d: Math.round(sol14d * 1000) / 1000,
      tx14d: inflowLedger.length,
      historyDays: GEOF_KEYS_9G_HISTORY_DAYS,
      historyDecoded: historyDecoded.length,
      historyPending: historyQueue.length,
      historySeeded: true,
      historyComplete,
      historyBefore,
      historyScannedOldestAt,
      historyOldestAt: historyOldestAt ? new Date(historyOldestAt).toISOString() : null,
      historyQueue,
      historySeen,
      inflowLedger,
      cohorts,
      newestAt: inbound[0] ? new Date(inbound[0].at).toISOString() : null,
      oldestAt: inbound.at(-1) ? new Date(inbound.at(-1).at).toISOString() : null,
      cached: false,
      reason: null,
    };
    geof9gCache = { at: Date.now(), value };
    return value;
  } catch (error) {
    return {
      ...base,
      ms: Date.now() - started,
      reason: error?.message || String(error),
    };
  }
}

export function summarizeKey9g(source) {
  if (!source || typeof source !== "object") {
    return {
      key9gOk: false,
      key9gSolIn: null,
      key9gSenders: null,
      key9gDecoded: null,
      key9gSol24h: null,
      key9gTx24h: null,
      key9gSol14d: null,
      key9gTx14d: null,
      key9gHistoryComplete: false,
      key9gCohorts: [],
      key9gFundingHits: [],
      key9gNewestAt: null,
      key9gReason: null,
    };
  }
  const visited = new Set();
  const hits = [];
  for (const [label, address] of [
    ["stacknet-devnet-test-treasury (dust target)", DEVNET_TEST_TREASURY_ADDRESS],
    ["pond0x-treasury", POND0X_TREASURY],
  ]) {
    const digest = hash9gAddr(address);
    if (
      Array.isArray(source.senderHashes) &&
      source.senderHashes.includes(digest) &&
      !visited.has(digest)
    ) {
      visited.add(digest);
      hits.push(label);
    }
  }
  return {
    key9gOk: Boolean(source.ok),
    key9gSolIn: source.solIn ?? null,
    key9gSenders: source.senders ?? null,
    key9gDecoded: source.decoded ?? null,
    key9gSol24h: source.sol24h ?? null,
    key9gTx24h: source.tx24h ?? null,
    key9gSol14d: source.sol14d ?? null,
    key9gTx14d: source.tx14d ?? null,
    key9gHistoryComplete: source.historyComplete === true,
    key9gCohorts: Array.isArray(source.cohorts) ? source.cohorts : [],
    key9gFundingHits: hits,
    key9gNewestAt: source.newestAt ?? null,
    key9gReason: source.reason ?? null,
  };
}

/** Public docs pages we fingerprint so silent surface moves show up in the feed. */
const DOCS_SURFACE_PAGES = [
  // Introduction
  { id: "api-overview", path: "/introduction/overview", label: "API Overview" },
  { id: "quickstart", path: "/introduction/quickstart", label: "Quickstart" },
  { id: "auth", path: "/introduction/authentication", label: "Authentication" },
  { id: "x402", path: "/introduction/x402-payg", label: "x402 PAYG" },
  { id: "models", path: "/introduction/models", label: "Models" },
  // Geoff Code
  { id: "geoff-code", path: "/geoff-code/getting-started", label: "Geoff Code" },
  { id: "geoff-code-use-cases", path: "/geoff-code/use-cases", label: "Geoff Code Use Cases" },
  { id: "geoff-code-mcp", path: "/geoff-code/mcp", label: "Geoff Code MCP" },
  { id: "geoff-code-plugins", path: "/geoff-code/plugins", label: "Geoff Code Plugins" },
  { id: "geoff-code-hooks", path: "/geoff-code/hooks", label: "Geoff Code Hooks" },
  { id: "geoff-code-skills", path: "/geoff-code/skills", label: "Geoff Code Skills" },
  { id: "geoff-code-subagents", path: "/geoff-code/subagents", label: "Geoff Code Subagents" },
  { id: "geoff-code-acp", path: "/geoff-code/acp", label: "Geoff Code ACP" },
  // API Reference: one representative page per published category.
  { id: "api-reference", path: "/api-reference/overview", label: "API Reference" },
  { id: "api-text", path: "/api-reference/text/openai-api", label: "OpenAI-compatible API" },
  { id: "api-text-chat", path: "/api-reference/text/chat", label: "Text Chat" },
  { id: "api-speech", path: "/api-reference/speech/t2a-http", label: "Speech API" },
  { id: "api-music-training", path: "/api-reference/training/music-lora", label: "Music LoRA training" },
  { id: "api-voice-training", path: "/api-reference/training/voice-model", label: "Voice training" },
  { id: "api-video", path: "/api-reference/video/text-to-video", label: "Video API" },
  { id: "api-image", path: "/api-reference/image/text-to-image", label: "Image API" },
  { id: "api-music", path: "/api-reference/music/generate", label: "Music API" },
  { id: "api-system-json", path: "/api-reference/systemone/json-state", label: "SystemOne JSON" },
  { id: "api-system-image", path: "/api-reference/systemone/image-state", label: "SystemOne image" },
  // Token Plan
  { id: "token-overview", path: "/token-plan/overview", label: "Token Plan Overview" },
  { id: "usage", path: "/token-plan/usage", label: "Usage & Limits" },
];

/** Prefer main/article/prose body so shared docs chrome doesn't fake-move every page. */
function extractDocsBodyText(html = "") {
  const chunk =
    (html.match(/<main[\s\S]*?<\/main>/i) || [])[0] ||
    (html.match(/<article[\s\S]*?<\/article>/i) || [])[0] ||
    (html.match(/class="[^"]*prose[^"]*"[\s\S]{0,20000}/i) || [])[0] ||
    html;
  return chunk
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Only count named rows from the capability table. Other tables describe
// parameter options, modes or status codes for the same tools.
export function mediaTools(html) {
  const clean = cell => cell.replace(/<[^>]+>/g," ").replace(/&amp;/g,"&")
    .replace(/&#39;|&apos;/g,"'").replace(/&quot;/g,'"').replace(/&nbsp;/g," ").replace(/\s+/g," ").trim();
  const body = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,"");
  for (const [,table] of body.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const headers = [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(m => clean(m[1]));
    if (!["Tool","Engine"].includes(headers[0]) || headers[1] !== "Capability") continue;
    const tools = new Map();
    for (const [,row] of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const [id,description,inputs] = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => clean(m[1]));
      if (!id || id === "auto") continue;
      if (!description || !/^[\w.-]{1,120}$/.test(id)) return null;
      tools.set(id,{id,description:description.slice(0,600),inputs:inputs && inputs !== "None" ? inputs.slice(0,240) : null});
    }
    return tools.size ? [...tools.values()] : null;
  }
  return null;
}

function extractDocsFingerprint(html = "") {
  const title = (html.match(/<title>([^<]+)<\/title>/i) || [])[1] || "";
  const text = extractDocsBodyText(html).slice(0, 50_000);
  const modelHits = [
    ...new Set(
      [...text.matchAll(/\b(magma(?:-2\.1)?|pyro(?::max)?|wildfire(?::preview)?|jef|preview|stack-embed|mom-preview)\b/gi)].map((m) =>
        m[0].toLowerCase(),
      ),
    ),
  ].sort();
  const featureHits = [
    ...new Set(
      [
        "x402",
        "plugins",
        "hooks",
        "skills",
        "subagents",
        "acp",
        "mcp",
        "geoff code",
        "token plan",
        "model training",
        "sandbox",
        "voice clone",
        "wildfire",
        "orchestration effort",
        "resume",
      ].filter((k) => new RegExp(`\\b${k.replace(/\s+/g, "\\s+")}\\b`, "i").test(text)),
    ),
  ].sort();
  const transportHits = [
    ...new Set(
      ["sse", "stdio", "streamable http", "websocket", "http", "acp"]
        .filter((k) => new RegExp(`\\b${k.replace(/\s+/g, "\\s+")}\\b`, "i").test(text)),
    ),
  ].sort();
  const toolAcross = text.match(/(\d+)\s+tools?\s+across\s+(\d+)\s+groups?/i);
  const toolHint = toolAcross
    ? `${toolAcross[1]}/${toolAcross[2]}`
    : /MCP tools|tool groups|\b\d+\s+tools?\b/i.test(text)
      ? (text.match(/\b(\d+)\s+tools?\b/i) || [])[1] || "tools"
      : null;
  return {
    title: title.replace(/&amp;/g, "&").slice(0, 120),
    chars: text.length,
    modelHits,
    featureHits,
    transportHits,
    toolHint,
    hash: simpleHash(`${title}|${text}`),
  };
}

const EXPLORE_FEED_LIMIT = 48;

function normalizeExplorePost(post) {
  if (!post || typeof post !== "object") return null;
  const id = typeof post.id === "string" ? post.id : null;
  if (!id) return null;
  const author =
    post.author?.username ||
    post.author?.handle ||
    post.author?.name ||
    null;
  const title =
    (typeof post.content === "string" && post.content.trim()) ||
    (typeof post.title === "string" && post.title.trim()) ||
    "Untitled";
  const mediaType = typeof post.media_type === "string" ? post.media_type : "unknown";
  return {
    id,
    title: title.slice(0, 120),
    author: author ? String(author).slice(0, 64) : null,
    mediaType,
    createdAt: typeof post.created_at === "number" ? post.created_at : null,
    likes: typeof post.likes_count === "number" ? post.likes_count : null,
    views: typeof post.views_count === "number" ? post.views_count : null,
    nsfw: Boolean(post.nsfw),
  };
}

async function sniffGeoffExplore() {
  const started = Date.now();
  // Prefer www — apex can redirect; feed is often slow under parallel sniffs.
  const urls = [
    "https://www.geoff.ai/api/explore/feed?limit=" + EXPLORE_FEED_LIMIT,
    `${config.geoffBaseUrl}/api/explore/feed?limit=${EXPLORE_FEED_LIMIT}`,
  ];
  let lastError = null;

  for (const url of [...new Set(urls)]) {
    try {
      const res = await fetchJson(url, {
        headers: { Accept: "application/json" },
        timeoutMs: 28_000,
      });
      const posts = Array.isArray(res.json?.posts)
        ? res.json.posts.map(normalizeExplorePost).filter(Boolean)
        : [];
      const ids = posts.map((p) => p.id);
      const mediaCounts = {};
      for (const p of posts) {
        mediaCounts[p.mediaType] = (mediaCounts[p.mediaType] || 0) + 1;
      }
      const authors = [...new Set(posts.map((p) => p.author).filter(Boolean))].sort();
      const fingerprint = simpleHash(ids.slice().sort().join("|"));

      return {
        source: "geoff.explore",
        ok: res.ok && posts.length > 0,
        status: res.status,
        ms: Date.now() - started,
        url: "https://www.geoff.ai/explore",
        feedUrl: url,
        count: posts.length,
        hasMore: Boolean(res.json?.hasMore),
        page: res.json?.page ?? null,
        fingerprint,
        ids,
        mediaCounts,
        authors,
        authorCount: authors.length,
        sample: posts.slice(0, 6),
        reason: res.ok
          ? posts.length
            ? null
            : "Explore feed returned zero posts"
          : `Explore feed HTTP ${res.status}`,
      };
    } catch (error) {
      lastError = error;
    }
  }

  return {
    source: "geoff.explore",
    ok: false,
    status: 0,
    ms: Date.now() - started,
    url: "https://www.geoff.ai/explore",
    count: 0,
    fingerprint: null,
    ids: [],
    mediaCounts: {},
    authors: [],
    authorCount: 0,
    sample: [],
    reason: lastError?.message || String(lastError) || "Explore feed failed",
  };
}

/**
 * Max × Solana surface — public route existence (auth-gated, but redirects prove the lanes).
 * Caught in client as: /max || (/max/solana/* && !/max/solana/portfolio)
 */
const MAX_SOLANA_ROUTES = [
  { id: "max", path: "/max", label: "Max hub" },
  { id: "max-solana", path: "/max/solana", label: "Max × Solana" },
  { id: "max-solana-watch", path: "/max/solana/watch", label: "Max × Solana watch" },
  { id: "max-solana-portfolio", path: "/max/solana/portfolio", label: "Max × Solana portfolio" },
];

async function probeRoute(path) {
  const started = Date.now();
  // Prefer www — apex often 307s to www before the real /connect gate.
  let url = `https://www.geoff.ai${path}`;
  let lastStatus = 0;
  let lastLoc = null;
  let redirectUrl = null;
  let toConnect = false;

  try {
    for (let hop = 0; hop < 5; hop++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
      let res;
      try {
        res = await limitedFetch(url, {
          method: "GET",
          redirect: "manual",
          headers: {
            Accept: "text/html,application/xhtml+xml",
            "User-Agent": "GeoffThermometer/1.0 (+max-solana route probe)",
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      lastStatus = res.status;
      lastLoc = res.headers.get("location") || null;

      if (lastStatus >= 300 && lastStatus < 400 && lastLoc) {
        const next = new URL(lastLoc, url);
        redirectUrl = next.searchParams.get("redirectUrl") || redirectUrl;
        if (next.pathname === "/connect" || redirectUrl) {
          toConnect = true;
          break;
        }
        url = next.toString();
        continue;
      }

      // Final non-redirect response
      break;
    }

    return {
      id: path,
      path,
      status: lastStatus,
      ms: Date.now() - started,
      location: lastLoc,
      redirectUrl,
      toConnect,
      // Lane is "live" if it auth-gates to connect or serves 200 (public open)
      live: toConnect || lastStatus === 200,
    };
  } catch (error) {
    return {
      id: path,
      path,
      status: 0,
      ms: Date.now() - started,
      location: null,
      redirectUrl: null,
      toConnect: false,
      live: false,
      error: error.message || String(error),
    };
  }
}

async function sniffGeoffMaxSolana() {
  const started = Date.now();
  const settled = await Promise.allSettled(
    MAX_SOLANA_ROUTES.map(async (route) => {
      const probe = await probeRoute(route.path);
      return { ...route, ...probe, id: route.id };
    }),
  );

  const routes = settled
    .filter((r) => r.status === "fulfilled")
    .map((r) => r.value);
  const live = routes.filter((r) => r.live);
  const fingerprint = simpleHash(
    routes
      .map((r) => `${r.id}:${r.status}:${r.toConnect ? "connect" : r.live ? "open" : "down"}`)
      .sort()
      .join("|"),
  );

  return {
    source: "geoff.max.solana",
    ok: live.length > 0,
    status: live.length ? 200 : 0,
    ms: Date.now() - started,
    fingerprint,
    liveCount: live.length,
    total: MAX_SOLANA_ROUTES.length,
    solanaLive: Boolean(routes.find((r) => r.id === "max-solana" && r.live)),
    portfolioLive: Boolean(routes.find((r) => r.id === "max-solana-portfolio" && r.live)),
    maxLive: Boolean(routes.find((r) => r.id === "max" && r.live)),
    routes,
    note: "Public redirect probe only — Max×Solana is auth-gated; 307→/connect means the lane exists.",
    reason: live.length
      ? null
      : "No Max/Solana routes answered with connect-gate or 200",
  };
}

/** Historically watched auth-gated geoff.ai shells; catch-all /connect is not product proof. */
const PRODUCT_LANES = [
  { id: "hq", path: "/hq", label: "HQ" },
  { id: "studio", path: "/studio", label: "Studio" },
  { id: "skills", path: "/skills", label: "Skills" },
  { id: "code", path: "/code", label: "Geoff Code" },
  { id: "claw", path: "/claw", label: "Claw" },
  { id: "social", path: "/social", label: "Social" },
  { id: "max", path: "/max", label: "Max" },
];

async function sniffGeoffProductLanes() {
  const started = Date.now();
  const settled = await Promise.allSettled(
    PRODUCT_LANES.map(async (route) => {
      const probe = await probeRoute(route.path);
      return { ...route, ...probe, id: route.id };
    }),
  );

  const routes = settled
    .filter((r) => r.status === "fulfilled")
    .map((r) => r.value);
  const live = routes.filter((r) => r.live);
  const fingerprint = simpleHash(
    routes
      .map((r) => `${r.id}:${r.status}:${r.toConnect ? "connect" : r.live ? "open" : "down"}`)
      .sort()
      .join("|"),
  );
  const liveLabels = live.map((r) => r.label || r.id);

  return {
    source: "geoff.product.lanes",
    ok: live.length > 0,
    status: live.length ? 200 : 0,
    ms: Date.now() - started,
    fingerprint,
    liveCount: live.length,
    total: PRODUCT_LANES.length,
    liveLabels,
    hqLive: Boolean(routes.find((r) => r.id === "hq" && r.live)),
    studioLive: Boolean(routes.find((r) => r.id === "studio" && r.live)),
    skillsLive: Boolean(routes.find((r) => r.id === "skills" && r.live)),
    codeLive: Boolean(routes.find((r) => r.id === "code" && r.live)),
    clawLive: Boolean(routes.find((r) => r.id === "claw" && r.live)),
    socialLive: Boolean(routes.find((r) => r.id === "social" && r.live)),
    maxLive: Boolean(routes.find((r) => r.id === "max" && r.live)),
    routes,
    note: "Docs-allowlisted connect-gate probe — HQ / Studio / Skills / Code / Claw / Social / Max. Catch-all /connect alone is not proof.",
    reason: live.length
      ? null
      : "No product lanes answered with connect-gate or 200",
  };
}

const PUBLIC_SURFACE_ROUTES = [
  { id: "home", path: "/", label: "home" },
  { id: "explore", path: "/explore", label: "explore" },
  { id: "music", path: "/music", label: "music" },
  { id: "image", path: "/image", label: "image" },
  { id: "video", path: "/video", label: "video" },
];

async function sniffGeoffPublicSurfaces() {
  const started = Date.now();
  const settled = await Promise.allSettled(
    PUBLIC_SURFACE_ROUTES.map(async (route) => {
      const res = await fetchJson(`${config.geoffBaseUrl}${route.path}`, {
        headers: { Accept: "text/html" },
      });
      return {
        ...route,
        url: res.url || `${config.geoffBaseUrl}${route.path}`,
        ok: res.ok,
        status: res.status,
        ms: res.ms,
        bytes: Buffer.byteLength(res.text || "", "utf8"),
        hash: bodyHash(res.text),
        note: "Geoff",
      };
    }),
  );
  const routes = settled.map((result, index) =>
    result.status === "fulfilled"
      ? result.value
      : {
          ...PUBLIC_SURFACE_ROUTES[index],
          url: `${config.geoffBaseUrl}${PUBLIC_SURFACE_ROUTES[index].path}`,
          ok: false,
          status: 0,
          ms: null,
          bytes: 0,
          hash: null,
          note: "Geoff",
          error: result.reason?.message || String(result.reason),
        },
  );
  const live = routes.filter((route) => route.ok);
  const fingerprint = bodyHash(
    routes
      .map((route) => `${route.id}:${route.status}:${route.id === "home" ? "dynamic" : route.hash || "none"}`)
      .join("|"),
  );
  return {
    source: "geoff.public.surfaces",
    ok: live.length === routes.length,
    status: live.length === routes.length ? 200 : live.length ? 207 : 0,
    ms: Date.now() - started,
    liveCount: live.length,
    total: routes.length,
    fingerprint,
    routes,
    note: "Public HTML response probe. Stable hashes mean stable response bodies, not ownership or partnership.",
    reason: live.length === routes.length ? null : `${live.length}/${routes.length} public Geoff surfaces answered`,
  };
}

/** Auth-gated billing / subscription shells on geoff.ai — public route probe only. */
const SUBSCRIPTION_ROUTES = [
  { id: "account", path: "/account", label: "Account" },
  { id: "billing", path: "/billing", label: "Billing" },
  { id: "plan", path: "/plan", label: "Plan" },
  { id: "plans", path: "/plans", label: "Plans" },
  { id: "subscription", path: "/subscription", label: "Subscription" },
];

async function sniffGeoffSubscription() {
  const started = Date.now();
  const settled = await Promise.allSettled(
    SUBSCRIPTION_ROUTES.map(async (route) => {
      const probe = await probeRoute(route.path);
      return { ...route, ...probe, id: route.id };
    }),
  );

  const routes = settled
    .filter((r) => r.status === "fulfilled")
    .map((r) => r.value);
  const live = routes.filter((r) => r.live);
  const fingerprint = simpleHash(
    routes
      .map((r) => `${r.id}:${r.status}:${r.toConnect ? "connect" : r.live ? "open" : "down"}`)
      .sort()
      .join("|"),
  );
  const liveLabels = live.map((r) => r.label || r.id);

  return {
    source: "geoff.subscription",
    ok: live.length > 0,
    status: live.length ? 200 : 0,
    ms: Date.now() - started,
    fingerprint,
    liveCount: live.length,
    total: SUBSCRIPTION_ROUTES.length,
    liveLabels,
    accountLive: Boolean(routes.find((r) => r.id === "account" && r.live)),
    billingLive: Boolean(routes.find((r) => r.id === "billing" && r.live)),
    plansLive: Boolean(routes.find((r) => r.id === "plans" && r.live)),
    subscriptionLive: Boolean(routes.find((r) => r.id === "subscription" && r.live)),
    routes,
    note: "Public route probe — billing/plans/subscription shells exist as app routes; API (/api/v2 + /stacks/*) is auth-gated.",
    reason: live.length
      ? null
      : "No billing/subscription routes answered with connect-gate or 200",
  };
}

export async function sniffGeoffDocsSurface() {
  const started = Date.now();
  const settled = await Promise.allSettled(
    DOCS_SURFACE_PAGES.map((page) =>
      fetchJson(`https://docs.geoff.ai${page.path}`, {
        headers: { Accept: "text/html,application/xhtml+xml" },
      }).then((res) => ({ page, res })),
    ),
  );

  const pages = [];
  for (const [index, row] of settled.entries()) {
    if (row.status !== "fulfilled") {
      pages.push({ ...DOCS_SURFACE_PAGES[index], ok: false, status: 0, reason: row.reason?.message || "Read failed" });
      continue;
    }
    const { page, res } = row.value;
    if (!res.ok || !res.text) {
      pages.push({
        id: page.id,
        path: page.path,
        label: page.label,
        ok: false,
        status: res.status,
      });
      continue;
    }
    const fp = extractDocsFingerprint(res.text);
    if (["api-video","api-image","api-music"].includes(page.id)) {
      fp.tools = mediaTools(res.text);
      fp.toolHint = fp.tools ? String(fp.tools.length) : null;
    }
    pages.push({
      id: page.id,
      path: page.path,
      label: page.label,
      ok: true,
      status: res.status,
      ...fp,
    });
  }

  const okPages = pages.filter((p) => p.ok);
  const publishedModelLayers = (pages.find((p) => p.id === "models")?.modelHits || [])
    .filter((id) => ["magma", "magma-2.1", "pyro", "wildfire", "wildfire:preview", "jef"].includes(id));
  const fingerprint = simpleHash(
    okPages.map((p) => `${p.id}:${p.hash}`).sort().join("|"),
  );

  return {
    source: "geoff.docs.surface",
    ok: okPages.length > 0,
    status: okPages.length ? 200 : 0,
    ms: Date.now() - started,
    scraped: okPages.length,
    total: DOCS_SURFACE_PAGES.length,
    linkedPageCount: null,
    representativeWatch: true,
    publishedModelLayers,
    checkedAt: new Date().toISOString(),
    fingerprint,
    pages,
    reason:
      okPages.length === DOCS_SURFACE_PAGES.length
        ? null
        : `Scraped ${okPages.length}/${DOCS_SURFACE_PAGES.length} docs pages`,
  };
}

async function sniffGeoffTokenPlan() {
  const started = Date.now();
  try {
    const [overview, usage] = await Promise.all([
      fetchJson(TOKEN_PLAN_URLS.overview),
      fetchJson(TOKEN_PLAN_URLS.usage),
    ]);
    const html = `${overview.text || ""}\n${usage.text || ""}`;
    const parsed = parseTokenPlanHtml(html);
    const plansLive = Boolean(overview.ok && parsed.observed.plans);
    const limitsLive = Boolean(usage.ok && parsed.observed.limits);
    const scrapedOk = plansLive && limitsLive;
    const plan = {
      ...parsed,
      observed: { plans: plansLive, limits: limitsLive },
    };
    const fingerprint = simpleHash(fingerprintTokenPlan(plan));

    return {
      source: "geoff.docs.pricing",
      ok: scrapedOk,
      status: scrapedOk ? 200 : !overview.ok ? overview.status : usage.status || 0,
      ms: Date.now() - started,
      scraped: scrapedOk,
      fingerprint,
      model: plan.model,
      unfilteredNote: plan.unfilteredNote,
      plans: plan.plans,
      estimates: plan.estimates,
       matrix: plan.matrix || [],
       wins: plan.wins || [],
      observed: plan.observed,
      sections: {
        plans: { live: plansLive, status: overview.status, sourceUrl: TOKEN_PLAN_URLS.overview },
        limits: { live: limitsLive, status: usage.status, sourceUrl: TOKEN_PLAN_URLS.usage },
        features: { live: overview.ok, status: overview.status, sourceUrl: TOKEN_PLAN_URLS.overview },
        yields: { live: false, status: null, sourceUrl: null },
      },
      sourceUrls: TOKEN_PLAN_URLS,
       reason: scrapedOk ? null : "Live Token Plan parse incomplete — values withheld",
    };
  } catch (error) {
    return {
      source: "geoff.docs.pricing",
      ok: false,
      skipped: false,
      status: 0,
      ms: Date.now() - started,
      scraped: false,
       fingerprint: null,
       model: "Public docs response unavailable",
       unfilteredNote: null,
       plans: [],
       estimates: null,
       matrix: [],
       wins: [],
      observed: { plans: false, limits: false },
      sections: {
        plans: { live: false, status: 0, sourceUrl: TOKEN_PLAN_URLS.overview },
        limits: { live: false, status: 0, sourceUrl: TOKEN_PLAN_URLS.usage },
        features: { live: false, status: 0, sourceUrl: TOKEN_PLAN_URLS.overview },
        yields: { live: false, status: null, sourceUrl: null },
      },
      sourceUrls: TOKEN_PLAN_URLS,
       reason: `Docs sniff failed (${error.message}); values withheld`,
    };
  }
}

const TRIX_BASE_URL = "https://trix.market";
const MAX_TRIX_HISTORY_RECORDS = 2_000;
const MAX_TRIX_HISTORY_IDS = 10_000;
const MAX_TRIX_MINTS = 3_000;
const MAX_TRIX_SCANNED_MINTS = 3_000;
const MAX_TRIX_INFERRED_SIGS = 3_000;
const TRIX_LAUNCH_CATALOG_TTL_MS = 6 * 60 * 60 * 1_000;
const TRIX_TIMEOUT_MS = 6_000;
const TRIX_LAUNCH_PAGE_SIZE = 500;
const TRIX_LAUNCH_SOURCE_URL = `${TRIX_BASE_URL}/api/launches?limit=500&offset=0&sort=marketCap`;
const TRIX_BOXES_SOURCE_URL = "https://www.trix.market/api/mkt/leaderboard";
const TRIX_BOXES_ROW_LIMIT = 25;
const TRIX_BOXBOARD_SOURCE_URL = "https://doswapz.com/api/trix-boxes";
// TRIX routes every box purchase through this treasury; public RPC signatures on it
// track live box buy events after TRIX retired /api/mkt/state.
const TRIX_BOX_TREASURY = "D8LYYHufXvEVAfMKfmv9amKLJjdJejpXAwsM5Wqp3iQe";
const TRIX_BOX_LAUNCH_START_MS = Date.parse("2026-08-29T00:00:00Z");
const TRIX_BOX_CHAIN_PAGES = 8;
let trixBoxChainInFlight = null;

// TRIX sells boxes as a wallet-scoped *preorder* against its BuyPack program,
// not as a plain NFT mint. /api/mkt/g is the only public (wallet-free) gate.
// This first-party gate does not identify or verify purchase receipts. The
// separate DOSWAPZ box-board source carries its attributed program and census.
const TRIX_PREORDER_STATE_URL = `${TRIX_BASE_URL}/api/mkt/g`;
// A second public route that returns the same global gate; probing it lets the
// source corroborate the verdict instead of trusting one endpoint.
const TRIX_PREORDER_ALIAS_ROUTES = ["/api/mkt/preorder"];
// Probed only to publish their status codes: TRIX retired these, and the
// eligibility route is session-scoped, which is why an anonymous read cannot
// answer "can this wallet order?".
const TRIX_PREORDER_RETIRED_ROUTES = ["/api/mkt/state", "/api/mkt/leaderboard"];
const TRIX_PREORDER_SCOPED_ROUTES = ["/api/mkt/g/eligibility"];
let trixPreorderInFlight = null;
// Button states copied from the shipped trix.market preorder bundle, in the
// order the component evaluates them. Each row explains a label a wallet can
// actually get stuck on, so the desk can decode a stuck button instead of
// guessing. `global` marks rows resolvable without wallet data.
const TRIX_PREORDER_GATES = [
  { order: 1, label: "ORDERING", cause: "An order is already being submitted, or a preflight check is running.", walletScoped: true, global: false },
  { order: 2, label: "MORE RELEASE SOON", cause: "This address is not eligible yet and TRIX is still releasing boxes to it.", walletScoped: true, global: false },
  { order: 3, label: "SOLD OUT", cause: "The current round is fully allocated.", walletScoped: false, global: true },
  { order: 4, label: "Loading...", cause: "Eligibility has not resolved, or a previous order left the wallet in needsReview / failed / refunded state, which pins the button.", walletScoped: true, global: false },
  { order: 5, label: "INSUFFICIENT SOL", cause: "maxAffordable from /api/mkt/g/eligibility is below the requested quantity.", walletScoped: true, global: false },
  { order: 6, label: "WAIT m:ss", cause: "Per-wallet cooldown: TRIX throttles one committed box per 60s.", walletScoped: true, global: false },
  { order: 7, label: "TRY AGAIN", cause: "Eligibility came back with an error for this wallet.", walletScoped: true, global: false },
  { order: 8, label: "RESUME REMAINING", cause: "A partially paid order is saved locally and needs payment to finish.", walletScoped: true, global: false },
  { order: 9, label: "PREORDER N", cause: "Eligible, funded, off cooldown: this is the only clickable state.", walletScoped: true, global: true },
];

const DIBZI_BASE_URL = "https://dibzi.ai";
const DIBZI_PROGRAM_ID = "3VQDLcMiUrqLHXhkinwj9AW9h5BHdqYkv4AY2cyTv7gS";
const DIBZI_TIMEOUT_MS = 6_000;
// Keep the read bounded, but above the current board size so the dashboard does
// not present an artificial ceiling as if it were a site total.
const DIBZI_NAME_LIMIT = 2_500;
const DIBZI_BIDS_PER_NAME_LIMIT = 250;
const DIBZI_RECENT_BID_LIMIT = 60;
const DIBZI_WALLET_LIMIT = 25;
// The open board is derived from the FULL /api/names response, not the
// DIBZI_NAME_LIMIT sample: the sample truncates below the current board size and
// silently drops still-open auctions, which would understate what can be bid on.
const DIBZI_OPEN_BOARD_LIMIT = 60;
const DIBZI_MINUTE_MS = 60_000;

export async function sniffDibziAbout() {
  const started = Date.now();
  const sourceUrl = `${DIBZI_BASE_URL}/about`;
  try {
    const res = await fetchJson(sourceUrl, { timeoutMs: DIBZI_TIMEOUT_MS });
    const html = String(res.text || "");
    const markers = {
      context: html.includes("Names for context."),
      ownership: html.includes("Metaplex Core") && html.includes("Ownership stays in your wallet"),
      resolution: html.includes("renews yearly") && html.includes("renewal keeps resolution active"),
      digest: html.includes("SHA-256 digest"),
      economics: html.includes("NAME ECONOMICS") && html.includes("Auctions run six hours"),
    };
    const pageAvailable = res.ok && html.length > 500;
    return {
      source: "dibzi.about",
      ok: pageAvailable,
      status: res.status,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl,
      fingerprint: html ? simpleHash(html) : null,
      contentStatus: "browser-rendered",
      headline: pageAvailable ? "Names for context." : null,
      thesis: pageAvailable ? "A proposed onchain namespace for AI context." : null,
      sections: [
        { id: "primitive", title: "The primitive", text: "A stable, transferable name for prompts and reference material, backed by a Solana asset and content hash." },
        { id: "ownership", title: "Own the name", text: "Metaplex Core ownership stays in the wallet until transfer; ownership has no annual renewal." },
        { id: "resolution", title: "Resolve the record", text: "Resolution is separate from ownership and renews yearly to keep the record active." },
        { id: "integrity", title: "Verify the record", text: "The record publishes a SHA-256 digest for comparing retrieved content with the committed version." },
        { id: "economics", title: "Name economics", text: "Opening bids range from 0.069 to 0.33 SOL; buy-it-now is 1 SOL; auctions run six hours." },
      ],
      economics: {
        openingBidSol: "0.069–0.33",
        buyItNowSol: 1,
        auctionHours: 6,
        extensionMinutes: 15,
        platformFeePercent: 5,
        renewalSolPerYear: 0.1,
      },
      markers,
      reason: pageAvailable ? "About copy is rendered in the browser; summary is a source-linked observation." : "About page response unavailable",
    };
  } catch (error) {
    return {
      source: "dibzi.about",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl,
      fingerprint: null,
      contentStatus: "unavailable",
      headline: null,
      thesis: null,
      sections: [],
      economics: null,
      markers: {},
      reason: error?.message || String(error),
    };
  }
}

function dibziNumber(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function dibziDate(value) {
  const number = dibziNumber(value);
  const time = number !== null ? number : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * Read DIBZI's published bid-increment rule out of /api/config instead of
 * hardcoding it. The site publishes strings like "max(0.03 SOL, 7.5%)"; a rule
 * we cannot parse is reported as unknown rather than guessed, so a minimum bid
 * is never presented as authoritative when the site changes the rule.
 */
function dibziIncrementRule(text) {
  const source = typeof text === "string" ? text : "";
  const floor = /([\d.]+)\s*SOL/i.exec(source);
  const percent = /([\d.]+)\s*%/.exec(source);
  const floorSol = floor ? Number(floor[1]) : null;
  const fraction = percent ? Number(percent[1]) / 100 : null;
  const usable = Number.isFinite(floorSol) && floorSol >= 0 && Number.isFinite(fraction) && fraction > 0;
  return { raw: source || null, floorSol: usable ? floorSol : null, fraction: usable ? fraction : null, usable };
}

/** TRIX/DIBZI both quote SOL as lamports; keep the division in one place. */
function lamportsToSol(lamports) {
  const number = dibziNumber(lamports);
  return number === null ? null : number / 1e9;
}

function normalizeDibziBid(bid, name, profileByWallet) {
  const wallet = typeof bid?.wallet === "string" && bid.wallet ? bid.wallet : null;
  const lamports = dibziNumber(bid?.amount);
  if (!wallet || lamports === null) return null;
  return {
    name,
    wallet,
    username: profileByWallet.get(wallet)?.username || null,
    amountLamports: lamports,
    amountSol: lamports / 1e9,
    at: dibziDate(bid?.at),
    signature: typeof bid?.signature === "string" ? bid.signature : null,
  };
}

export async function sniffDibzi() {
  const started = Date.now();
  const value = {
    source: "dibzi.names",
    ok: false,
    status: 0,
    stale: false,
    sourceUrl: `${DIBZI_BASE_URL}/api/names`,
    configUrl: `${DIBZI_BASE_URL}/api/config`,
    profileUrl: `${DIBZI_BASE_URL}/api/profiles`,
    programId: DIBZI_PROGRAM_ID,
    names: [],
    recentBids: [],
    topWallets: [],
    topSales: [],
    activeNames: 0,
    soldNames: 0,
    namesTotal: 0,
      cashtagNames: 0,
      totalBids: 0,
      uniqueWallets: 0,
      totalBidSol: 0,
      activeBoardSol: 0,
      recentBidCount60m: null,
      bidsPerMinute60m: null,
      namesReported: 0,
      nameSampleTruncated: false,
    highestBidSol: null,
    highestBidName: null,
    morphEnabled: null,
    openingSol: null,
    incrementRule: null,
    flashSale: null,
    openAuctions: [],
    openAuctionsTotal: 0,
    openFloorSol: null,
    openFloorName: null,
    openFloorMinBidSol: null,
    openSingleBidCount: 0,
    morphedNamesTotal: 0,
    morphStyles: [],
    checkedAt: null,
    reason: null,
  };
  try {
    const [configRes, namesRes, profilesRes] = await Promise.all([
      fetchJson(`${DIBZI_BASE_URL}/api/config`, { timeoutMs: DIBZI_TIMEOUT_MS }),
      fetchJson(`${DIBZI_BASE_URL}/api/names`, { timeoutMs: DIBZI_TIMEOUT_MS }),
      fetchJson(`${DIBZI_BASE_URL}/api/profiles`, { timeoutMs: DIBZI_TIMEOUT_MS }),
    ]);
    if (!namesRes.ok || !Array.isArray(namesRes.json)) {
      throw new Error(`DIBZI names HTTP ${namesRes.status}`);
    }
    const profiles = Array.isArray(profilesRes.json) ? profilesRes.json : [];
    const profileByWallet = new Map(profiles.map((profile) => [profile?.wallet, profile]));
    const config = configRes.ok && configRes.json && typeof configRes.json === "object" ? configRes.json : null;
    const incrementRule = dibziIncrementRule(config?.increment);
    // Prefer the site's own clock; a board deadline judged against our clock can
    // disagree with theirs by enough to flip "open" to "closed".
    const boardNowMs = Number.isFinite(Number(config?.flashSale?.serverNow)) ? Number(config.flashSale.serverNow) : Date.now();
    const boardNow = new Date(boardNowMs).toISOString();
    // Derived from the FULL response, not the DIBZI_NAME_LIMIT sample: the
    // sample truncates below the current board size and would drop still-open
    // auctions from the count and the bid floor.
    const openRows = namesRes.json.filter((row) => {
      const endsAtMs = dibziNumber(row?.endsAt);
      return Number.isFinite(endsAtMs) && endsAtMs > boardNowMs;
    });
    const openAuctions = openRows.map((row) => {
      const currentBidSol = lamportsToSol(row?.amount);
      const endsAtMs = dibziNumber(row.endsAt);
      const step = incrementRule.usable && currentBidSol !== null
        ? Math.max(incrementRule.floorSol, currentBidSol * incrementRule.fraction)
        : null;
      return {
        name: typeof row?.name === "string" ? row.name : null,
        currentBidSol,
        minNextBidSol: step === null || currentBidSol === null ? null : Math.round((currentBidSol + step) * 1e6) / 1e6,
        endsAt: new Date(endsAtMs).toISOString(),
        minutesLeft: Math.max(0, Math.round((endsAtMs - boardNowMs) / DIBZI_MINUTE_MS)),
        bidCount: dibziNumber(row?.bidCount),
        bidderCount: dibziNumber(row?.bidderCount),
        leader: typeof row?.leader === "string" ? row.leader : null,
        leaderUsername: profileByWallet.get(row?.leader)?.username || null,
        morphed: row?.morphed === true,
        morphStyle: dibziNumber(row?.morphStyle),
      };
    })
      .filter((row) => row.name)
      .sort((a, b) => (a.currentBidSol ?? Infinity) - (b.currentBidSol ?? Infinity) || a.minutesLeft - b.minutesLeft);
    const openFloor = openAuctions[0] || null;
    let morphedNamesTotal = 0;
    const morphStyles = new Set();
    for (const row of namesRes.json) {
      if (row?.morphed !== true) continue;
      morphedNamesTotal += 1;
      const style = dibziNumber(row?.morphStyle);
      if (style !== null) morphStyles.add(style);
    }
    const allBids = [];
    const names = namesRes.json.slice(0, DIBZI_NAME_LIMIT).map((row) => {
      const amountLamports = dibziNumber(row?.amount);
      const name = {
        id: typeof row?.id === "string" ? row.id : null,
         name: typeof row?.name === "string" ? row.name : null,
         owner: typeof row?.owner === "string" ? row.owner : null,
        amountLamports,
        amountSol: amountLamports === null ? null : amountLamports / 1e9,
        leader: typeof row?.leader === "string" ? row.leader : null,
        leaderUsername: profileByWallet.get(row?.leader)?.username || null,
        endsAt: dibziDate(row?.endsAt),
        settled: row?.settled === true,
        bids: [],
      };
      if (!name.name) return null;
      name.bids = (Array.isArray(row?.bids) ? row.bids : [])
        .slice(0, DIBZI_BIDS_PER_NAME_LIMIT)
        .map((bid) => normalizeDibziBid(bid, name.name, profileByWallet))
        .filter(Boolean);
      allBids.push(...name.bids);
      return name;
    }).filter(Boolean);
    const walletMap = new Map();
    for (const bid of allBids) {
      const wallet = walletMap.get(bid.wallet) || {
        wallet: bid.wallet,
        username: bid.username,
        bids: 0,
        totalBidSol: 0,
        highestBidSol: 0,
        names: new Set(),
        latestAt: null,
        leading: 0,
      };
      wallet.username ||= bid.username;
      wallet.bids += 1;
      wallet.totalBidSol += bid.amountSol;
      wallet.highestBidSol = Math.max(wallet.highestBidSol, bid.amountSol);
      wallet.names.add(bid.name);
      if (!wallet.latestAt || (bid.at && bid.at > wallet.latestAt)) wallet.latestAt = bid.at;
      walletMap.set(bid.wallet, wallet);
    }
    for (const name of names) {
      const wallet = walletMap.get(name.leader);
      if (wallet) wallet.leading += 1;
    }
    const topWallets = [...walletMap.values()]
      .map((wallet) => ({ ...wallet, names: [...wallet.names], nameCount: wallet.names.size }))
      .sort((a, b) => b.totalBidSol - a.totalBidSol || b.bids - a.bids)
      .slice(0, DIBZI_WALLET_LIMIT)
      .map((wallet, index) => ({ rank: index + 1, ...wallet }));
    const recentBids = allBids
      .sort((a, b) => (Date.parse(b.at || 0) || 0) - (Date.parse(a.at || 0) || 0))
      .slice(0, DIBZI_RECENT_BID_LIMIT);
    const recentBidSignatures = new Set(allBids.filter((bid) => {
      const at = Date.parse(bid.at || "");
      return Number.isFinite(at) && at >= Date.now() - 60 * 60 * 1000 && bid.signature;
    }).map((bid) => bid.signature));
    const recentBidCount60m = recentBidSignatures.size;
    const liveNames = names.filter((name) => name.settled !== true);
    const soldNames = names.filter((name) => name.settled === true);
    const cashtagNames = names.filter((name) => name.name.trim().startsWith("$")).length;
    const highestCurrent = liveNames.reduce((best, name) => {
      if (!best || (name.amountSol ?? -Infinity) > (best.amountSol ?? -Infinity)) return name;
      return best;
    }, null);
    const topSales = soldNames
      .map((name) => ({
        name: name.name,
        amountSol: name.amountSol,
        owner: name.owner || name.leader,
        ownerUsername: profileByWallet.get(name.owner || name.leader)?.username || null,
        settledAt: Array.isArray(namesRes.json.find((row) => row?.name === name.name)?.activity)
          ? namesRes.json.find((row) => row?.name === name.name).activity.find((event) => ["auction_won", "buy_now"].includes(event?.type))?.at ?? null
          : null,
      }))
      .sort((a, b) => (b.amountSol ?? -Infinity) - (a.amountSol ?? -Infinity))
      .slice(0, 12);
    Object.assign(value, {
      ok: true,
      status: 200,
      config: config || { mode: "mainnet", programId: DIBZI_PROGRAM_ID },
      names,
      recentBids,
      topWallets,
      topSales,
      activeNames: liveNames.length,
      soldNames: soldNames.length,
       namesTotal: names.length,
       cashtagNames,
      totalBids: allBids.length,
      uniqueWallets: walletMap.size,
      totalBidSol: allBids.reduce((sum, bid) => sum + bid.amountSol, 0),
      activeBoardSol: liveNames.reduce((sum, name) => sum + (name.amountSol ?? 0), 0),
      recentBidCount60m: recentBidCount60m > 0 ? recentBidCount60m : null,
      bidsPerMinute60m: recentBidCount60m > 0 ? Math.round((recentBidCount60m / 60) * 1000) / 1000 : null,
      namesReported: namesRes.json.length,
      nameSampleTruncated: namesRes.json.length > names.length,
      highestBidSol: highestCurrent?.amountSol ?? null,
      highestBidName: highestCurrent?.name ?? null,
      morphEnabled: config?.morphEnabled === true ? true : config?.morphEnabled === false ? false : null,
      openingSol: lamportsToSol(config?.openingLamports),
      incrementRule: incrementRule.raw,
      incrementRuleParsed: incrementRule.usable,
      flashSale: config?.flashSale && typeof config.flashSale === "object" ? {
        exists: config.flashSale.exists === true,
        active: config.flashSale.active === true,
        endsAt: dibziDate(config.flashSale.endsAt),
        serverNow: boardNow,
      } : null,
      openAuctions: openAuctions.slice(0, DIBZI_OPEN_BOARD_LIMIT),
      openAuctionsTotal: openAuctions.length,
      openFloorSol: openFloor?.currentBidSol ?? null,
      openFloorName: openFloor?.name ?? null,
      openFloorMinBidSol: openFloor?.minNextBidSol ?? null,
      openSingleBidCount: openAuctions.filter((row) => row.bidCount === 1).length,
      morphedNamesTotal,
      morphStyles: [...morphStyles].sort((a, b) => a - b),
      profiles: profiles.length,
      ms: Date.now() - started,
      note: "Current DIBZI names and bid rows from the public API. Snapshot values are not lifetime totals; bid amounts are reported bids, not necessarily settled spend. Bid velocity deduplicates transaction signatures and is limited to the collected name sample. The open-auction board, its count and its bid floor are computed from the FULL /api/names response (endsAt later than the site's serverNow) rather than the truncated sample, so they do not inherit the sample ceiling. minNextBidSol applies the site's published increment rule to the current bid; it is a computed next step, not a quoted price, and is null when the rule cannot be parsed. morphEnabled and morphStyles are the site's own flags, not an endorsement of any name.",
    });
  } catch (error) {
    value.reason = error?.message || String(error);
    value.ms = Date.now() - started;
  }
  value.checkedAt = new Date().toISOString();
  return value;
}

/** Live on-chain box event count: successful treasury signatures since box launch. */
export async function sniffTrixBoxChain({ previous = null } = {}) {
  if (!trixBoxChainInFlight) {
    trixBoxChainInFlight = (async () => {
      const started = Date.now();
      const value = {
        source: "trix.boxchain",
        optional: true,
        ok: false,
        stale: false,
        status: 0,
        sourceUrl: `https://api.mainnet-beta.solana.com (getSignaturesForAddress ${TRIX_BOX_TREASURY})`,
        treasury: TRIX_BOX_TREASURY,
        reason: null,
        eventsSinceLaunch: null,
        totalScanned: null,
        pagesScanned: 0,
        newestAt: null,
        oldestAt: null,
        launchWindowStart: new Date(TRIX_BOX_LAUNCH_START_MS).toISOString(),
      };
      try {
        let before;
        let total = 0;
        let launchEvents = 0;
        let newest = null;
        let oldest = null;
        for (let page = 0; page < TRIX_BOX_CHAIN_PAGES; page += 1) {
          const rows = await solanaRpc("getSignaturesForAddress", [
            TRIX_BOX_TREASURY,
            { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) },
          ]);
          if (!Array.isArray(rows) || rows.length === 0) break;
          const okRows = rows.filter((row) => !row.err && row.blockTime != null);
          total += okRows.length;
          value.pagesScanned = page + 1;
          const pageNewest = okRows[0]?.blockTime ?? rows[0]?.blockTime ?? null;
          const pageOldest = okRows.at(-1)?.blockTime ?? rows.at(-1)?.blockTime ?? null;
          if (newest === null) newest = pageNewest;
          oldest = pageOldest;
          if (pageNewest != null && pageNewest * 1000 >= TRIX_BOX_LAUNCH_START_MS) {
            launchEvents += okRows.filter((row) => row.blockTime * 1000 >= TRIX_BOX_LAUNCH_START_MS).length;
          }
          if (pageOldest != null && pageOldest * 1000 < TRIX_BOX_LAUNCH_START_MS) break;
          before = rows.at(-1)?.signature;
        }
        Object.assign(value, {
          ok: total > 0,
          status: 200,
          eventsSinceLaunch: launchEvents || (oldest !== null && oldest * 1000 >= TRIX_BOX_LAUNCH_START_MS ? total : null),
          totalScanned: total,
          newestAt: newest !== null ? new Date(newest * 1000).toISOString() : null,
          oldestAt: oldest !== null ? new Date(oldest * 1000).toISOString() : null,
          ms: Date.now() - started,
          note: "Successful Solana transactions on the TRIX box treasury since 2026-08-29, counted from the public RPC signature history. This counts buy events, not decoded box levels; TRIX no longer publishes a live minted total.",
        });
      } catch (error) {
        value.reason = error?.message || String(error);
      }
      value.checkedAt = new Date().toISOString();
      return value;
    })().finally(() => { trixBoxChainInFlight = null; });
  }
  return trixBoxChainInFlight;
}
/**
 * Public, wallet-free view of TRIX's box *preorder* gate.
 *
 * TRIX publishes no anonymous "can this wallet order?" answer: /api/mkt/g is
 * global and /api/mkt/g/eligibility is session-scoped. So this source reports
 * only what is public -- whether the round can still be reserved, and which
 * retired routes explain a missing remaining count -- and ships the
 * button-gate table so a stuck label can be decoded instead of guessed at.
 * It never infers a per-wallet verdict, because no public source can, and it
 * makes no purchase-program claim from the gate response alone.
 */
export function parseTrixShop(shop) {
  if (!shop || typeof shop !== "object") return null;
  const lamports = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  return {
    open: typeof shop.open === "boolean" ? shop.open : null,
    levels: (Array.isArray(shop.levels) ? shop.levels : []).filter((row) => row && typeof row.id === "string").map((row) => ({
      id: row.id, name: typeof row.name === "string" ? row.name : row.id,
      priceLamports: lamports(row.priceLamports), mintFeeLamports: lamports(row.mintFeeLamports),
    })),
  };
}

export async function sniffTrixPreorder({ previous = null } = {}) {
  if (!trixPreorderInFlight) {
    trixPreorderInFlight = (async () => {
      const started = Date.now();
      const value = {
        source: "trix.preorder",
        optional: true,
        ok: false,
        stale: false,
        status: 0,
        sourceUrl: TRIX_PREORDER_STATE_URL,
        programId: null,
        programPublished: false,
        reason: null,
        saleOpen: null,
        saleVerdict: null,
        globalState: null,
        maxOrderQty: null,
        retiredRoutes: [],
        eligibilityRoute: null,
        corroboration: null,
        gates: TRIX_PREORDER_GATES,
        walletAnswerAvailable: false,
        checkedAt: null,
        ms: null,
        note: "TRIX boxes are a wallet-scoped preorder. saleVerdict is the GLOBAL round state from /api/mkt/g, not an individual eligibility answer. The session-scoped eligibility route rejects anonymous reads. This source does not verify purchases; trix.boxboard separately carries DOSWAPZ's attributed BuyPack program and receipt census, while trix.boxchain counts treasury signatures, not boxes. gates describes shipped button labels; it is not a diagnosis of a specific wallet.",
      };
      const bool = (input) => input === true ? true : input === false ? false : null;
      try {
        const [stateRes, ...probes] = await Promise.all([
          fetchJson(TRIX_PREORDER_STATE_URL, { timeoutMs: TRIX_TIMEOUT_MS }),
          ...TRIX_PREORDER_RETIRED_ROUTES.map((route) => fetchJson(`${TRIX_BASE_URL}${route}`, { timeoutMs: TRIX_TIMEOUT_MS })),
          ...TRIX_PREORDER_SCOPED_ROUTES.map((route) => fetchJson(`${TRIX_BASE_URL}${route}`, { timeoutMs: TRIX_TIMEOUT_MS })),
          ...TRIX_PREORDER_ALIAS_ROUTES.map((route) => fetchJson(`${TRIX_BASE_URL}${route}`, { timeoutMs: TRIX_TIMEOUT_MS })),
        ]);
        value.status = stateRes.status;
        const json = stateRes.json;
        if (!stateRes.ok || !json || typeof json !== "object") {
          value.reason = `Preorder state unavailable (HTTP ${stateRes.status || 0})`;
        } else {
          const canReserve = bool(json.canReserve);
          const canOpen = bool(json.canOpen);
          value.globalState = {
            isGenesis: bool(json.isGenesis),
            owned: trixNumber(json.owned),
            opened: bool(json.opened),
            canReserve,
            canOpen,
            maxOrderQty: trixNumber(json.maxOrderQty),
            memeCreatorFees: trixNumber(json.memeCreatorFees),
          };
          value.shop = parseTrixShop(json.shop);
          value.maxOrderQty = value.globalState.maxOrderQty;
          value.saleOpen = canReserve;
          value.saleVerdict = canReserve === true
            ? "open to reserve"
            : canOpen === true
              ? "round open but not reservable"
              : canOpen === false
                ? "closed / awaiting release"
                : "global state unknown";
        }
        // Corroborate the verdict against an independent public route rather
        // than trusting one endpoint; disagreement is reported, not averaged.
        const aliasRes = probes[TRIX_PREORDER_RETIRED_ROUTES.length + TRIX_PREORDER_SCOPED_ROUTES.length];
        const aliasJson = aliasRes?.json;
        const agrees = aliasRes?.ok && aliasJson && typeof aliasJson === "object"
          ? aliasJson.canReserve === json?.canReserve && aliasJson.canOpen === json?.canOpen
          : null;
        value.corroboration = {
          route: TRIX_PREORDER_ALIAS_ROUTES[0],
          status: aliasRes?.status ?? 0,
          agrees,
          note: agrees === true
            ? "Second public route returns the same gate."
            : agrees === false
              ? "Second public route disagrees with /api/mkt/g; read the sale verdict with caution."
              : "Alias route unavailable; verdict rests on /api/mkt/g alone.",
        };
        value.retiredRoutes = TRIX_PREORDER_RETIRED_ROUTES.map((route, index) => {
          const status = probes[index]?.status ?? 0;
          return {
            route,
            status,
            retired: status === 404,
            note: status === 404
              ? "Retired. TRIX no longer publishes box remaining/minted totals here, which is why the box board's remaining figures are null rather than zero."
              : `Unexpected status ${status}; treat as still published.`,
          };
        });
        const scopedRes = probes[TRIX_PREORDER_RETIRED_ROUTES.length];
        const scopedStatus = scopedRes?.status ?? 0;
        value.eligibilityRoute = {
          route: TRIX_PREORDER_SCOPED_ROUTES[0],
          status: scopedStatus,
          walletScoped: true,
          note: scopedStatus === 401
            ? "Rejects anonymous reads. The per-wallet answer (minimumLamportsPerItem, maxAffordable) is only available to a signed-in session, so no public read can substitute for it."
            : `Returned status ${scopedStatus} without a session; treat any per-wallet reading as unverified.`,
        };
        value.ok = stateRes.ok && typeof json?.canReserve === "boolean" && typeof json?.canOpen === "boolean";
        if (!value.ok && !value.reason) value.reason = "Preorder state missing usable reserve/open flags";
      } catch (error) {
        value.reason = error?.message || String(error);
      }
      // This source is the gate check; receipt provenance stays with boxboard.
      value.checkedAt = new Date().toISOString();
      value.ms = Date.now() - started;
      return retainFailedSource("trix.preorder", value, previous);
    })().finally(() => { trixPreorderInFlight = null; });
  }
  return trixPreorderInFlight;
}

const TRIX_ARTWORK_WINDOW = 100; // /api/artworks hard cap; pagination params are ignored; values above ~100 return HTTP 500
const TRIX_RECENT_MEME_LIMIT = 18; // newest memes shown in the grid; recent-activity feed itself caps at 12, so catalog fold-in fills the rest
const TRIX_LEADERBOARD_WINDOW = 100; // /api/leaderboard returns one ranked page from the API
const TRIX_CARD_CLASSES = [
  { key: "common", label: "Common" },
  { key: "uncommon", label: "Uncommon" },
  { key: "rare", label: "Rare" },
  { key: "epic", label: "Epic" },
  { key: "mythic", label: "Mythic" },
  { key: "trix", label: "Void" },
];

function tailCapped(values, max) {
  return Array.isArray(values) ? values.slice(-Math.max(0, max)) : [];
}

function trixNumber(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function trixString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function trixDate(value) {
  const time = typeof value === "number" && Number.isFinite(value)
    ? new Date(value).getTime()
    : typeof value === "string" && value.trim() ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

// Share only in-flight reads, never cached market values with a new timestamp.
// Two pages bound the sample to 1,000 launches even if the catalog grows.
let trixLaunchCatalogInFlight = null;
function fetchTrixLaunchCatalog() {
  if (!trixLaunchCatalogInFlight) {
    trixLaunchCatalogInFlight = (async () => {
      const pages = await Promise.allSettled([0, TRIX_LAUNCH_PAGE_SIZE].map((offset) =>
        fetchJson(`${TRIX_BASE_URL}/api/launches?limit=${TRIX_LAUNCH_PAGE_SIZE}&offset=${offset}&sort=marketCap`, {
          timeoutMs: TRIX_TIMEOUT_MS,
        }),
      ));
      const byMint = new Map();
      const totals = [];
      const failures = [];
      for (const [index, page] of pages.entries()) {
        const res = page.status === "fulfilled" ? page.value : null;
        if (!res?.ok || !Array.isArray(res.json?.items)) {
          failures.push(`launches offset ${index * TRIX_LAUNCH_PAGE_SIZE}: ${res ? `HTTP ${res.status}, invalid or unavailable catalog` : page.reason?.message || "fetch failed"}`);
          continue;
        }
        const total = trixNumber(res.json.total);
        if (total !== null && Number.isInteger(total) && total >= 0) totals.push(total);
        for (const item of res.json.items.slice(0, TRIX_LAUNCH_PAGE_SIZE)) {
          if (typeof item?.mintAddress === "string" && item.mintAddress && !byMint.has(item.mintAddress)) {
            byMint.set(item.mintAddress, item);
          }
        }
      }
      return {
        ok: failures.length === 0,
        items: [...byMint.values()],
        total: totals.length ? Math.max(...totals) : null,
        checkedAt: new Date().toISOString(),
        sourceUrl: TRIX_LAUNCH_SOURCE_URL,
        reason: failures.length ? failures.join("; ") : null,
      };
    })().finally(() => { trixLaunchCatalogInFlight = null; });
  }
  return trixLaunchCatalogInFlight;
}

export function normalizeTrixGeoffRecord(record, post = null) {
  const feeLamports = trixNumber(record?.feeLamports);
  return {
    id: record?.id,
    userId: record?.userId || null,
    createdAt: trixDate(record?.createdAt || post?.createdAt),
    postId: record?.postId || post?.id || null,
    authorWallet: record?.authorWallet || post?.payerWallet || null,
    tokenMint: record?.tokenMint || post?.memeTokenMint || null,
    tokenSymbol: record?.coinSymbol || post?.memeCoinSymbol || null,
    imageUrl: record?.imageUrl || post?.imageUrl || null,
    txSignature: record?.txSignature || null,
    paidNetwork: record?.paidNetwork || null,
    feeLamports: Number.isFinite(feeLamports) ? feeLamports : null,
    feeSol: Number.isFinite(feeLamports) ? feeLamports / 1e9 : null,
  };
}

export function parseTrixGeoffRecords(posts = [], records = []) {
  const postById = new Map(posts.map((post) => [post.id, post]));
  const seen = new Set();
  return records
    .filter((record) => record?.generator === "geoff" && record.id && !seen.has(record.id))
    .map((record) => {
      seen.add(record.id);
      return normalizeTrixGeoffRecord(record, postById.get(record.postId) || null);
    })
    .filter(
      (record) =>
        record.txSignature && record.feeLamports > 0 && record.paidNetwork === "mainnet",
    )
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
}

export function parseTrixPackMarket(
  state = null,
  { status = 0, ms = null, genesis = null, genesisStatus = 0 } = {},
) {
  if (
    !state ||
    typeof state !== "object" ||
    status < 200 ||
    status >= 300 ||
    !Array.isArray(state.levels) ||
    state.levels.length === 0
  ) {
    return {
      ok: false,
      status,
      ms,
      minted: null,
      holders: null,
      classes: [],
      checkedAt: new Date().toISOString(),
      reason: state?.message || "TRIX Pack market state unavailable.",
    };
  }
  const levels = Array.isArray(state.levels) ? state.levels : [];
  const base = levels.find((level) => level?.id === "base") || levels[0] || null;
  const snapshot = state.snapshot && typeof state.snapshot === "object" ? state.snapshot : null;
  const numFin = (value) => (value == null || value === "" ? null
    : Number.isFinite(Number(value)) ? Number(value) : null);
  const genesisOk = Boolean(
    genesis && typeof genesis === "object" && genesisStatus >= 200 && genesisStatus < 300,
  );
  const minted = levels.reduce((sum, level) => sum + (Number(level?.minted) || 0), 0);
  const classes = TRIX_CARD_CLASSES.map((entry) => {
    const band = Array.isArray(base?.bands?.[entry.key]) ? base.bands[entry.key] : [];
    const rawOdds = state.economy?.oddsBp?.[entry.key];
    const oddsBps = Number.isFinite(rawOdds) && rawOdds >= 0 && rawOdds <= 10_000
      ? rawOdds
      : null;
    return {
      ...entry,
      oddsBps,
      oddsPercent: oddsBps === null ? null : oddsBps / 100,
      payoutMin: Number.isFinite(band[0]) ? band[0] : null,
      payoutMax: Number.isFinite(band[1]) ? band[1] : null,
    };
  });
  const fingerprint = bodyHash(JSON.stringify({
    round: state.round,
    roundStatus: state.roundStatus,
    tcg: state.tcg,
    roundPacks: state.roundPacks,
    oddsBp: classes.map(({ key, oddsBps }) => [key, oddsBps]),
    genesis: genesisOk ? {
      round: genesis.round,
      status: genesis.status,
      cap: genesis.cap,
      isGenesis: genesis.isGenesis,
      pricePerPackUsd: genesis.pricePerPackUsd,
      mostRipped: genesis.mostRipped,
      memeStatus: genesis.memeStatus,
      topMemed: (Array.isArray(genesis.topMemed) ? genesis.topMemed : []).slice(0, 10),
      botUnlocked: genesis.botUnlocked ?? null,
      maxPerBuy: genesis.maxPerBuy ?? null,
      owned: genesis.owned ?? null,
      opened: genesis.opened ?? null,
      endsAt: genesis.endsAt ?? null,
    } : null,
    levels: levels.map((level) => ({
      id: level.id,
      minted: level.minted,
      available: level.available,
      priceSol: level.priceSol,
      priceUsd: level.priceUsd,
      bands: level.bands,
      soldOut: level.soldOut,
      maxSupply: level.maxSupply,
      maxMultiple: level.maxMultiple,
      isNew: level.isNew,
    })),
    snapshot: snapshot ? {
      stale: snapshot.stale,
      generatedAt: snapshot.generatedAt,
      ageMs: snapshot.ageMs,
      refreshInFlight: snapshot.refreshInFlight,
      lastRefreshFailedAt: snapshot.lastRefreshFailedAt,
    } : null,
    coverage: [
      state.rewardValueUsd,
      state.memesRemaining,
      state.vaultBacked,
      state.vaultShortfallLamports,
      state.memePoolFloor,
      state.coverableUsd,
      state.outstandingLiabilityUsd,
      state.sharedLockCoverageBps,
      state.sharedLockNominalLamports,
    ],
    agedPool: state.agedPool ?? null,
  }));
  return {
    ok: true,
    status: status || 200,
    ms,
    round: Number(state.round) || null,
    roundStatus: state.roundStatus || null,
    tcg: Boolean(state.tcg),
    minted,
    roundPacks: Number(state.roundPacks) || 0,
    stakedPacks: Number(state.agedPool?.stakedPacks) || 0,
    rewardValueUsd: numFin(state.rewardValueUsd),
    memesRemaining: numFin(state.memesRemaining),
    vaultBacked: typeof state.vaultBacked === "boolean" ? state.vaultBacked : null,
    vaultShortfallLamports: numFin(state.vaultShortfallLamports),
    memePoolFloor: numFin(state.memePoolFloor),
    coverableUsd: numFin(state.coverableUsd),
    outstandingLiabilityUsd: numFin(state.outstandingLiabilityUsd),
    sharedLockCoverageBps: numFin(state.sharedLockCoverageBps),
    sharedLockNominalLamports: numFin(state.sharedLockNominalLamports),
    roundFloor: numFin(state.roundFloor),
    roundEndsAt: typeof state.roundEndsAt === "string" ? state.roundEndsAt : null,
    snapshotStale: typeof snapshot?.stale === "boolean" ? snapshot.stale : null,
    snapshotGeneratedAt: typeof snapshot?.generatedAt === "string" ? snapshot.generatedAt : null,
    snapshotAgeMs: numFin(snapshot?.ageMs),
    snapshotRefreshInFlight: Boolean(snapshot?.refreshInFlight),
    snapshotLastRefreshFailedAt: typeof snapshot?.lastRefreshFailedAt === "string"
      ? snapshot.lastRefreshFailedAt
      : null,
    agedPool: state.agedPool && typeof state.agedPool === "object" ? {
      stakedPacks: numFin(state.agedPool.stakedPacks),
      accPerShare: state.agedPool.accPerShare != null ? String(state.agedPool.accPerShare) : null,
      totalShares: numFin(state.agedPool.totalShares),
      undistributedLamports: numFin(state.agedPool.undistributedLamports),
      fundedLamports: numFin(state.agedPool.fundedLamports),
      paidLamports: numFin(state.agedPool.paidLamports),
      owedLamports: numFin(state.agedPool.owedLamports),
      fundedUsd: numFin(state.agedPool.fundedUsd),
      paidUsd: numFin(state.agedPool.paidUsd),
      owedUsd: numFin(state.agedPool.owedUsd),
    } : null,
    genesisOk,
    genesisStatus,
    genesisCap: genesisOk && Number.isFinite(Number(genesis.cap)) ? Number(genesis.cap) : null,
    genesisRound: genesisOk ? Number(genesis.round) || null : null,
    genesisMarketStatus: genesisOk ? genesis.status || null : null,
    isGenesis: genesisOk ? Boolean(genesis.isGenesis) : null,
    genesisPricePerPackUsd: genesisOk && Number.isFinite(Number(genesis.pricePerPackUsd))
      ? Number(genesis.pricePerPackUsd)
      : null,
    mostRippedSymbol: genesisOk && typeof genesis.mostRipped?.symbol === "string"
      ? genesis.mostRipped.symbol
      : null,
    mostRippedBuybackUsd: genesisOk && Number.isFinite(Number(genesis.mostRipped?.buybackUsd))
      ? Number(genesis.mostRipped.buybackUsd)
      : null,
    memeStatus: genesisOk && typeof genesis.memeStatus === "string" ? genesis.memeStatus : null,
    genesisTopMemed: Array.isArray(genesis?.topMemed)
      ? genesis.topMemed.slice(0, 10).map((row) => ({
          symbol: typeof row?.symbol === "string" ? row.symbol : null,
          name: typeof row?.name === "string" ? row.name : null,
          memes: numFin(row?.memes),
        }))
      : [],
    genesisBotUnlocked: genesisOk && typeof genesis.botUnlocked === "boolean"
      ? genesis.botUnlocked
      : null,
    genesisMaxPerBuy: genesisOk ? numFin(genesis.maxPerBuy) : null,
    genesisOwned: genesisOk ? numFin(genesis.owned) : null,
    genesisOpened: genesisOk && typeof genesis.opened === "boolean" ? genesis.opened : null,
    genesisEndsAt: genesisOk && typeof genesis.endsAt === "string" ? genesis.endsAt : null,
    holders: null,
    holderReason: "TRIX does not publish a global Pack/Card holder count or collection mint.",
    available: Number(base?.available) || 0,
    basePriceSol: Number(base?.priceSol) || null,
    basePriceUsd: Number(base?.priceUsd) || null,
    classes,
    levels: levels.map((level) => ({
      id: level.id,
      name: level.name,
      minted: Number(level.minted) || 0,
      available: Number(level.available) || 0,
      priceSol: Number(level.priceSol) || null,
      priceUsd: Number(level.priceUsd) || null,
      soldOut: Boolean(level.soldOut),
      maxSupply: numFin(level.maxSupply),
      maxMultiple: numFin(level.maxMultiple),
      isNew: Boolean(level.isNew),
    })),
    fingerprint,
    checkedAt: new Date().toISOString(),
    sourceUrl: `${TRIX_BASE_URL}/api/mkt/state`,
    genesisSourceUrl: `${TRIX_BASE_URL}/api/mkt/g`,
oddsSourceUrl: `${TRIX_BASE_URL}/api/mkt/state`,
    note: "Minted, market values, and class odds are TRIX API-reported, not observed card outcomes. Class odds use economy.oddsBp without normalization; absent or invalid odds are unknown. Market-state bands are gross reward multiples of Pack USD price before reward shares, not actual revealed-card counts or direct owner payouts. Vault coverage, snapshot freshness, and aged-pool values are TRIX-reported accounting, not independently reconciled to chain balances.",
    reason: null,
  };
}

const TRIX_PACK_PROGRAM = "HTrrq6C6j9NYySUrpSLn9nDjFbKNBD6pS3xBuLppfW4F";
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** TRIX routes every paid generation to these two system-transfer legs. */
const TRIX_PROVIDER_PAY_RECIPIENTS = new Set([
  "QR7US76WP3D4Hk65DuvF8ZPWb9E65MBgBk25j7f9TtY",
  "H1HU4Bfg6hsMz8SP2JB27urLM1TeB7UhKREsukRtvoid",
]);
/** TRIX's own on-chain treasury / rewards wallet. It is also the 2nd geoff rail. */
const TRIX_TREASURY_ADDRESS = "H1HU4Bfg6hsMz8SP2JB27urLM1TeB7UhKREsukRtvoid";
/** The 1st geoff rail is a distinct wallet (finance/generation split, not the treasury). */
const TRIX_GEOFF_LEG1 = "QR7US76WP3D4Hk65DuvF8ZPWb9E65MBgBk25j7f9TtY";
const GEOF_INFER_VERIFY_LIMIT = 3;

/**
 * Fold blank-labeled paid TRIX generations into the geoff set when their
 * on-chain payment split lands on the known TRIX provider rails. The label
 * stopped being emitted, but the money continues to the same two legs, so
 * these are counted as provider=geoff (inferred), never claimed as verified.
 */
async function inferGeoffPayments(unlabeledRecords, previous = null) {
  const inferredSigs = new Set(previous?.inferredSigs || []);
  let checkedAt = previous?.verifiedAt ?? null;
  const checkedSigs = new Set(previous?.checkedSigs || []);
  const records = [...new Map((unlabeledRecords || [])
    .filter((record) => record?.txSignature)
    .map((record) => [record.txSignature, record])).values()]
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  const pending = records.filter(record => !inferredSigs.has(record.txSignature) && !checkedSigs.has(record.txSignature));
  const cursor = pending.length ? (previous?.cursor || 0) % pending.length : 0;
  const candidates = [...pending.slice(cursor), ...pending.slice(0,cursor)].slice(0,GEOF_INFER_VERIFY_LIMIT);
  await Promise.all(candidates.map(async (record) => {
    const tx = await solanaRpc("getTransaction", [
      record.txSignature,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" },
    ], { timeoutMs: TRIX_TIMEOUT_MS }).catch(() => null);
    if (!tx?.meta) return;
    checkedSigs.add(record.txSignature);
    if (tx.meta.err) return;
    const destinations = trixTransferDestinations(tx);
    if (TRIX_PROVIDER_PAY_RECIPIENTS.size === destinations.size &&
        [...TRIX_PROVIDER_PAY_RECIPIENTS].every(address => destinations.has(address))) {
      inferredSigs.add(record.txSignature);
      checkedAt = new Date().toISOString();
    }
  }));
  const inferred = records.filter(record => inferredSigs.has(record.txSignature));
  return {
    records: inferred,
    count: inferred.length,
    ok: candidates.length > 0 ? inferred.length > 0 : null,
    inferredSigs: [...inferredSigs],
    checkedSigs: [...checkedSigs].slice(-3000),
    cursor: cursor + candidates.length,
    checkedAt,
  };
}

function decodeBase58(value) {
  let decoded = 0n;
  for (const char of value || "") {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) return null;
    decoded = decoded * 58n + BigInt(digit);
  }
  let hex = decoded.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const leadingZeroes = [...(value || "")].findIndex((char) => char !== "1");
  const prefix = "00".repeat(leadingZeroes < 0 ? value.length : leadingZeroes);
  return Buffer.from(`${prefix}${hex}`, "hex");
}

async function sniffTrixPackSales(previous, claimChecks = []) {
  const flow = await collectPackFlow(solanaRpc, previous, Date.now(), claimChecks.flatMap(([,check]) => check.receipt ? [check.receipt] : []));
  const profiles = {};
  const wallets = [...new Set([...(flow.payouts120h || flow.payouts || []).map(r => r.seller),
    ...(flow.records || []).slice(0, 20).map(r => r.buyer)])].filter(w => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w));
  const pending = [];
  for (const wallet of wallets) {
    const cached = previous?.profiles?.[wallet];
    if (cached) profiles[wallet] = cached;
    if (!cached || Date.now() - cached.checked > (cached.username ? 3600000 : 300000)) pending.push(wallet);
  }
  if (flow.ok) await Promise.allSettled(pending.slice(0, 5).map(async wallet => {
    const res = await fetchJson(`${TRIX_BASE_URL}/api/profile/${wallet}`, { timeoutMs: TRIX_TIMEOUT_MS });
    const username = res.ok && res.json?.walletAddress === wallet && typeof res.json.username === "string"
      ? res.json.username.replace(/^@+/, "").trim() : null;
    if (!res.ok && res.status !== 404 && profiles[wallet]?.username) return;
    profiles[wallet] = { checked: Date.now(), username: username || null };
  }));
  return { ...flow, profiles };
}

// Public rankings have their own freshness, independent of Solana payout scans.
async function sniffTrixRankedPulls() {
  const source = "trix.rankedpulls";
  const sourceUrl = "https://www.trix.market/api/mkt/rips/best";
  const best = await fetchJson(sourceUrl, {timeoutMs:TRIX_TIMEOUT_MS});
  if (!best.ok || !Array.isArray(best.json?.rips)) {
    return {source,sourceUrl,ok:false,status:best.status,reason:"TRIX rankings unavailable"};
  }
  return {
    source,sourceUrl,ok:true,status:best.status,
    checkedAt: new Date().toISOString(), round: best.json.round, showValue: best.json.showValue === true,
    rows: best.json.rips.slice(0, 10).map(({ rank, player, coinSymbol, packLevel, rarity, imageUrl, valueSol }) =>
      ({ rank, player, coinSymbol, packLevel, rarity, imageUrl, valueSol: best.json.showValue === true ? valueSol : null })),
  };
}

export function parseTrixPackPurchase(transaction, levels = []) {
  if (!transaction?.meta || transaction.meta.err) return null;
  if (!(transaction.meta.logMessages || []).some((line) => line.includes("Instruction: BuyPack"))) {
    return null;
  }
  const keys = transaction.transaction?.message?.accountKeys || [];
  const buyerIndex = keys.findIndex((key) => key?.signer);
  const buyer = keys[buyerIndex]?.pubkey;
  if (!buyer) return null;
  const instructions = [
    ...(transaction.transaction.message.instructions || []),
    ...(transaction.meta.innerInstructions || []).flatMap((entry) => entry.instructions || []),
  ];
  const buyInstruction = instructions.find((instruction) =>
    instruction.programId === TRIX_PACK_PROGRAM
  );
  const instructionData = decodeBase58(buyInstruction?.data);
  // Anchor prefixes instructions with an 8-byte discriminator; BuyPack stores its level next.
  const level = levels[instructionData?.[8]] || null;
  const paidLamports = instructions
    .filter((instruction) =>
      instruction.program === "system" &&
      instruction.parsed?.type === "transfer" &&
      instruction.parsed.info?.source === buyer
    )
    .reduce((sum, instruction) => sum + (Number(instruction.parsed.info.lamports) || 0), 0);
  const allInLamports = buyerIndex >= 0
    ? transaction.meta.preBalances[buyerIndex] - transaction.meta.postBalances[buyerIndex]
    : null;
  return {
    signature: transaction.transaction.signatures?.[0] || null,
    observedAt: transaction.blockTime ? new Date(transaction.blockTime * 1000).toISOString() : null,
    buyer,
    level: level?.id || null,
    paidLamports,
    paidSol: paidLamports / 1e9,
    allInLamports,
    allInSol: Number.isFinite(allInLamports) ? allInLamports / 1e9 : null,
    networkFeeLamports: Number(transaction.meta.fee) || 0,
  };
}

async function sniffTrixPackPurchases(levels = [], previous = null) {
  try {
    const signatures = await solanaRpc("getSignaturesForAddress", [
      TRIX_PACK_PROGRAM,
      { limit: 25, commitment: "confirmed" },
    ]);
    const scanned = new Set(previous?.scannedSignatures || []);
    const selected = (signatures || []).filter((entry) => !scanned.has(entry.signature)).slice(0, 5);
    const settled = await Promise.allSettled(selected.map((entry) =>
      solanaRpc("getTransaction", [
        entry.signature,
        { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 },
      ])
    ));
    const resolvedSignatures = selected.filter((_, index) =>
      settled[index]?.status === "fulfilled" && settled[index].value
    );
    if (selected.length && !resolvedSignatures.length) {
      throw new Error("Recent TRIX Pack transactions could not be resolved.");
    }
    const observed = settled
      .filter((result) => result.status === "fulfilled")
      .map((result) => parseTrixPackPurchase(result.value, levels))
      .filter(Boolean);
    const bySignature = new Map();
    for (const record of [...(previous?.records || []), ...observed]) {
      if (record.signature) bySignature.set(record.signature, record);
    }
    const records = [...bySignature.values()]
      .sort((a, b) => Date.parse(b.observedAt || 0) - Date.parse(a.observedAt || 0))
      .slice(0, 100);
    const baseRecords = records.filter((record) => record.level === "base");
    const baseAllIn = baseRecords.map((record) => record.allInSol).filter(Number.isFinite);
    return {
      ok: true,
      records,
      observedTransactions: records.length,
      observedBaseTransactions: baseRecords.length,
      baseMaxPaidSol: baseRecords.length ? Math.max(...baseRecords.map((record) => record.paidSol)) : null,
      baseMaxAllInSol: baseAllIn.length ? Math.max(...baseAllIn) : null,
      scannedSignatures: [...new Set([
        ...resolvedSignatures.map((entry) => entry.signature),
        ...(previous?.scannedSignatures || []),
      ])].slice(0, 250),
      checkedAt: new Date().toISOString(),
      fingerprint: bodyHash(records.map((record) =>
        `${record.signature}:${record.level}:${record.paidLamports}:${record.allInLamports}`
      ).join("|")),
      reason: null,
    };
  } catch (error) {
    return previous
      ? { ...previous, ok: false, stale: true, reason: error?.message || String(error) }
      : { ok: false, records: [], reason: error?.message || String(error) };
  }
}

const MAX_CREATOR_SAMPLE_IMAGES = 25_000;

export async function trackTopMemers(records, previous, profile, now = Date.now(), posts = []) {
  const seen = new Map();
  const windowDays = 14;
  const cutoff = now - windowDays * 86400000;
  function observe(id, user, at, image, postId, tokenMint, generator) {
    if (typeof id !== "string" || !id || typeof user !== "string" || !user || !(at > cutoff && at <= now)) return;
    const prior = seen.get(id);
    seen.set(id, [id,user,at,image || null,postId || prior?.[4] || null,tokenMint || prior?.[5] || null,generator || prior?.[6] || null]);
  }
  for (const entry of previous?.entries || []) observe(...entry);
  for (const r of records) {
    if (r?.hidden) { seen.delete(r.id); continue; }
    if (r?.modality !== "image" || typeof r.imageUrl !== "string") continue;
    const url = r.imageUrl.startsWith("/uploads/") ? `https://www.trix.market${r.imageUrl}` : r.imageUrl;
    if (!/^https:\/\//i.test(url)) continue;
    const prefix = `https://trix-are-for-kids.atl1.cdn.digitaloceanspaces.com/trix/generated/${r.id}/`;
    // Store a short filename only for an exact observed canonical URL.
    const image = url.startsWith(prefix) && /^original\.(png|jpg|jpeg|webp)$/i.test(url.slice(prefix.length))
      ? url.slice(prefix.length) : url;
    observe(r.id, r.userId, Date.parse(r.createdAt), image, r.postId, r.tokenMint, r.generator);
  }
  for (const post of posts) {
    if (post?.blocked || !post?.id || !post.txSignature?.startsWith("meme:")) continue;
    const entry = seen.get(post.txSignature.slice(5));
    if (entry && entry[1] === post.userId) entry[4] = post.id;
  }
  const sorted = [...seen.values()].sort((a,b) => b[2] - a[2] || a[0].localeCompare(b[0]));
  const entries = sorted.slice(0, MAX_CREATOR_SAMPLE_IMAGES);
  const people = new Map();
  for (const [id,user,at] of entries) {
    if (!people.has(user)) people.set(user, { user, count: 0, latestId: id, latestAt: at });
    people.get(user).count++;
  }
  const creators = [...people.values()].sort((a,b) => b.count - a.count || b.latestAt - a.latestAt || a.user.localeCompare(b.user));
  const rows = creators.slice(0,10);
  const profiles = Object.fromEntries(Object.entries(previous?.profiles || {}).filter(([id]) => people.has(id)));
  const pending = creators.filter(r => !profiles[r.user] || now - profiles[r.user].checked > (profiles[r.user].username ? 3600000 : 300000));
  await Promise.allSettled(pending.slice(0,3).map(async r => {
    const p = await profile(r.user);
    profiles[r.user] = { checked: now, username: p?.id === r.user && typeof p.username === "string" ? p.username : null };
  }));
  return { checkedAt: new Date(now).toISOString(), windowDays, oldestAt: entries.length ? new Date(entries.at(-1)[2]).toISOString() : null,
    entries, profiles, rows: rows.map(r => ({ ...r, username: profiles[r.user]?.username })),
    people: people.size, images: entries.length, capped: entries.length === MAX_CREATOR_SAMPLE_IMAGES };
}

// Measure public object timestamps once per image, independently of provider inference.
export async function sampleImageTiming(labeled, previous, now = Date.now(), request = limitedFetch) {
  const rows = new Map();
  for (const r of [...labeled, ...(previous?.records || [])]) {
    const age = now - Date.parse(r.createdAt);
    if (r.inferred || !(age >= 0 && age < 86400000) || rows.has(r.id)) continue;
    if (!/^[a-f0-9-]{36}$/i.test(r.id) ||
      r.imageUrl !== `https://trix-are-for-kids.atl1.cdn.digitaloceanspaces.com/trix/generated/${r.id}/original.png`) continue;
    rows.set(r.id, r);
  }
  const recent = [...rows.values()].sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt)).slice(0,500);
  const cache = previous?.imageTiming || {};
  const samples = {};
  const pending = [];
  for (const r of recent) {
    const prior = cache[r.id];
    if (prior && (prior.modifiedAt || now-prior.checkedAt < 900000)) samples[r.id] = prior;
    else if (pending.length < 5) pending.push(r);
  }
  await Promise.all(pending.map(async r => {
    samples[r.id] = {checkedAt:now};
    try {
      const res = await request(r.imageUrl, {method:"HEAD",redirect:"error",signal:AbortSignal.timeout(3500)});
      const modifiedAt = Date.parse(res.headers.get("last-modified"));
      if (res.ok && modifiedAt >= Date.parse(r.createdAt) && modifiedAt <= Date.now()) {
        samples[r.id].modifiedAt = modifiedAt;
      }
    } catch { /* Optional timing evidence must not invalidate the generation feed. */ }
  }));
  return samples;
}

export async function sniffTrixGeoff({ previous = null, maxMints = 5 } = {}) {
  const started = Date.now();
  const catalogAge = Date.now() - Date.parse(previous?.launchCatalogCheckedAt || "");
  const refreshCatalog =
    !Array.isArray(previous?.tokenMints) ||
    previous.tokenMints.length < 100 ||
    !Number.isFinite(catalogAge) ||
    catalogAge < 0 ||
    catalogAge >= TRIX_LAUNCH_CATALOG_TTL_MS;
  let tokenMints = Array.isArray(previous?.tokenMints) ? previous.tokenMints : [];
  let launchCatalogCheckedAt = previous?.launchCatalogCheckedAt || null;
  let launchTotal = previous?.launchTotal ?? tokenMints.length;
  const catalogRequest = refreshCatalog ? fetchTrixLaunchCatalog() : null;
  const [recentRes, postRes] = await Promise.all([
    fetchJson(`${TRIX_BASE_URL}/api/meme-image/recent?limit=48`, { timeoutMs: TRIX_TIMEOUT_MS }),
    fetchJson(`${TRIX_BASE_URL}/api/posts?limit=48`, { timeoutMs: TRIX_TIMEOUT_MS }).catch(() => null),
  ]);
  if (!recentRes.ok || !Array.isArray(recentRes.json)) {
    throw new Error(`TRIX recent generations unavailable (HTTP ${recentRes.status}).`);
  }
  const recentRecords = recentRes.json;
  const failures = [];
  if (refreshCatalog) {
    const catalog = await catalogRequest;
    const discoveredMints = catalog.items.map((item) => item.mintAddress);
    if (!catalog.ok) failures.push(catalog.reason);
    if (discoveredMints.length) {
      tokenMints = [...new Set([...tokenMints, ...discoveredMints])];
      launchTotal = catalog.total ?? tokenMints.length;
    }
    if (catalog.ok) launchCatalogCheckedAt = catalog.checkedAt;
  }
  const previouslyScanned = new Set(previous?.scannedTokenMints || []);
  const unscanned = tokenMints.filter((mint) => !previouslyScanned.has(mint));
  const requestBudget = Math.max(0, Math.min(5, Math.floor(trixNumber(maxMints) ?? 5)));
  const activeTokenMints = [...new Set(recentRecords.map((record) => record?.tokenMint).filter(Boolean))];
  const liveReserve = activeTokenMints.length ? Math.min(2, requestBudget) : 0;
  const backfillBudget = unscanned.length ? Math.max(0, requestBudget - liveReserve) : 0;
  const backfillMints = unscanned.slice(0, backfillBudget);
  const activeCandidates = activeTokenMints.filter((mint) => !backfillMints.includes(mint));
  // Revisit already scanned token histories too, so inactive coins can
  // contribute older images without adding requests to the per-poll budget.
  const historyStart = tokenMints.length ? (previous?.topMemers?.catalogCursor || 0) % tokenMints.length : 0;
  const historyBudget = unscanned.length ? 0 : Math.min(Math.max(0, requestBudget - liveReserve), tokenMints.length);
  const historyMints = Array.from({ length: historyBudget }, (_, i) => tokenMints[(historyStart + i) % tokenMints.length]);
  const activeBudget = requestBudget - backfillMints.length - historyMints.length;
  const activeStart = activeCandidates.length
    ? (Math.floor(Date.now() / 60_000) * activeBudget) % activeCandidates.length
    : 0;
  const activeRefreshMints = Array.from(
    { length: Math.min(activeBudget, activeCandidates.length) },
    (_, index) => activeCandidates[(activeStart + index) % activeCandidates.length],
  );
  const selectedMints = [...new Set([...backfillMints, ...activeRefreshMints, ...historyMints])];
  const settled = await Promise.allSettled(
    selectedMints.map((mint) => fetchJson(`${TRIX_BASE_URL}/api/meme-image/token/${mint}`, {
      timeoutMs: TRIX_TIMEOUT_MS,
    })),
  );
  const records = [
    ...recentRecords,
    ...settled.flatMap((result) =>
      result.status === "fulfilled" && result.value.ok && Array.isArray(result.value.json) ? result.value.json : [],
    ),
  ];
  const resolvedRequests = selectedMints.filter((_, index) => {
    const result = settled[index];
    return result?.status === "fulfilled" && result.value.ok && Array.isArray(result.value.json);
  });
  const resolvedTokenMints = backfillMints.filter((mint) => resolvedRequests.includes(mint));
  const labeledGeoff = parseTrixGeoffRecords([], records);
  const unlabeledPaid = records.filter(
    (record) =>
      !record?.generator &&
      record?.txSignature &&
      Number(record.feeLamports || 0) > 0 &&
      record.paidNetwork === "mainnet",
  );
  const [infer, topMemers, imageTiming] = await Promise.all([
    inferGeoffPayments(unlabeledPaid, previous?.infer || null),
    trackTopMemers(records, previous?.topMemers, async user => {
      const res = await fetchJson(`${TRIX_BASE_URL}/api/profile/${encodeURIComponent(user)}`, { timeoutMs: TRIX_TIMEOUT_MS });
      return res.ok ? res.json : null;
    }, Date.now(), postRes?.ok && Array.isArray(postRes.json?.posts) ? postRes.json.posts : []),
    sampleImageTiming(labeledGeoff, previous),
  ]);
  const inferredRecords = infer.records.map((record) => ({
    ...normalizeTrixGeoffRecord(record),
    inferred: true,
  }));
  const seenIds = new Set();
  const geoffRecords = [...labeledGeoff, ...inferredRecords]
    .filter((record) => record.id && !seenIds.has(record.id) ? (seenIds.add(record.id), true) : false)
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  const latest = geoffRecords.find((record) => record.imageUrl) || geoffRecords[0] || null;
  const paidLamports = geoffRecords.reduce((sum, record) => sum + (record.feeLamports || 0), 0);
  if (resolvedRequests.length < selectedMints.length) failures.push("Some token generation histories unavailable");
  const ok = failures.length === 0;
  const scannedTokenMints = tailCapped(
    [...new Set([...(previous?.scannedTokenMints || []), ...resolvedTokenMints])],
    MAX_TRIX_SCANNED_MINTS,
  );
  return {
    source: "trix.geoff",
    ok,
    stale: !ok,
    checkedAt: new Date().toISOString(),
    status: ok ? 200 : recentRes.status || 0,
    ms: Date.now() - started,
    count: geoffRecords.length,
    imageTiming,
    paidLamports,
    paidSol: paidLamports / 1e9,
    unlabeledCount: unlabeledPaid.length,
    inferredCount: infer.count,
    inferenceOk: infer.ok,
    inferredSigs: tailCapped(infer.inferredSigs, MAX_TRIX_INFERRED_SIGS),
    infer: {
      inferredSigs: tailCapped(infer.inferredSigs, MAX_TRIX_INFERRED_SIGS),
      checkedSigs: infer.checkedSigs,
      cursor: infer.cursor,
      verifiedAt: infer.checkedAt,
    },
    providerLabelInferred: infer.count > 0,
    tokenMints: tailCapped(tokenMints, MAX_TRIX_MINTS),
    resolvedTokenMints,
    scannedTokenMints,
    recentCount: recentRecords.length,
    topMemers: { ...topMemers, catalogCursor: tokenMints.length ? (historyStart + historyBudget) % tokenMints.length : 0 },
    activeTokenCount: activeTokenMints.length,
    activeRefreshCount: activeRefreshMints.length,
    activeRefreshMints,
    launchTotal,
    launchCatalogCheckedAt,
    backfillComplete: tokenMints.length > 0 && scannedTokenMints.length >= tokenMints.length,
    records: geoffRecords,
    latest,
    fingerprint: bodyHash(
      geoffRecords.map((record) => `${record.id}:${record.txSignature}:${record.feeLamports}`).join("|"),
    ),
    url: `${TRIX_BASE_URL}/`,
    note: "TRIX public records label the provider as Geoff and report mainnet payment signatures. Active token histories are rotated because the global recent feed can crowd Geoff records out before filtering. This does not independently establish geoff.ai operator identity or an NFT mint.",
    reason: ok ? null : failures.join("; "),
  };
}

export function mergeTrixGeoffHistory(previous = null, observed = null) {
  if (!observed) return previous;
  // Packs are a retired subsource, not generation history. Never carry them forward.
  const { packs, ...observation } = observed;
  const previousRecordIds = new Set(
    previous?.recordIds?.length
      ? previous.recordIds
      : (previous?.records || []).map((record) => record?.id).filter(Boolean),
  );
  const newRecords = [...new Map((observed.records || [])
    .filter((record) => record?.id && !previousRecordIds.has(record.id))
    .map((record) => [record.id, record])).values()];
  const recordIds = [
    ...new Set([...previousRecordIds, ...newRecords.map((record) => record.id)]),
  ].slice(-MAX_TRIX_HISTORY_IDS);
  const byId = new Map();
  for (const record of [...(previous?.records || []), ...(observed.records || [])]) {
    const key = record?.id || record?.txSignature;
    if (key) byId.set(key, record);
  }
  // Keep the two galleries independently bounded without losing chronological order.
  let labeled = 0, inferred = 0;
  const records = [...byId.values()]
    .sort((a, b) => (Date.parse(trixDate(b.createdAt)) || 0) - (Date.parse(trixDate(a.createdAt)) || 0))
    .filter(record => record.inferred ? ++inferred <= MAX_TRIX_HISTORY_RECORDS : ++labeled <= MAX_TRIX_HISTORY_RECORDS);
  const previousCount = Math.max(trixNumber(previous?.count) ?? 0, previousRecordIds.size);
  const count = previousCount + newRecords.length;
  const previousPaidLamports = trixNumber(previous?.paidLamports)
    ?? (previous?.records || []).reduce(
        (sum, record) => sum + (Number(record.feeLamports) || 0),
        0,
      );
  const paidLamports = previousPaidLamports + newRecords.reduce(
    (sum, record) => sum + (Number(record.feeLamports) || 0),
    0,
  );
  const latest = records.find((record) => record.imageUrl) || records[0] || null;
  const tokenMints = tailCapped(
    [...new Set([...(previous?.tokenMints || []), ...(observed.tokenMints || [])])],
    MAX_TRIX_MINTS,
  );
  const scannedTokenMints = tailCapped(
    [...new Set([...(previous?.scannedTokenMints || []), ...(observed.scannedTokenMints || [])])],
    MAX_TRIX_SCANNED_MINTS,
  );
  return {
    ...observation,
    topMemers: observation.topMemers ?? previous?.topMemers,
    ok: observed.ok === true,
    stale: observed.ok !== true || observed.stale === true,
    count,
    paidLamports,
    paidSol: paidLamports / 1e9,
    tokenMints,
    scannedTokenMints,
    launchTotal: observed.launchTotal ?? previous?.launchTotal ?? null,
    launchCatalogCheckedAt: observed.launchCatalogCheckedAt ?? previous?.launchCatalogCheckedAt ?? null,
    inferredSigs: tailCapped([...new Set([
      ...(previous?.inferredSigs || []), ...(observed.inferredSigs || []),
    ])], MAX_TRIX_INFERRED_SIGS),
    infer: observed.infer ?? previous?.infer ?? null,
    recordIds,
    records,
    latest,
    observedCount: observed.records?.length || 0,
    checkedAt: observed.ok === true
      ? observed.checkedAt ?? null
      : previous ? previous.checkedAt ?? null : observed.checkedAt ?? null,
    lastAttemptAt: observed.lastAttemptAt ?? observed.checkedAt ?? null,
    historyStartedAt: [previous?.historyStartedAt, records.at(-1)?.createdAt]
      .map(trixDate)
      .filter(Boolean)
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0] || null,
    fingerprint: bodyHash(
      `${count}:${paidLamports}:${records[0]?.id || "none"}`,
    ),
    reason: observed.ok === true ? observed.reason ?? null : observed.reason || observed.error || "TRIX generation read failed; retaining history.",
  };
}

export function compareTrixPoints(previous, board, check) {
  // Keep the first usable reading for each UTC day. A failed read cannot
  // replace a baseline, and a wallet entering the top 100 is not a points gain.
  let baseline = previous?.leaderboard?.baseline || null;
  if (!check.ok) return { baseline, movement: null };
  const day = check.checkedAt.slice(0, 10);
  const snapshot = (rows, at) => ({ at, balances: Object.fromEntries(rows
    .filter(r => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(r.wallet) && Number.isSafeInteger(r.points) && r.points >= 0)
    .map(r => [r.wallet, r.points])) });
  if (baseline?.at?.slice(0, 10) !== day) {
    const prior = previous?.endpoints?.leaderboard;
    baseline = prior?.ok && prior.checkedAt?.startsWith(day) && previous.leaderboard?.rows?.length
      ? snapshot(previous.leaderboard.rows, prior.checkedAt) : snapshot(board.rows, check.checkedAt);
  }
  if (!Object.keys(baseline.balances).length) return { baseline: null, movement: null };
  let compared = 0, rising = 0, gains = 0;
  for (const row of board.rows) {
    if (!Number.isSafeInteger(row.points) || !Object.hasOwn(baseline.balances, row.wallet)) continue;
    row.change = row.points - baseline.balances[row.wallet];
    compared++;
    if (row.change > 0) { rising++; gains += row.change; }
  }
  return { baseline, movement: { since: baseline.at, compared, rising, gains } };
}

export async function sniffTrixMarket({ previous = null } = {}) {
  const started = Date.now();
  const catalogRequest = fetchTrixLaunchCatalog();
  const endpoints = {
    artworks: `${TRIX_BASE_URL}/api/artworks?limit=${TRIX_ARTWORK_WINDOW}`,
    auctions: `${TRIX_BASE_URL}/api/auctions`,
    treasury: `${TRIX_BASE_URL}/api/treasury`,
    activity: `${TRIX_BASE_URL}/api/activity`,
    leaderboard: `${TRIX_BASE_URL}/api/leaderboard`,
    recentMints: `${TRIX_BASE_URL}/api/artworks/recent-activity?limit=12`,
  };
  const endpointKeys = Object.keys(endpoints);
  const settled = await Promise.allSettled(endpointKeys.map((key) => fetchJson(endpoints[key], {
    timeoutMs: TRIX_TIMEOUT_MS,
  })));
  const results = {};
  const failures = [];
  const endpointStatus = {};
  settled.forEach((result, index) => {
    const key = endpointKeys[index];
    const json = result.status === "fulfilled" ? result.value.json : null;
    const valid = ["artworks", "auctions", "recentMints"].includes(key)
      ? Array.isArray(json)
      : key === "activity" ? Array.isArray(json?.items)
      : key === "leaderboard" ? Array.isArray(json?.leaderboard)
      : trixNumber(json?.balance) !== null || trixNumber(json?.totalPoints) !== null;
    const ok = result.status === "fulfilled" && result.value.ok && valid;
    endpointStatus[key] = { ok, sourceUrl: endpoints[key], checkedAt: new Date().toISOString() };
    if (ok) {
      results[key] = result.value.json;
    } else {
      const meta = result.status === "fulfilled" ? result.value : result.reason;
      failures.push(
        `${key}:${meta?.status ?? 0}:${meta?.reason || meta?.error || meta?.message || "error"}`,
      );
    }
  });
  const artworks = Array.isArray(results.artworks) ? results.artworks : [];
  let artworkTotal = null;
  let artworkPrinted = null;
  let artworkPrintedSupplySum = null;
  if (results.artworks) {
    artworkTotal = artworks.length;
    artworkPrinted = artworks.filter((item) => Number(item?.printedSupply) > 0).length;
    artworkPrintedSupplySum = artworks.reduce(
      (sum, item) => sum + (Number.isFinite(Number(item?.printedSupply)) ? Number(item.printedSupply) : 0),
      0,
    );
  }
  const auctions = Array.isArray(results.auctions) ? results.auctions : [];
  const isLive = (auction) =>
    (auction?.status !== "closed" &&
      auction?.status !== "sold" &&
      auction?.status !== "cancelled") &&
    trixNumber(auction?.startingPriceLamports) !== null &&
    trixNumber(auction.startingPriceLamports) >= 0;
  const activeAuctions = auctions.filter(isLive);
  const activeStartLamports = activeAuctions
    .map((auction) => Number(auction?.startingPriceLamports))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const auctionBids = activeAuctions.filter(
    (auction) => Number.isFinite(Number(auction?.currentBidLamports)) && Number(auction.currentBidLamports) > 0,
  );
  const topBidLamports = auctionBids.length
    ? Math.max(...auctionBids.map((auction) => Number(auction.currentBidLamports)))
    : null;
  const treasury = {
    balanceSol: trixNumber(results.treasury?.balance),
    totalPoints: trixNumber(results.treasury?.totalPoints),
  };
  const activityItems = Array.isArray(results.activity?.items) ? results.activity.items : [];
  const catalog = await catalogRequest;
  if (!catalog.ok) failures.push(catalog.reason);
  endpointStatus.launches = { ok: catalog.ok, sourceUrl: catalog.sourceUrl, checkedAt: catalog.checkedAt };
  const launchByMint = new Map();
  for (const launch of catalog.items) {
    if (launch?.mintAddress) launchByMint.set(launch.mintAddress, launch);
  }
  const leaderboard = Array.isArray(results.leaderboard?.leaderboard)
    ? results.leaderboard.leaderboard
    : [];
  const leaderboardPoints = leaderboard.reduce(
    (sum, entry) => sum + (Number.isFinite(Number(entry?.points)) ? Number(entry.points) : 0),
    0,
  );
  const recentMints = Array.isArray(results.recentMints) ? results.recentMints : [];
  const artworksById = new Map();
  if (Array.isArray(results.artworks)) {
    for (const art of results.artworks) {
      if (art?.id) artworksById.set(art.id, art);
    }
  }
  // Build an even grid of up to TRIX_RECENT_MEME_LIMIT memes. Buyable memes (a linked
  // tradable coin is present) come first so every Buy link stays
  // reachable; minted artworks WITHOUT a linked coin are included afterwards so
  // their easy View links are never cut off either. The recent-activity feed caps
  // at 12 regardless of its limit param, so fold in the newest catalog artworks to
  // keep the grid full and clean.
  const enrichedRecent = recentMints
    .map((item) => ({ ...item, ...(artworksById.get(item?.id) || {}) }))
    .filter((item) => item?.id && typeof item?.imageUrl === "string");
  const buyableRecent = [];
  const mintedRecent = [];
  for (const item of enrichedRecent) {
    if (item?.linkedCoinMint) buyableRecent.push(item);
    else mintedRecent.push(item);
  }
  const byCreated = (a, b) => Date.parse(b?.createdAt || 0) - Date.parse(a?.createdAt || 0);
  const catalogBuyables = [...artworksById.values()]
    .filter((art) => typeof art?.imageUrl === "string" && art?.id && art?.linkedCoinMint)
    .sort(byCreated);
  const catalogMinted = [...artworksById.values()]
    .filter((art) => typeof art?.imageUrl === "string" && art?.id && !art?.linkedCoinMint)
    .sort(byCreated);
  const candidates = [];
  const seenArt = new Set();
  const addCandidate = (item) => {
    if (candidates.length >= TRIX_RECENT_MEME_LIMIT || !item?.id || seenArt.has(item.id)) return;
    seenArt.add(item.id);
    candidates.push(item);
  };
  const pushIfNew = (list) => {
    for (const item of list) {
      addCandidate(item);
      if (candidates.length >= TRIX_RECENT_MEME_LIMIT) break;
    }
  };
  // Buyables first so Buy links stay visible.
  pushIfNew(buyableRecent);
  pushIfNew(catalogBuyables);
  // then minted-only artworks so their View links survive
  pushIfNew(mintedRecent);
  pushIfNew(catalogMinted);
  const recentMintsSummary = candidates
    .slice(0, TRIX_RECENT_MEME_LIMIT)
    .map((item) => {
      const full = artworksById.get(item.id) || item;
      const linkedMint = full?.linkedCoinMint ?? null;
      const launch = linkedMint ? launchByMint.get(linkedMint) : null;
      const marketCap = trixNumber(launch?.marketCap);
      const marketCapUpdatedAt = trixDate(launch?.marketCapUpdatedAt);
      return {
        id: item.id,
        name: item?.name ?? full?.name ?? null,
        artworkType: item?.artworkType ?? full?.artworkType ?? null,
        imageUrl: typeof item.imageUrl === "string" && item.imageUrl.startsWith("/")
          ? `${TRIX_BASE_URL}${item.imageUrl}`
          : item.imageUrl,
        userId: full?.userId ?? null,
        creatorUsername: full?.creator?.username ?? null,
        mintAddress: full?.mintAddress ?? null,
        status: full?.status ?? null,
        website: full?.website ?? null,
        linkedCoinMint: linkedMint,
        linkedCoinSymbol: full?.linkedCoinSymbol ?? launch?.symbol ?? null,
        linkedCoinName: full?.linkedCoinName ?? launch?.name ?? null,
        currentMarketCap: marketCap,
        marketCapUpdatedAt,
      };
    });
  const aggregations = {
    artworks: {
      total: artworkTotal,
      printed: artworkPrinted,
      printedSupply: artworkPrintedSupplySum,
      window: TRIX_ARTWORK_WINDOW,
      capped: artworkTotal >= TRIX_ARTWORK_WINDOW,
    },
    auctions: {
      active: results.auctions ? activeStartLamports.length : null,
      minStartSol: activeStartLamports.length
        ? Math.min(...activeStartLamports) / 1e9
        : null,
      maxStartSol: activeStartLamports.length
        ? Math.max(...activeStartLamports) / 1e9
        : null,
      withBid: results.auctions ? auctionBids.length : null,
      topBidSol: topBidLamports != null ? topBidLamports / 1e9 : null,
    },
    treasury,
    activity: {
      items: results.activity ? activityItems.length : null,
      hasMore: Boolean(results.activity?.hasMore),
    },
    leaderboard: {
      entries: results.leaderboard ? leaderboard.length : null,
      totalPoints: results.leaderboard ? leaderboardPoints : null,
      window: leaderboard.length >= TRIX_LEADERBOARD_WINDOW ? TRIX_LEADERBOARD_WINDOW : null,
      capped: leaderboard.length >= TRIX_LEADERBOARD_WINDOW,
      rows: leaderboard.slice(0, TRIX_LEADERBOARD_WINDOW).map((entry) => ({
        rank: Number(entry?.rank) || null,
        username: typeof entry?.username === "string" ? entry.username : null,
        wallet: typeof entry?.walletAddress === "string" ? entry.walletAddress : null,
        points: trixNumber(entry?.points),
        verified: Boolean(entry?.isVerified),
      })),
    },
    recentMints: recentMintsSummary,
  };
  Object.assign(aggregations.leaderboard, compareTrixPoints(previous, aggregations.leaderboard, endpointStatus.leaderboard));
  const ok = Object.keys(results).length > 0;
  return {
    source: "trix.market",
    ok,
    stale: !ok,
    partial: ok && failures.length > 0,
    status: ok ? 200 : 0,
    ms: Date.now() - started,
    checkedAt: new Date().toISOString(),
    endpoints: endpointStatus,
    ...aggregations,
    fingerprint: bodyHash(
      JSON.stringify(aggregations),
    ),
    url: `${TRIX_BASE_URL}/`,
    note: "TRIX public artwork, auction, activity, treasury and points APIs; one bounded attempt per endpoint. Partial reads leave unavailable sections unknown; endpoint outcomes are listed separately. Linked coins use the current launch catalog marketCap and its own marketCapUpdatedAt. No token price is estimated because supply/market-cap units have not been verified. Artwork and leaderboard counts are sampled, not global holder counts. The retired card endpoint is not polled.",
    reason: failures.length ? `Partial: ${failures.join("; ")}.` : null,
  };
}

/**
 * "Follow the money" for TRIX: the treasury + fee accounts, the per-trade buy/sell
 * split, the creator/platform fee ledger, and the live on-chain balances of the
 * treasury and the distinct geoff leg. All values are resilient (null on failure)
 * so a partial read never breaks the dashboard.
 */
export async function sniffTrixVoids({ previous = null, siblings = null } = {}) {
  // Market caps and user points already live in sibling sources. They are passed
  // in rather than refetched, so the VOIDer rows can carry real price and points
  // instead of leaving those columns empty or estimated. `previous` stays the
  // voids source itself: that object holds the ledger this collector extends.
  return collectVoids({ previous, fetchJson, rpc: solanaRpc,
    market: siblings?.["trix.meme.market"] || null, leaderboard: siblings?.["trix.market"] || null });
}

export function confirmTrixCoinBuy(trade, tx) {
  const wallet = trade.walletAddress, mint = trade.mint;
  if (trade.kind !== "coin" || trade.side !== "buy" || !wallet || !mint || !tx?.meta || tx.meta.err ||
      tx.transaction?.signatures?.[0] !== trade.txSignature || !Number.isFinite(tx.blockTime) ||
      !tx.transaction.message.accountKeys.some(k => k.signer && k.pubkey === wallet)) return null;
  const balances = list => list?.filter(b => b.owner === wallet && b.mint === mint);
  const before = balances(tx.meta.preTokenBalances), after = balances(tx.meta.postTokenBalances);
  if (!before || !after?.length) return null;
  const decimals = after[0].uiTokenAmount?.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255 || ![...before,...after].every(b =>
    b.uiTokenAmount?.decimals === decimals && /^\d+$/.test(b.uiTokenAmount.amount))) return null;
  const sum = rows => rows.reduce((n,b) => n + BigInt(b.uiTokenAmount.amount), 0n);
  const units = sum(after) - sum(before);
  if (units <= 0n) return null;
  return { signature: trade.txSignature, wallet, mint, symbol: trade.symbol, username: trade.username,
    received: Number(units) / 10 ** decimals, at: new Date(tx.blockTime * 1000).toISOString() };
}

export async function sniffTrixMoney({ previous = null } = {}) {
  const started = Date.now();
  const endpoints = {
    launchpad: `${TRIX_BASE_URL}/api/launchpad-settings/public`,
    treasury: `${TRIX_BASE_URL}/api/treasury`,
    trades: `${TRIX_BASE_URL}/api/feed/trades?limit=50`,
  };
  const balanceRequests = Promise.all([TRIX_TREASURY_ADDRESS, TRIX_GEOFF_LEG1].map(async (address) => {
    try {
      const res = await solanaRpc("getBalance", [address, { commitment: "confirmed" }], {
        timeoutMs: TRIX_TIMEOUT_MS,
      });
      const lamports = trixNumber(res?.value);
      if (lamports === null) throw new Error("getBalance returned no value");
      return { value: lamports / 1e9, checkedAt: new Date().toISOString() };
    } catch (error) {
      return { value: null, checkedAt: null, reason: error?.message || String(error) };
    }
  }));
  const endpointStatus = {};
  const fetched = await Promise.all(
    Object.entries(endpoints).map(async ([key, url]) => {
      try {
        const res = await fetchJson(url, { timeoutMs: TRIX_TIMEOUT_MS });
        const valid = key === "trades" ? Array.isArray(res.json?.items)
          : key === "treasury" ? trixNumber(res.json?.balance) !== null || trixNumber(res.json?.totalPoints) !== null
          : [res.json?.platformFeeBps, res.json?.creatorFeeBps, res.json?.platformLaunchFeeSol].some((value) => trixNumber(value) !== null);
        endpointStatus[key] = { ok: res.ok && valid, sourceUrl: url, checkedAt: new Date().toISOString() };
        if (!res?.ok) return [key, null, `${key}:${res?.status ?? 0}:${res?.reason || "error"}`];
        if (!valid) return [key, null, `${key}:invalid payload`];
        return [key, res.json, null];
      } catch (e) {
        endpointStatus[key] = { ok: false, sourceUrl: url, checkedAt: new Date().toISOString() };
        return [key, null, `${key}:${e?.message || "error"}`];
      }
    }),
  );
  const results = {};
  const failures = [];
  for (const [key, json, failure] of fetched) {
    if (json != null) results[key] = json;
    else if (failure) failures.push(failure);
  }

  const feeSplit = (() => {
    const p = results.launchpad || {};
    const platformBps = trixNumber(p?.platformFeeBps);
    const creatorBps = trixNumber(p?.creatorFeeBps);
    return {
      platformFeeBps: platformBps,
      creatorFeeBps: creatorBps,
      platformFeePct: platformBps != null ? platformBps / 100 : null,
      creatorFeePct: creatorBps != null ? creatorBps / 100 : null,
      platformLaunchFeeSol: trixNumber(p?.platformLaunchFeeSol),
    };
  })();

  const treasuryApi = results.treasury || {};
  const [balanceTreasury, balanceGeoLeg1] = await balanceRequests;
  for (const [key, balance] of [["treasuryOnChain", balanceTreasury], ["geoffLeg1", balanceGeoLeg1]]) {
    endpointStatus[key] = { ok: balance.value !== null, checkedAt: balance.checkedAt, sourceUrl: SOLANA_RPC_URL };
    if (balance.reason) failures.push(`${key}:${balance.reason}`);
  }

  const trades = Array.isArray(results.trades?.items) ? results.trades.items.slice(0, 50) : [];
  const marketSales = new Map((previous?.marketSales || []).filter(s => Date.parse(s.at) >= started - 86400000).map(s => [s.id, s]));
  const marketEvents = [...trades];
  // On first observation, look one page further back for sparse marketplace fills.
  if (!previous?.marketSales && results.trades?.nextBefore) {
    const page = await fetchJson(`${TRIX_BASE_URL}/api/feed/trades?limit=100&before=${encodeURIComponent(results.trades.nextBefore)}`, { timeoutMs: TRIX_TIMEOUT_MS }).catch(() => null);
    if (page?.ok && Array.isArray(page.json?.items)) marketEvents.push(...page.json.items);
  }
  for (const row of marketEvents) {
    const at = Date.parse(row?.createdAt);
    if (row?.kind !== "market" || row.marketAction !== "bought" || row.side !== "buy" || !row.id ||
        !["pack", "card"].includes(row.marketItem) || !Number.isFinite(row.solAmount) || row.solAmount <= 0 ||
        !(at >= started - 86400000 && at <= Date.now())) continue;
    const image = row.logoUrl?.startsWith("/atomic/") ? new URL(row.logoUrl, TRIX_BASE_URL).href : row.logoUrl;
    marketSales.set(row.id, { id: row.id, at: row.createdAt, item: row.marketItem, symbol: row.symbol,
      rarity: row.marketRarity, buyer: row.username, sol: row.solAmount,
      image: typeof image === "string" && /^https:\/\//.test(image) ? image : null, signature: row.txSignature });
  }
  const buys = new Map((previous?.coinBuys || []).filter(b => Date.parse(b.at) >= started - 86400000)
    .map(b => [b.signature + ":" + b.mint, b]));
  const candidates = trades.filter(t => t?.kind === "coin" && t.side === "buy" && t.txSignature && t.walletAddress &&
    t.mint && !buys.has(t.txSignature + ":" + t.mint)).slice(0, 4);
  await Promise.allSettled(candidates.map(async t => {
    const tx = await solanaRpc("getTransaction", [t.txSignature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }], { timeoutMs: TRIX_TIMEOUT_MS });
    const buy = confirmTrixCoinBuy(t, tx);
    if (buy) buys.set(buy.signature + ":" + buy.mint, buy);
  }));
  const recentTrades = results.trades ? trades
    .filter((trade) => trixString(trade?.id) || trixString(trade?.txSignature))
    .slice(0, 12)
    .map((trade) => ({
      signature: trixString(trade.txSignature),
      id: trixString(trade.id),
      side: trixString(trade.side),
      symbol: trixString(trade.symbol),
      mint: trixString(trade.mint),
      solAmount: trixNumber(trade.solAmount),
      createdAt: trixDate(trade.createdAt),
    })) : null;
  let buySol = 0;
  let sellSol = 0;
  let voidSol = 0;
  let buyCount = 0;
  let sellCount = 0;
  let voidCount = 0;
  const wallets = new Set();
  const byCoin = new Map();
  for (const t of trades) {
    const side = t?.side;
    const sol = trixNumber(t?.solAmount);
    if (sol === null) continue;
    const mint = t?.mint;
    if (side === "buy") { buySol += sol; buyCount += 1; }
    else if (side === "sell") { sellSol += sol; sellCount += 1; }
    else if (side === "void") { voidSol += sol; voidCount += 1; }
    if (t?.walletAddress) wallets.add(t.walletAddress);
    if (mint) {
      const coin = byCoin.get(mint) || { mint, symbol: t?.symbol, buySol: 0, sellSol: 0, voidSol: 0, count: 0 };
      coin.buySol += side === "buy" ? sol : 0;
      coin.sellSol += side === "sell" ? sol : 0;
      coin.voidSol += side === "void" ? sol : 0;
      coin.count += 1;
      byCoin.set(mint, coin);
    }
  }
  const topCoins = [...byCoin.values()]
    .sort((a, b) => (b.buySol + b.sellSol + b.voidSol) - (a.buySol + a.sellSol + a.voidSol))
    .slice(0, 8)
    .map((c) => ({ ...c, buySol: roundSol(c.buySol), sellSol: roundSol(c.sellSol), voidSol: roundSol(c.voidSol) }));

  const tradesKnown = Boolean(results.trades) && trades.every((trade) => trixNumber(trade?.solAmount) !== null);
  const aggregations = {
    marketSales: [...marketSales.values()].sort((a,b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 500),
    coinBuys: [...buys.values()].sort((a,b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 250),
    recentTrades,
    feeSplit,
    treasury: {
      address: TRIX_TREASURY_ADDRESS,
      balanceSol: trixNumber(treasuryApi?.balance),
      totalPoints: trixNumber(treasuryApi?.totalPoints),
      balanceSolOnChain: balanceTreasury.value,
      balanceSolOnChainAt: balanceTreasury.checkedAt,
    },
    geoffLeg1: {
      address: TRIX_GEOFF_LEG1,
      balanceSol: balanceGeoLeg1.value,
      balanceSolOnChainAt: balanceGeoLeg1.checkedAt,
      isTreasury: false,
    },
    // 'Non-geoff' money = the creator + platform fee shares from coin trading that do
    // NOT land on the geoff generation rail. The treasury is itself one geoff leg, so
    // the distinct non-geoff pools are the creator fee (per-launch) and the platform
    // fee kept outside those two system-transfer legs.
    fees: {
      recentBuysSol: tradesKnown ? roundSol(buySol) : null,
      recentSellsSol: tradesKnown ? roundSol(sellSol) : null,
      recentVoidSol: tradesKnown ? roundSol(voidSol) : null,
      recentNetSol: tradesKnown ? roundSol(buySol - sellSol) : null,
      buyCount: tradesKnown ? buyCount : null,
      sellCount: tradesKnown ? sellCount : null,
      voidCount: tradesKnown ? voidCount : null,
      uniqueWallets: tradesKnown ? wallets.size : null,
      topCoins: tradesKnown ? topCoins : [],
    },
  };

  const ok = Object.keys(results).length > 0 || balanceTreasury.value !== null || balanceGeoLeg1.value !== null;
  return {
    source: "trix.money",
    ok,
    stale: !ok,
    partial: ok && failures.length > 0,
    checkedAt: new Date().toISOString(),
    endpoints: endpointStatus,
    status: ok ? 200 : 0,
    ms: Date.now() - started,
    ...aggregations,
    url: `${TRIX_BASE_URL}/`,
    note: "TRIX public treasury, launchpad fee settings and trade feed (50 newest events), plus one bounded getBalance per provider rail. recentTrades exposes at most 12 identifiable feed rows in API order; signature is the published txSignature and createdAt is only the published event time, never collection time. Sides may include void activity; rows are API-reported, not independently chain-verified. Partial reads expose endpoint outcomes and unknown values, not zero balances or trading totals. The treasury is one of the two provider rails; the other is a distinct wallet. Trade totals describe the sampled feed, not a 24-hour window. Historical meme-market metrics are not collected.",
    reason: failures.length ? `Partial: ${failures.join("; ")}.` : null,
    fingerprint: bodyHash(JSON.stringify(aggregations)),
  };
}

async function sniffPackMints() {
  const sourceUrl = `${TRIX_BASE_URL}/api/mkt/state`;
  const source = { source: "trix.packmints", sourceUrl, checkedAt: new Date().toISOString() };
  try {
    const res = await fetchJson(sourceUrl, { timeoutMs: TRIX_TIMEOUT_MS });
    const state = res.json;
    if (!res.ok || state?.snapshot?.stale !== false || !Number.isFinite(Date.parse(state.snapshot.generatedAt))) {
      throw Error("Fresh TRIX market snapshot unavailable");
    }
    const levels = state.levels;
    const counts = {};
    const packArt = {};
    const offers = [];
    const tiers = [...new Set(["base","hype","viral",...levels.map(level => level?.id)
      .filter(id => typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id) && !Object.hasOwn(Object.prototype,id))])];
    for (const tier of tiers) {
      const rows = levels.filter((level) => level.id === tier);
      if (rows.length !== 1 || !Number.isSafeInteger(rows[0].minted) || rows[0].minted < 0) throw Error(`Invalid ${tier} mint count`);
      counts[tier] = rows[0].minted;
      offers.push({tier,name:rows[0].name,priceSol:rows[0].priceSol,available:rows[0].available,
        isNew:rows[0].isNew === true,soldOut:rows[0].soldOut === true});
      if (typeof rows[0].artUrl === "string" && /^\/atomic\/[\w.-]+$/.test(rows[0].artUrl)) {
        packArt[tier] = new URL(rows[0].artUrl, TRIX_BASE_URL).href;
      }
    }
    return { ...source, ok: true, dataUpdatedAt: state.snapshot.generatedAt, round: state.round,
      roundStatus: state.roundStatus, offers, counts, packArt };
  } catch (error) {
    return { ...source, ok: false, reason: error.message };
  }
}

async function sniffCardListings(previous, generations = []) {
  const sourceUrl = `${TRIX_BASE_URL}/api/market`;
  const source = { source: "trix.cardlistings", sourceUrl, checkedAt: new Date().toISOString() };
  try {
    const market = await readCardMarket(async path => {
      const res = await fetchJson(`${TRIX_BASE_URL}${path}`, { timeoutMs: TRIX_TIMEOUT_MS });
      return res.ok ? res.json : null;
    });
    const cards = market.map(row => ({
      name: row.title || row.coin?.symbol || "Card", ripId: row.ripId, rarity: row.rarity, mint: row.cardMint,
      imageUrl: row.imageUrl,
      tokenMint: row.tokenMint, coinSymbol: row.coin?.symbol,
      ask: typeof row.priceSol === "number" && row.priceSol >= 0 ? row.priceSol : null,
    }));
    const priced = cards.filter(row => row.ask !== null).sort((a, b) => a.ask - b.ask);
    const inventory = await readCardInventory(cards, previous?.inventory, async id => {
      const res = await fetchJson(`${TRIX_BASE_URL}/api/mkt/rips/${encodeURIComponent(id)}`, { timeoutMs: TRIX_TIMEOUT_MS });
      return res.ok ? res.json : null;
    }, solanaRpc, Date.now(), previous?.geoffCards || []);
    const matches = new Map((previous?.geoffCards || []).map(c => [c.ripId, c]));
    const byImage = new Map(generations.filter(g => g.id && g.imageUrl?.includes(`/generated/${g.id}/`)).map(g => [g.imageUrl, g]));
    const candidates = market.filter(r => r.ripId && !matches.has(r.ripId) && byImage.has(r.imageUrl));
    await Promise.allSettled(candidates.slice(0, 4).map(async row => {
      const g = byImage.get(row.imageUrl);
      const detail = await fetchJson(`${TRIX_BASE_URL}/api/mkt/rips/${encodeURIComponent(row.ripId)}`, { timeoutMs: TRIX_TIMEOUT_MS });
      const rip = detail.json;
      if (!detail.ok || rip?.id !== row.ripId || rip.cardMint !== row.cardMint || rip.meme?.id !== g.id || rip.meme.imageUrl !== g.imageUrl) return;
      matches.set(row.ripId, { ripId: row.ripId, mint: row.cardMint, generationId: g.id, generatedAt: g.createdAt,
        observedAt: source.checkedAt, imageUrl: g.imageUrl, signature: g.txSignature, inferred: g.inferred === true,
        symbol: row.coin?.symbol, tier: rip.pack?.level, round: rip.ripRound });
    }));
    const geoffCards = [...matches.values()].sort((a,b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)).slice(0, 500);
    return { ...source, ok: true, marketComplete: true, inventory, geoffCards, count: cards.length, lowest: priced[0]?.ask ?? null, listings: priced.slice(0, 5) };
  } catch (error) {
    return { ...source, ok: false, inventory: previous?.inventory, geoffCards: previous?.geoffCards, reason: error.message };
  }
}

/** Optional official box leaderboard. A missing endpoint is not an empty ranking. */
export async function sniffTrixBoxes({ previous = null } = {}) {
  const started = Date.now();
  const value = {
    source: "trix.boxes",
    optional: true,
    ok: false,
    stale: true,
    status: 0,
    sourceUrl: TRIX_BOXES_SOURCE_URL,
    shopUrl: "https://www.trix.market/shop",
    topCoins: null,
    biggestPulls: null,
    topCollectors: null,
    fingerprint: null,
    reason: null,
  };
  try {
    const res = await fetchJson(TRIX_BOXES_SOURCE_URL, { timeoutMs: TRIX_TIMEOUT_MS });
    value.status = res.status;
    if (!res.ok) {
      value.reason = `Box leaderboard unavailable (HTTP ${res.status}): ${trixString(res.json?.message) || "request failed"}`;
    } else {
      const count = (input) => {
        const number = trixNumber(input);
        return number !== null && Number.isSafeInteger(number) && number >= 0 ? number : null;
      };
      const usd = (input) => {
        const number = trixNumber(input);
        return number !== null && number >= 0 ? number : null;
      };
      const logoUrl = (input) => {
        const text = trixString(input);
        if (!text) return null;
        try {
          const url = new URL(text, "https://www.trix.market/");
          return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
        } catch {
          return null;
        }
      };
      const fields = {
        topCoins: { mint: trixString, symbol: trixString, name: trixString, logoUrl, rips: count },
        biggestPulls: { ripper: trixString, rarity: trixString, coinSymbol: trixString, rewardUsd: usd },
        topCollectors: { username: trixString, rips: count, mythics: count, earnedUsd: usd },
      };
      const lists = {};
      for (const [key, normalizers] of Object.entries(fields)) {
        if (!Array.isArray(res.json?.[key])) throw new Error(`Invalid box leaderboard payload: ${key} must be an array`);
        lists[key] = res.json[key].slice(0, TRIX_BOXES_ROW_LIMIT).map((row) => {
          if (!row || typeof row !== "object" || Array.isArray(row)) {
            throw new Error(`Invalid box leaderboard row in ${key}`);
          }
          const normalized = Object.fromEntries(Object.entries(normalizers).map(([field, normalize]) => [field, normalize(row[field])]));
          if (Object.values(normalized).every((field) => field === null)) {
            throw new Error(`Unrecognized box leaderboard row in ${key}`);
          }
          return normalized;
        });
      }
      Object.assign(value, lists, {
        ok: true,
        stale: false,
        fingerprint: bodyHash(JSON.stringify(lists)),
      });
    }
  } catch (error) {
    value.reason = error?.message || String(error);
  }
  value.checkedAt = new Date().toISOString();
  value.ms = Date.now() - started;
  return retainFailedSource("trix.boxes", value, previous);
}

/**
 * Public third-party box board (DOSWAPZ). Aggregates a cached snapshot of TRIX's
 * retired /api/mkt/state with an on-chain scan (Helius) of the TRIX box treasury
 * and joins wallet box counts to public TRIX usernames. It is not an official
 * TRIX endpoint: dataUpdatedAt is their snapshot time, checkedAt is our read.
 */
export async function sniffTrixBoxBoard({ previous = null } = {}) {
  const started = Date.now();
  const count = (input) => {
    const number = trixNumber(input);
    return number !== null && Number.isSafeInteger(number) && number >= 0 ? number : null;
  };
  const value = {
    source: "trix.boxboard",
    optional: true,
    ok: false,
    stale: false,
    status: 0,
    sourceUrl: TRIX_BOXBOARD_SOURCE_URL,
    engineUrl: "https://doswapz.com/classic/pages/geoffwatch-box.html",
    reason: null,
    dataUpdatedAt: null,
    fallbackReason: null,
    round: null,
    roundStatus: null,
    mintedTotal: null,
    boxesLeft: null,
    boxes: [],
    collectors: [],
    rarities: [],
    cards: [],
    maxObservedBoxesPerWallet: null,
    capClaim: null,
    chain: null,
    publicState: null,
    kindTotals: {},
    kindWallets: {},
  };
  try {
    const res = await fetchJson(TRIX_BOXBOARD_SOURCE_URL, { timeoutMs: TRIX_TIMEOUT_MS });
    value.status = res.status;
    if (!res.ok || !res.json || typeof res.json !== "object") {
      value.reason = `Box board unavailable (HTTP ${res.status || 0})`;
    } else {
      const j = res.json;
      const box = (row) => row && typeof row === "object" ? {
        id: trixString(row.id),
        type: trixString(row.type) || trixString(row.name),
        color: trixString(row.color),
        hex: trixString(row.hex),
        minted: count(row.minted),
        left: count(row.left),
        inRound: row.inRound === true,
        stale: row.stale === true,
        priceUsd: trixNumber(row.priceUsd),
        priceSol: trixNumber(row.priceSol),
        artUrl: trixString(row.remoteArtUrl) || (typeof row.artUrl === "string" ? new URL(row.artUrl, "https://doswapz.com/").href : null),
      } : null;
      const collector = (row) => row && typeof row === "object" ? {
        rank: count(row.rank),
        username: trixString(row.username),
        wallet: trixString(row.wallet),
        boxes: count(row.boxes),
        rips: count(row.rips),
        mythics: count(row.mythics),
        earnedUsd: trixNumber(row.earnedUsd),
        verified: row.verified === true,
        kinds: row.kinds && typeof row.kinds === "object" ? Object.fromEntries(
          Object.entries(row.kinds).filter(([, n]) => count(n) !== null),
        ) : null,
        lastAt: trixDate(row.lastAt),
      } : null;
      const rarity = (row) => row && typeof row === "object" ? {
        id: trixString(row.id),
        type: trixString(row.type),
        color: trixString(row.color),
        oddsPct: trixNumber(row.oddsPct),
        band: Array.isArray(row.band) ? row.band.map((n) => trixNumber(n)) : null,
      } : null;
      const card = (row) => row && typeof row === "object" ? {
        type: trixString(row.type) || trixString(row.name),
        color: trixString(row.color),
        multiplier: trixNumber(row.multiplier),
        priceSol: trixNumber(row.priceSol),
        active: row.active === true,
      } : null;
      const chain = j.chain && typeof j.chain === "object" ? {
        engine: trixString(j.chain.engine),
        source: trixString(j.chain.source),
        treasury: trixString(j.chain.treasury),
        walletsScanned: count(j.chain.walletsScanned),
        boxEvents: count(j.chain.boxEvents),
        receipts: count(j.chain.receipts),
        packMinted: count(j.chain.packMinted),
        program: trixString(j.chain.program),
        packConfig: trixString(j.chain.packConfig),
        updatedAt: trixDate(j.chain.updatedAt),
      } : null;
      const state = j.public && typeof j.public === "object" ? {
        tcg: j.public.tcg === true ? true : j.public.tcg === false ? false : null,
        boxesMinted: count(j.public.boxesMinted),
        boxesLeft: count(j.public.boxesLeft),
        memesLeft: count(j.public.memesLeft),
        rewardValueUsd: trixNumber(j.public.rewardValueUsd),
        outstandingLiabilityUsd: trixNumber(j.public.outstandingLiabilityUsd),
        vaultBacked: typeof j.public.vaultBacked === "boolean" ? j.public.vaultBacked : null,
        stakedBoxes: count(j.public.stakedBoxes),
        snapshotAt: trixDate(j.public.snapshotAt),
        stale: Boolean(j.public.stale),
      } : null;
      const rawCollectors = Array.isArray(j.collectors) ? j.collectors : [];
      const normalizedCollectors = rawCollectors.map(collector).filter(Boolean);
      const kindTotals = {};
      const kindWallets = {};
      for (const row of normalizedCollectors) {
        for (const [kind, amount] of Object.entries(row.kinds || {})) {
          kindTotals[kind] = (kindTotals[kind] || 0) + amount;
          kindWallets[kind] = (kindWallets[kind] || 0) + 1;
        }
      }
      const maxObservedBoxesPerWallet = normalizedCollectors.reduce((max, row) => Math.max(max, row.boxes ?? 0), 0);
      Object.assign(value, {
        ok: true,
        dataUpdatedAt: trixDate(j.updatedAt),
        fallbackReason: trixString(j.fallbackReason),
        round: count(j.round),
        roundStatus: trixString(j.roundStatus),
        mintedTotal: count(j.mintedTotal),
        boxesLeft: count(j.boxesLeft),
        boxes: Array.isArray(j.boxes) ? j.boxes.map(box).filter(Boolean) : [],
        collectors: normalizedCollectors.slice(0, 100),
        rarities: Array.isArray(j.rarities) ? j.rarities.map(rarity).filter(Boolean) : [],
        cards: Array.isArray(j.cards) ? j.cards.map(card).filter(Boolean) : [],
        chain,
        pace: packPace(chain, previous?.pace?.samples || []),
        publicState: state,
        kindTotals,
        kindWallets,
        maxObservedBoxesPerWallet: maxObservedBoxesPerWallet,
        capClaim: normalizedCollectors.length === 0
          ? "Collector sample unavailable, so no cap conclusion can be drawn."
          : `No per-wallet box cap is published on any TRIX route we read, and the highest single-wallet count in this collector sample is ${maxObservedBoxesPerWallet}. That is an observation from a third-party sample, not proof that no cap exists: it cannot show what an unlisted wallet holds or what TRIX enforces server-side.`,
      });
    }
  } catch (error) {
    value.reason = error?.message || String(error);
  }
  value.checkedAt = new Date().toISOString();
  value.ms = Date.now() - started;
  return retainFailedSource("trix.boxboard", value, previous);
}

/** Persisted source name; live rows now come only from the current launch catalog. */
export async function sniffTrixMemeMarket({ previous = null } = {}) {
  const started = Date.now();
  const catalog = await fetchTrixLaunchCatalog();
  const coins = catalog.items.map((launch) => ({
    mintAddress: launch.mintAddress,
    tokenName: typeof launch.name === "string" ? launch.name : null,
    ticker: typeof launch.symbol === "string" ? launch.symbol : null,
    logoUrl: typeof launch.logoUrl === "string"
      ? launch.logoUrl.startsWith("/") ? `${TRIX_BASE_URL}${launch.logoUrl}` : launch.logoUrl
      : null,
    chain: typeof launch.chain === "string" ? launch.chain : null,
    status: typeof launch.status === "string" ? launch.status : null,
    type: launch.isCoinAgent === true ? "Agent" : "Token",
    currentMarketCap: trixNumber(launch.marketCap),
    marketCapUpdatedAt: trixDate(launch.marketCapUpdatedAt),
  })).sort((a, b) => {
    if (a.currentMarketCap === null && b.currentMarketCap !== null) return 1;
    if (b.currentMarketCap === null && a.currentMarketCap !== null) return -1;
    return (b.currentMarketCap ?? 0) - (a.currentMarketCap ?? 0) || a.mintAddress.localeCompare(b.mintAddress);
  });
  const dates = coins.map((coin) => coin.marketCapUpdatedAt).filter(Boolean).sort();
  const knownCaps = coins.map((coin) => coin.currentMarketCap).filter((value) => value !== null);
  const totalMarketCap = knownCaps.length ? trixNumber(knownCaps.reduce((sum, value) => sum + value, 0))
    : catalog.ok && catalog.total === 0 ? 0 : null;
  const value = {
    source: "trix.meme.market",
    ok: catalog.ok,
    stale: !catalog.ok,
    status: catalog.ok ? 200 : 0,
    ms: Date.now() - started,
    checkedAt: catalog.checkedAt,
    dataUpdatedAt: dates.at(-1) ?? null,
    sourceUrl: catalog.sourceUrl,
    coins,
    top10: coins.slice(0, 10),
    totalCoins: coins.length,
    catalogTotal: catalog.total,
    totalMarketCap,
    reason: catalog.reason,
    fingerprint: catalog.ok || coins.length ? bodyHash(JSON.stringify({ coins, catalogTotal: catalog.total })) : null,
    note: "Current public launch catalog, at most two pages of 500; totals and ranking cover only this sample. Market cap is TRIX-reported, not independently valued. Unknown numbers stay null. dataUpdatedAt is the newest valid marketCapUpdatedAt in the sample, not a claim that every row was updated then. Type is Agent only when isCoinAgent is true, otherwise Token. No historical 24h metrics, holder counts, token price estimates or box rarities.",
  };
  return retainFailedSource("trix.meme.market", value, previous);
}

export async function sniffTrixFrontpage({ previous = null } = {}) {
  const started = Date.now();
  try {
    const res = await fetchJson(`${TRIX_BASE_URL}/api/frontpage`, { timeoutMs: TRIX_TIMEOUT_MS });
    const data = res.json || {};
    const ok = res.ok && ["featured", "boosted", "recent"].every((key) => Array.isArray(data[key]));
    const featured = Array.isArray(data.featured) ? data.featured : [];
    const boosted = Array.isArray(data.boosted) ? data.boosted : [];
    const recent = Array.isArray(data.recent) ? data.recent : [];
    return {
      source: "trix.frontpage",
      ok,
      status: ok ? 200 : res.status || 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      featured,
      boosted,
      recent,
      builtAt: trixDate(data.builtAt),
      featuredCount: featured.length,
      boostedCount: boosted.length,
      recentCount: recent.length,
      fingerprint: bodyHash(`${featured.length}|${boosted.length}|${recent.length}|${data.builtAt || ""}`),
      url: `${TRIX_BASE_URL}/`,
      note: "TRIX /api/frontpage returns the featured, boosted, and recent meme tokens for the homepage. Includes a builtAt timestamp from TRIX.",
      reason: ok ? null : `HTTP ${res.status || 0} from /api/frontpage`,
    };
  } catch (error) {
    return {
      source: "trix.frontpage",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      featured: [],
      boosted: [],
      recent: [],
      builtAt: null,
      featuredCount: 0,
      boostedCount: 0,
      recentCount: 0,
      fingerprint: null,
      url: `${TRIX_BASE_URL}/`,
      reason: error?.message || String(error),
    };
  }
}

export async function sniffTrixTiers({ previous = null } = {}) {
  const started = Date.now();
  try {
    const res = await fetchJson(`${TRIX_BASE_URL}/api/tiers`, { timeoutMs: TRIX_TIMEOUT_MS });
    const tiers = Array.isArray(res.json) ? res.json : [];
    const ok = res.ok && Array.isArray(res.json);
    return {
      source: "trix.tiers",
      ok,
      status: ok ? 200 : res.status || 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      tiers: tiers
        .filter((t) => t && typeof t === "object")
        .map((t) => ({
          name: typeof t.name === "string" ? t.name : null,
          minPoints: trixNumber(t.minPoints),
          color: typeof t.color === "string" ? t.color : null,
          color2: typeof t.color2 === "string" ? t.color2 : null,
        }))
        .sort((a, b) => (a.minPoints || 0) - (b.minPoints || 0)),
      count: tiers.length,
      fingerprint: bodyHash(JSON.stringify(tiers.map((t) => `${t?.name}:${trixNumber(t?.minPoints)}`).slice(0, 10))),
      url: `${TRIX_BASE_URL}/`,
      note: "TRIX /api/tiers returns 100 loyalty tiers with name, minPoints, and gradient colors. Useful for leaderboard/points framing.",
      reason: ok ? null : `HTTP ${res.status || 0} from /api/tiers`,
    };
  } catch (error) {
    return {
      source: "trix.tiers",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      tiers: [],
      count: 0,
      fingerprint: null,
      url: `${TRIX_BASE_URL}/`,
      reason: error?.message || String(error),
    };
  }
}

export async function sniffTrixFeeConfig({ previous = null } = {}) {
  const started = Date.now();
  try {
    const res = await fetchJson(`${TRIX_BASE_URL}/api/fee-config`, { timeoutMs: TRIX_TIMEOUT_MS });
    const data = res.json || {};
    const ok = res.ok && (typeof data.feeWallet === "string" || typeof data.treasuryWallet === "string" || trixNumber(data.feeBps) !== null);
    return {
      source: "trix.fee.config",
      ok,
      status: ok ? 200 : res.status || 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      feeWallet: typeof data.feeWallet === "string" ? data.feeWallet : null,
      treasuryWallet: typeof data.treasuryWallet === "string" ? data.treasuryWallet : null,
      feeBps: trixNumber(data.feeBps),
      feePercent: trixNumber(data.feeBps) !== null ? trixNumber(data.feeBps) / 100 : null,
      fingerprint: bodyHash(`${data.feeWallet || ""}|${data.treasuryWallet || ""}|${trixNumber(data.feeBps) ?? "unknown"}`),
      url: `${TRIX_BASE_URL}/`,
      note: "TRIX /api/fee-config authoritatively names the payment-recipient wallets (feeWallet, treasuryWallet) and the fee basis points. Cross-check for the geoff rails labels.",
      reason: ok ? null : `HTTP ${res.status || 0} from /api/fee-config`,
    };
  } catch (error) {
    return {
      source: "trix.fee.config",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      feeWallet: null,
      treasuryWallet: null,
      feeBps: null,
      feePercent: null,
      fingerprint: null,
      url: `${TRIX_BASE_URL}/`,
      reason: error?.message || String(error),
    };
  }
}

function roundSol(value) {
  const number = trixNumber(value);
  return number === null ? null : Math.round(number * 1e6) / 1e6;
}

function retainFailedSource(source, observed, previous = null) {
  // A transient 200 with an empty DIBZI payload is not a fresher auction state.
  // Keep the last non-empty board until a later read supplies real rows.
  if (
    source === "dibzi.names" &&
    observed.ok === true &&
    Array.isArray(previous?.names) &&
    previous.names.length > 0 &&
    (!Array.isArray(observed.names) || observed.names.length === 0)
  ) {
    observed = {
      ...observed,
      ok: false,
      stale: true,
      reason: "DIBZI returned an empty names payload; retaining the last non-empty board.",
    };
  }
  if (observed.ok !== false || observed.skipped) return observed;
  // Historical meme snapshots do not satisfy the current launch-row contract.
  if (source === "trix.meme.market" && previous?.sourceUrl !== TRIX_LAUNCH_SOURCE_URL) previous = null;
  if (source === "trix.boxes" && (
    previous?.sourceUrl !== TRIX_BOXES_SOURCE_URL ||
    typeof previous?.fingerprint !== "string" ||
    !["topCoins", "biggestPulls", "topCollectors"].every((key) => Array.isArray(previous?.[key]))
  )) previous = null;
  const retained = previous ? { ...previous } : { ...observed };
  if (source === "trix.geoff") {
    // Keep successful subreads and scan progress; service merges history once later.
    Object.assign(retained, observed);
    delete retained.packs;
  }
  if (source === "trix.money") delete retained.market24h;
  if (source === "trix.market") {
    delete retained.cards;
    delete retained.cardsCached;
    delete retained.cardsCatalogAgeMs;
    if (Array.isArray(retained.recentMints)) retained.recentMints = retained.recentMints.map((row) => {
      const { buyPriceSol, buyPriceMarketCap, buyPriceAt, ...artwork } = row;
      return artwork;
    });
  }
  return {
    ...retained,
    source,
    ok: false,
    stale: true,
    status: observed.status ?? 0,
    ms: observed.ms ?? null,
    checkedAt: previous ? previous.checkedAt ?? null : observed.checkedAt ?? null,
    lastAttemptAt: observed.lastAttemptAt ?? observed.checkedAt ?? null,
    reason: observed.reason || observed.error || "Source read failed; retaining last observed values.",
    error: observed.error ?? null,
  };
}

// Stamp each observation as it settles, not when the whole batch finishes.
// A cache hit without provenance is legacy data: its age must stay unknown.
async function observeSource(source, attempt, previous = null) {
  let observed;
  try {
    const value = await attempt;
    observed = Object.hasOwn(value, "checkedAt") || value.cached || value.skipped
      ? value : { ...value, checkedAt: new Date().toISOString() };
  } catch (error) {
    observed = {
      source,
      ok: false,
      status: 0,
      checkedAt: new Date().toISOString(),
      error: error?.message || String(error),
    };
  }
  return retainFailedSource(source, observed, previous);
}

// TRIX Terms + Privacy pages (trix.market SPA). A bare GET returns only the Vite
// boot shell; the visible text lives in a lazily-loaded hashed chunk (the privacy
// policy is inline in the router chunk). Vite content-hashes every asset per
// deploy, so the entry filename is the deploy key: unchanged entry => unchanged
// page text. The multi-MB router chunk is fetched only when the entry name
// changes; steady-state passes re-read just the 2KB shell to learn the entry name.
const TRIX_LEGAL_BASE = "https://www.trix.market";
let trixLegalCache = { entry: null, mainText: null, termsChunk: null, termsText: null, privacyText: null };
let trixLegalInFlight = null;

function escRegexLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractFunctionBody(text, fnName) {
  const start = text.indexOf(`function ${fnName}(`);
  if (start < 0) return null;
  const open = text.indexOf("{", start);
  if (open < 0) return null;
  let depth = 0;
  let quote = null;
  let i = open;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) break; }
  }
  return depth === 0 ? text.slice(start, i + 1) : null;
}

function collectLegalChunkCandidates(mainText, token, lazyVars) {
  if (!token || !lazyVars.size) return [];
  const found = [];
  const seen = new Set([token]);
  const visit = (name, depth) => {
    if (depth > 6 || found.length >= 8) return;
    if (lazyVars.has(name)) { found.push(lazyVars.get(name)); return; }
    const pattern = new RegExp(`(?<![$.\\w"'])(?:${escRegexLiteral(name)})=([A-Za-z_$][\\w$]*)`, "g");
    for (let i = 0; i < 40; i++) {
      const match = pattern.exec(mainText);
      if (!match) break;
      if (!seen.has(match[1])) { seen.add(match[1]); visit(match[1], depth + 1); }
      if (found.length >= 8) break;
    }
  };
  visit(token, 0);
  return [...new Set(found)];
}

function parseLegalPage(text) {
  const literals = [];
  for (const match of text.matchAll(/children:"((?:[^"\\]|\\.)*)"|children:'((?:[^'\\]|\\.)*)'/g)) {
    literals.push(match[1] ?? match[2]);
  }
  const headings = [];
  for (const match of text.matchAll(/jsx\("h2",\{[^}]*children:"((?:[^"\\]|\\.)*)"|jsx\("h2",\{[^}]*children:'((?:[^'\\]|\\.)*)'/g)) {
    headings.push(match[1] ?? match[2]);
  }
  const stamped = text.match(/Last updated:\s*([^"']+)/i);
  return {
    literals,
    headings,
    lastUpdated: stamped?.[1]?.trim() || null,
    fingerprint: simpleHash(literals.join("|")),
  };
}

function resolveTrixLegalPages() {
  if (!trixLegalInFlight) {
    trixLegalInFlight = (async () => {
      const cached = { ...trixLegalCache, fromCache: true };
      const shell = await fetchJson(`${TRIX_LEGAL_BASE}/terms`, { timeoutMs: DEFAULT_TIMEOUT_MS });
      if (!shell.ok || !shell.text) throw new Error(`TRIX legal shell HTTP ${shell.status || 0}`);
      const entry = shell.text.match(/(?:src|href)="(\/assets\/e-[A-Za-z0-9_-]+\.js)"/)?.[1] || null;
      if (!entry) throw new Error("TRIX legal shell entry not found");
      if (trixLegalCache.entry === entry) return cached;
      const entryRes = await fetchJson(`${TRIX_LEGAL_BASE}${entry}`, { timeoutMs: DEFAULT_TIMEOUT_MS });
      if (!entryRes.ok || !entryRes.text) throw new Error(`TRIX legal entry HTTP ${entryRes.status || 0}`);
      const candidates = [...new Set([
        ...[...entryRes.text.matchAll(/assets\/(m-[A-Za-z0-9_-]+\.js)/g)].map((m) => m[1]),
        ...[...entryRes.text.matchAll(/import\(\s*"\.\/\s*(m-[A-Za-z0-9_-]+\.js)\s*"/g)].map((m) => m[1]),
      ])];
      let mainText = null;
      for (const name of candidates) {
        const res = await fetchJson(`${TRIX_LEGAL_BASE}/assets/${name}`, { timeoutMs: DEFAULT_TIMEOUT_MS });
        if (res.ok && res.text?.includes('path:"/terms"')) { mainText = res.text; break; }
      }
      if (!mainText) throw new Error("TRIX legal router chunk not found");
      const termsRoute = mainText.match(/\{path:"\/terms",(?:component|element):([A-Za-z_$][\w$]*)\}/);
      const privacyRoute = mainText.match(/\{path:"\/privacy",(?:component|element):([A-Za-z_$][\w$]*)\}/);
      const lazyVars = new Map();
      for (const match of mainText.matchAll(/([A-Za-z_$][\w$]*)=[A-Za-z_$][\w$]*\.lazy\(\(\s*\)=>\s*[A-Za-z_$][\w$]*\(\(\s*\)=>import\(\s*"\.\/\s*(m-[A-Za-z0-9_-]+\.js)\s*"/g)) {
        lazyVars.set(match[1], match[2]);
      }
      let termsChunk = null;
      let termsText = null;
      for (const name of collectLegalChunkCandidates(mainText, termsRoute?.[1], lazyVars)) {
        const res = await fetchJson(`${TRIX_LEGAL_BASE}/assets/${name}`, { timeoutMs: DEFAULT_TIMEOUT_MS });
        if (res.ok && res.text && /Terms of Use/i.test(res.text) && /Last updated\s*:/i.test(res.text)) {
          termsChunk = name;
          termsText = res.text;
          break;
        }
      }
      if (!termsChunk || !termsText) throw new Error("TRIX terms page not resolvable");
      let privacyText = null;
      for (const name of collectLegalChunkCandidates(mainText, privacyRoute?.[1], lazyVars)) {
        const res = await fetchJson(`${TRIX_LEGAL_BASE}/assets/${name}`, { timeoutMs: DEFAULT_TIMEOUT_MS });
        if (res.ok && res.text && /Privacy Policy/i.test(res.text)) { privacyText = res.text; break; }
      }
      if (!privacyText && privacyRoute?.[1]) privacyText = extractFunctionBody(mainText, privacyRoute[1]);
      trixLegalCache = { entry, mainText, termsChunk, termsText, privacyText };
      return { ...trixLegalCache, fromCache: false };
    })().finally(() => { trixLegalInFlight = null; });
  }
  return trixLegalInFlight;
}

export async function sniffTrixTerms() {
  const started = Date.now();
  try {
    const pages = await resolveTrixLegalPages();
    if (!pages.termsText) throw new Error("TRIX terms text unavailable");
    const parsed = parseLegalPage(pages.termsText);
    if (!parsed.lastUpdated) throw new Error("TRIX terms page could not be parsed");
    return {
      source: "trix.terms",
      ok: true,
      status: 200,
      ms: Date.now() - started,
      title: "Terms of Use",
      lastUpdated: parsed.lastUpdated,
      headings: parsed.headings,
      fingerprint: parsed.fingerprint,
      entry: pages.entry,
      chunk: pages.termsChunk || null,
      fromCache: Boolean(pages.fromCache),
      sourceUrl: `${TRIX_LEGAL_BASE}/terms`,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      source: "trix.terms",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      lastUpdated: null,
      headings: [],
      fingerprint: null,
      checkedAt: new Date().toISOString(),
      reason: error?.message || String(error),
    };
  }
}

export async function sniffTrixPrivacy() {
  const started = Date.now();
  try {
    const pages = await resolveTrixLegalPages();
    if (!pages.privacyText) throw new Error("TRIX privacy text unavailable");
    const parsed = parseLegalPage(pages.privacyText);
    if (!parsed.lastUpdated) throw new Error("TRIX privacy page could not be parsed");
    return {
      source: "trix.privacy",
      ok: true,
      status: 200,
      ms: Date.now() - started,
      title: "Privacy Policy",
      lastUpdated: parsed.lastUpdated,
      headings: parsed.headings,
      fingerprint: parsed.fingerprint,
      entry: pages.entry,
      chunk: null,
      fromCache: Boolean(pages.fromCache),
      sourceUrl: `${TRIX_LEGAL_BASE}/privacy`,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      source: "trix.privacy",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      lastUpdated: null,
      headings: [],
      fingerprint: null,
      checkedAt: new Date().toISOString(),
      reason: error?.message || String(error),
    };
  }
}

// SIM / sim.tech ("THE SIMULATION") — Jimmy Edgar's public pay-to-enter stunt.
// Public surfaces only: site settings JSON, the home page's payment framing, and
// mainnet Solana reads (SIM token supply + the SOL destination wallet). No
// leaderboard — the score page requires an X OAuth session. The encrypted ETH
// rail ("0.003 ETH to void.eth") is an Ethereum MAINNET instruction; this desk
// reads the wallet's mainnet deposits from Blockscout.
const SIM_BASE_URL = "https://sim.tech";
const SIM_TIMEOUT_MS = 6_000;
const SIM_TOKEN_MINT = "CZNZLxbSB3VRTSZR5TH9FKozh2RGjrZGGUAANE8JTRiX";
const SIM_SOL_DESTINATION = "BjLoeUtRq1QBLBWcTWgUFFfj75BsrcESZMu6F1DrMV9C";
const SIM_ETH_DESTINATION = "void.eth";
const SIM_HOME_SOURCE_URL = `${SIM_BASE_URL}/`;
const SIM_SITE_SOURCE_URL = `${SIM_BASE_URL}/api/site`;
const SIM_SESSION_SOURCE_URL = `${SIM_BASE_URL}/api/session`;
const SIM_CHAIN_SOURCE_URL = `https://solscan.io/token/${SIM_TOKEN_MINT}`;
const SIM_PAYMENT_DEADLINE_MS = Date.parse("2026-09-25T20:00:00-04:00");
// void.eth resolves on mainnet ENS to this address. The site's encrypted ETH rail
// instructs Sepolia (chain 11155111); the same wallet also receives Ethereum
// MAINNET deposits. The desk reads BOTH: the instructed rail and the mainnet proof.
const SIM_ETH_ADDRESS = "0xE18D3f89665EbF4EF885389b62a91Ed910572Af4";
const SIM_ETH_EXPLORER = "https://eth-sepolia.blockscout.com";
const SIM_ETH_SOURCE_URL = `${SIM_ETH_EXPLORER}/api/v2/addresses/${SIM_ETH_ADDRESS}/transactions`;
const SIM_ETH_MAINNET_EXPLORER = "https://eth.blockscout.com";
const SIM_ETH_MAINNET_SOURCE_URL = `${SIM_ETH_MAINNET_EXPLORER}/api/v2/addresses/${SIM_ETH_ADDRESS}/transactions`;
// MAGMA rail — "The Simulation" (SIM) ERC-721 collection on Ethereum mainnet
// (contract "SimulationTypes"). A live-minting collection airdropped into the
// ecosystem: total_supply / transfers / holders climb continuously while mints
// run. Not a deposit pot — a mint-rate counter the desk can watch in real time.
const MAGMA_CONTRACT = "0xc3706195ff60658585b58716717ee7acc5ebca60";
const MAGMA_CONTRACT_DISPLAY = "0xc3706195Ff60658585B58716717ee7Acc5ebcA60";
const MAGMA_TOKEN_URL = `${SIM_ETH_MAINNET_EXPLORER}/api/v2/tokens/${MAGMA_CONTRACT}`;
const MAGMA_COUNTERS_URL = `${MAGMA_TOKEN_URL}/counters`;
const MAGMA_OPENSEA_URL = "https://opensea.io/collection/the-simulation-958481099";
const MAGMA_SOURCE_URL = MAGMA_TOKEN_URL;
const SIM_SOL_DEPOSIT_MIN_LAMPORTS = 1_000_000; // 0.001 SOL floor — ignores balance dust/refunds.
// Owner/seed wallets that must never appear on the SIM payment leaderboard.
// 9GjEV… IS the azy.life (Ascension Protocol) custody wallet: sim.tech's SOL pot is
// fed by sweeps from it, so it is excluded from the SIM payment board as seed/owner
// money. It is separately tracked on the desk as the AZY rail's own intake.
const SIM_EXCLUDED_PAYERS = new Set(["9GjEVnpWiLe2uknUmtaH6DSfgcBvL66DtSKGREXDctZU"]);
const SIM_SOL_WALLET_SOURCE_URL = `https://solscan.io/account/${SIM_SOL_DESTINATION}`;
// AZY (azy.life · The Ascension Protocol) custody wallet — a separate pot from SIM's
// SOL destination. Same operator (@jimmyedgar), same bounded walk, same campaign
// cutoff, so its SOL intake tracks the protocol's surface growth on the desk. Unlike
// the SIM pot, every inbound transfer counts: this is a volume audit, no payer is
// treated as owner money (deltas are only ever summed when POSITIVE at the wallet).
const AZY_SOL_DESTINATION = "9GjEVnpWiLe2uknUmtaH6DSfgcBvL66DtSKGREXDctZU";
const AZY_CHAIN_SOURCE_URL = `https://solscan.io/account/${AZY_SOL_DESTINATION}`;

export async function sniffSimSite() {
  const started = Date.now();
  try {
    const [site, session] = await Promise.all([
      fetchJson(SIM_SITE_SOURCE_URL, { timeoutMs: SIM_TIMEOUT_MS }),
      fetchJson(SIM_SESSION_SOURCE_URL, { timeoutMs: SIM_TIMEOUT_MS }),
    ]);
    const payload = site.json && typeof site.json === "object" ? site.json : {};
    const version = typeof payload.version === "number" ? payload.version : null;
    const sections = payload.sections && typeof payload.sections === "object"
      ? payload.sections
      : null;
    const ratesRaw = payload.rates && typeof payload.rates === "object" ? payload.rates : null;
    const sessionPayload = session.json && typeof session.json === "object" ? session.json : {};
    const configured = sessionPayload.configured === true;
    const usable = site.ok && version !== null;
    const rates = ratesRaw
      ? {
          like: dibziNumber(ratesRaw.like),
          reply: dibziNumber(ratesRaw.reply),
          repost: dibziNumber(ratesRaw.repost),
          mention: dibziNumber(ratesRaw.mention),
          payment: dibziNumber(ratesRaw.payment),
        }
      : null;
    return {
      source: "sim.site",
      ok: usable,
      status: site.status,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: SIM_SITE_SOURCE_URL,
      siteVersion: version,
      sections,
      configured,
      rates,
      fingerprint: usable
        ? simpleHash(JSON.stringify({ version, sections, configured, rates }))
        : null,
      reason: usable ? null : `HTTP ${site.status || 0}`,
    };
  } catch (error) {
    return {
      source: "sim.site",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: SIM_SITE_SOURCE_URL,
      siteVersion: null,
      sections: null,
      configured: false,
      rates: null,
      fingerprint: null,
      reason: error?.message || String(error),
    };
  }
}

export async function sniffSimFront() {
  const started = Date.now();
  try {
    const res = await fetchJson(SIM_HOME_SOURCE_URL, { timeoutMs: SIM_TIMEOUT_MS });
    const html = String(res.text || "");
    const pageAvailable = res.ok && html.length > 200;
    const deadlineRaw = (html.match(/\bdatetime="([^"]+)"/) || [])[1] || null;
    const deadlineAt = deadlineRaw ? Date.parse(deadlineRaw) : null;
    const deadlineFromPage = Number.isFinite(deadlineAt)
      ? new Date(deadlineAt).toISOString()
      : null;
    const markers = {
      simulation: html.includes("THE SIMULATION"),
      unreality: html.includes("UNREALITY"),
      xmoney: html.includes("XMONEY"),
      xmoneyPayrail: html.includes("$8") && html.includes("@XMONEY"),
      ethVoidRail: html.includes(SIM_ETH_DESTINATION),
      solDestination: html.includes(SIM_SOL_DESTINATION),
      deadline: deadlineFromPage !== null && html.includes("deadline"),
      hasCountdown: html.includes("sim-countdown") || /countdown/i.test(html),
      ethRailSepolia: html.includes("11155111") || html.includes("sepolia"),
    };
    const brand = markers.simulation && markers.unreality
      ? "THE SIMULATION / UNREALITY / XMONEY"
      : pageAvailable ? "sim.tech home page (brand markers incomplete)" : null;
    return {
      source: "sim.front",
      ok: pageAvailable,
      status: res.status,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: SIM_HOME_SOURCE_URL,
      fingerprint: pageAvailable ? simpleHash(JSON.stringify(markers)) : null,
      brand,
      paymentRail: pageAvailable
        ? {
            sol: SIM_SOL_DESTINATION,
            solAmountSol: markers.solDestination ? 0.068 : null,
            eth: SIM_ETH_DESTINATION,
            ethAmount: markers.ethVoidRail ? "0.003" : null,
            xmoneyUsd: markers.xmoneyPayrail ? 8 : null,
          }
        : null,
      deadline: deadlineFromPage || null,
      deadlineSource: deadlineRaw || null,
      deadlineFallbackAt: Number.isFinite(SIM_PAYMENT_DEADLINE_MS)
        ? new Date(SIM_PAYMENT_DEADLINE_MS).toISOString()
        : null,
      markers,
      reason: pageAvailable ? null : `Home page unavailable${res.status ? ` · HTTP ${res.status}` : ""}`,
    };
  } catch (error) {
    return {
      source: "sim.front",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: SIM_HOME_SOURCE_URL,
      fingerprint: null,
      brand: null,
      paymentRail: null,
      deadline: null,
      deadlineSource: null,
      deadlineFallbackAt: Number.isFinite(SIM_PAYMENT_DEADLINE_MS)
        ? new Date(SIM_PAYMENT_DEADLINE_MS).toISOString()
        : null,
      markers: {},
      reason: error?.message || String(error),
    };
  }
}

// Window stats over observed deposit rows [{t, s}] (t = epoch seconds, s = raw
// amount). Counts/sums for the trailing hour and day, the median inter-payment
// gap, and image-ready per-deposit rows trimmed to the trailing 48h for the desk.
function simDepositWindows(rows, valueKey, nowSec) {
  const byTime = rows.slice().sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  const near = (spanSec) =>
    byTime.filter((r) => Number.isFinite(r.t) && r.t >= nowSec - spanSec && r.t <= nowSec + 120);
  const day = near(86400);
  const hour = near(3600);
  const hourSum = hour.reduce((sum, r) => sum + r[valueKey], 0);
  const daySum = day.reduce((sum, r) => sum + r[valueKey], 0);
  const gaps = [];
  for (let i = 1; i < byTime.length; i += 1) {
    if (Number.isFinite(byTime[i - 1].t) && Number.isFinite(byTime[i].t)) {
      gaps.push(byTime[i].t - byTime[i - 1].t);
    }
  }
  gaps.sort((a, b) => a - b);
  const medianGapSec = gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
  const bars = byTime
    .filter((r) => Number.isFinite(r.t) && r.t >= nowSec - 48 * 3600)
    .map((r) => ({ t: r.t, s: r[valueKey] }));
  return {
    dayCount: day.length, daySum,
    hourCount: hour.length, hourSum,
    medianGapSec, bars,
  };
}

// Bounded SOL deposit aggregation on the destination wallet's mainnet signatures.
// Signatures are deduped against a carried ring (knownSigs) and each new tx's
// pre/postBalances delta at the wallet's index is summed when positive. Totals
// are carried across polls in the returned source, so a failed read never zeroes
// the desk — it keeps the last observed totals and reports ok:false.
async function simSolDepositTotals(previous, opts = {}) {
  // Shared bounded-walk used by both SOL rails: sim.chain (SIM's destination wallet)
  // and azy.chain (AZY's Ascension-Protocol custody wallet). fieldPrefix scopes the
  // carried state so each rail keeps its own ring/rows/totals; the campaign cutoff is
  // common, so the two pots stay comparable on the desk.
  const {
    destination = SIM_SOL_DESTINATION,
    excludedPayers = SIM_EXCLUDED_PAYERS,
    fieldPrefix = "sol",
  } = opts;
  const knownSigs = Array.isArray(previous?.knownSigs) ? previous.knownSigs.slice(0, 1200) : [];
  const payers = Array.isArray(previous?.payers) ? previous.payers.slice(0, 400) : [];
  const payerTotals = Array.isArray(previous?.[`${fieldPrefix}PayerTotals`])
    ? previous[`${fieldPrefix}PayerTotals`].slice(0, 200)
    : [];
  let rows = Array.isArray(previous?.[`${fieldPrefix}DepositRows`]) ? previous[`${fieldPrefix}DepositRows`] : [];
  let firstSeenSec = Number.isFinite(previous?.[`${fieldPrefix}FirstSeenSec`]) ? previous[`${fieldPrefix}FirstSeenSec`] : null;
  let totalLamports = Number.isFinite(previous?.[`${fieldPrefix}TotalLamports`]) ? previous[`${fieldPrefix}TotalLamports`] : 0;
  let count = Number.isFinite(previous?.[`${fieldPrefix}DepositCount`]) ? previous[`${fieldPrefix}DepositCount`] : 0;
  let largestLamports = Number.isFinite(previous?.[`${fieldPrefix}LargestLamports`]) ? previous[`${fieldPrefix}LargestLamports`] : 0;
  let largestSig = typeof previous?.[`${fieldPrefix}LargestSig`] === "string" ? previous[`${fieldPrefix}LargestSig`] : null;
  let largestAt = typeof previous?.[`${fieldPrefix}LargestAt`] === "string" ? previous[`${fieldPrefix}LargestAt`] : null;
  // Campaign scoping: a carry that predates the cutoff (legacy lifetime totals from
  // before this release) must not leak into the shared pot. Reset when the carry is
  // not already scoped so the next rounds re-derive strictly within the campaign
  // window. The known-sig ring is cleared too, or the remaining "known" sigs would
  // keep the rebuilt state stuck at post-reset additions and the window would never
  // re-scan.
  if (previous?.[`${fieldPrefix}CampaignSinceSec`] !== SIM_CAMPAIGN_START_SEC || previous?.[`${fieldPrefix}Scope`] !== SOL_RAIL_SCOPE) {
    totalLamports = 0;
    count = 0;
    rows = [];
    payers.length = 0;
    payerTotals.length = 0;
    knownSigs.length = 0;
    firstSeenSec = null;
    largestLamports = 0;
    largestSig = null;
    largestAt = null;
  }
  // Full-history walk to the campaign cutoff. getSignaturesForAddress is a fixed
  // cursor call: the newest 1000 signatures only cover this wallet's last few
  // hours, which is NOT the campaign window the desk must share. Until a page
  // reaches a signature older than the cutoff, page backwards with `before`
  // (carried as solScanCursor) so every campaign deposit is summed, not just the
  // newest slice. Once a page crosses the cutoff (or history ends), scanning is
  // done for good — the campaign window is fixed and new deposits only arrive at
  // the front, inside the normal 1000-signature window.
  let scanCursor =
    typeof previous?.[`${fieldPrefix}ScanCursor`] === "string" &&
    previous?.[`${fieldPrefix}ScanDone`] !== true
      ? previous[`${fieldPrefix}ScanCursor`]
      : null;
  let scanDone = previous?.[`${fieldPrefix}ScanDone`] === true;
  if (previous?.[`${fieldPrefix}CampaignSinceSec`] !== SIM_CAMPAIGN_START_SEC || previous?.[`${fieldPrefix}Scope`] !== SOL_RAIL_SCOPE) {
    scanCursor = null;
    scanDone = false;
  }
  const sigs = [];
  if (!scanDone) {
    let pageStart = scanCursor;
    let guard = 0;
    while (guard < 8) {
      const chunk = await solanaRpc("getSignaturesForAddress", [
        destination,
        pageStart
          ? { limit: 1000, commitment: "confirmed", before: pageStart }
          : { limit: 1000, commitment: "confirmed" },
      ]);
      if (!Array.isArray(chunk) || !chunk.length) {
        scanDone = true; // no older history; the window is fully scanned
        break;
      }
      const unknown = chunk.filter((s) => s?.signature && !knownSigs.includes(s.signature));
      if (unknown.length === 0) {
        scanDone = true; // every sig in this page was already fetched and known
        break;
      }
      sigs.push(...chunk);
      pageStart = chunk[chunk.length - 1]?.signature ?? pageStart;
      guard += 1;
      const minT = Math.min(...chunk.map((s) => (Number.isInteger(s?.blockTime) ? s.blockTime : Infinity)));
      if (Number.isFinite(minT) && minT < SIM_CAMPAIGN_START_SEC) {
        scanDone = true; // this page crossed the campaign boundary
        break;
      }
      if (chunk.length < 1000) {
        scanDone = true; // short page = history end
        break;
      }
    }
  } else {
    // Maintenance mode: only the newest 1000 signatures contain anything new.
    const windowed = await solanaRpc("getSignaturesForAddress", [
      destination,
      { limit: 1000, commitment: "confirmed" },
    ]);
    if (Array.isArray(windowed)) sigs.push(...windowed);
  }
  if (sigs.length === 0 && !scanDone) return { okAgg: false };
  const fresh = sigs.filter((s) => s?.signature && !knownSigs.includes(s.signature));
  let fetched = 0;
  let rateLimited = false;
  let processedOldestSig = null;
  const processed = new Set();
  for (const s of fresh) {
    if (fetched >= SIM_SOL_CATCH_UP_BURST) break;
    fetched += 1;
    let tx;
    try {
      tx = await solanaRpc("getTransaction", [
        s.signature,
        { commitment: "confirmed", maxSupportedTransactionVersion: 0 },
      ]);
    } catch (error) {
      rateLimited = /429/.test(String(error?.message || error));
      break;
    }
    processed.add(s.signature);
    processedOldestSig = s.signature;
    if (!rateLimited) await sleep(SIM_SOL_CATCH_UP_PACE_MS); // gentle pace, esp. for the free public RPC
    const meta = tx?.meta;
    const keys = tx?.transaction?.message?.accountKeys;
    if (!meta || !Array.isArray(keys) || meta.err != null) continue;
    const index = keys.indexOf(destination);
    if (index < 0) continue;
    const payer = keys[0];
    if (payer && excludedPayers.has(payer)) continue; // seed/owner money, never on the payment board
    const delta = (meta.postBalances?.[index] || 0) - (meta.preBalances?.[index] || 0);
    if (delta < SIM_SOL_DEPOSIT_MIN_LAMPORTS) continue;
    const tSec = Number.isInteger(tx?.blockTime) ? tx.blockTime : null;
    if (tSec === null || tSec < SIM_CAMPAIGN_START_SEC) continue; // campaign-window only
    totalLamports += delta;
    count += 1;
    if (payer && payer !== destination && !payers.includes(payer)) {
      payers.push(payer);
    }
    if (Number.isFinite(tSec)) {
      rows.push({ t: tSec, s: delta });
      if (firstSeenSec === null || tSec < firstSeenSec) firstSeenSec = tSec;
    }
    if (payer && payer !== destination) {
      const hit = payerTotals.find((p) => p.w === payer);
      if (hit) hit.s += delta;
      else payerTotals.push({ w: payer, s: delta });
    }
    if (delta > largestLamports) {
      largestLamports = delta;
      largestSig = s.signature ?? null;
      largestAt = tSec !== null ? new Date(tSec * 1000).toISOString() : null;
    }
  }
  // Mark exactly the sigs we fetched as known, whether or not the round hit a
  // 429. Unfetched sigs stay fresh and are summed next round — a processed tx is
  // never double-counted and a skipped tx is never silently dropped.
  for (const sig of processed) {
    if (sig && !knownSigs.includes(sig)) knownSigs.unshift(sig);
  }
  if (knownSigs.length > 1500) knownSigs.length = 1500;
  // The scan cursor may only sit at the oldest signature this round actually
  // fetched. Advancing past the burst frontier would silently skip every deposit
  // between the old cursor and the new one; sitting at processedOldestSig makes
  // the next round resume exactly at the unconsumed frontier.
  if (!scanDone) scanCursor = processedOldestSig ?? scanCursor;
  else scanCursor = null;
  rows.sort((a, b) => a.t - b.t);
  if (rows.length > 700) rows = rows.slice(rows.length - 700);
  payerTotals.sort((a, b) => b.s - a.s);
  if (payerTotals.length > 100) payerTotals.length = 100;
  return {
    okAgg: true,
    rateLimited,
    totalLamports,
    count,
    payers,
    knownSigs,
    rows,
    firstSeenSec,
    payerTotals,
    largestLamports,
    largestSig,
    largestAt,
    scanCursor,
    scanDone,
    scope: SOL_RAIL_SCOPE,
  };
}

export async function sniffSimChain({ previous } = {}) {
  const started = Date.now();
  try {
    const [supply, mintSigs, destSigs, solAgg] = await Promise.all([
      solanaRpc("getTokenSupply", [SIM_TOKEN_MINT, { commitment: "confirmed" }]),
      solanaRpc("getSignaturesForAddress", [SIM_TOKEN_MINT, { limit: 1, commitment: "confirmed" }]),
      solanaRpc("getSignaturesForAddress", [SIM_SOL_DESTINATION, { limit: 1, commitment: "confirmed" }]),
      simSolDepositTotals(previous),
    ]);
    const uiAmount = supply?.value?.uiAmount;
    const decimals = supply?.value?.decimals;
    const simSupply = Number.isFinite(uiAmount) ? uiAmount : null;
    const mintLatest = Array.isArray(mintSigs) && mintSigs[0] ? mintSigs[0] : null;
    const destLatest = Array.isArray(destSigs) && destSigs[0] ? destSigs[0] : null;
    const usable = simSupply !== null && mintLatest != null && destLatest != null && solAgg.okAgg;
    const mintLatestAt = mintLatest?.blockTime != null
      ? new Date(mintLatest.blockTime * 1000).toISOString()
      : null;
    const destLatestAt = destLatest?.blockTime != null
      ? new Date(destLatest.blockTime * 1000).toISOString()
      : null;
    const solTotalLamports = Number.isFinite(solAgg.totalLamports) ? solAgg.totalLamports : 0;
    const solDepositCount = Number.isFinite(solAgg.count) ? solAgg.count : 0;
    const depRows = Array.isArray(solAgg.rows) ? solAgg.rows : [];
    const win = simDepositWindows(depRows, "s", Date.now() / 1000);
    const firstSeenSec = Number.isFinite(solAgg.firstSeenSec) ? solAgg.firstSeenSec : null;
    const topPayers = (Array.isArray(solAgg.payerTotals) ? solAgg.payerTotals.slice(0, 5) : [])
      .map((p) => ({
        wallet: p.w,
        sol: p.s / 1_000_000_000,
        share: solTotalLamports > 0 ? p.s / solTotalLamports : 0,
      }));
    const largestLamports = Number.isFinite(solAgg.largestLamports) ? solAgg.largestLamports : 0;
    return {
      source: "sim.chain",
      ok: usable,
      status: usable ? 200 : 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: SIM_CHAIN_SOURCE_URL,
      tokenMint: SIM_TOKEN_MINT,
      simSupply,
      simDecimals: typeof decimals === "number" ? decimals : null,
      mintLatestSignature: mintLatest?.signature ?? null,
      mintLatestAt,
      destWallet: SIM_SOL_DESTINATION,
      destLatestSignature: destLatest?.signature ?? null,
      destLatestAt,
      solDepositsSol: solTotalLamports / 1_000_000_000,
      solDepositCount,
      solRateLimited: solAgg.rateLimited === true,
      solUniquePayers: Array.isArray(solAgg.payers) ? solAgg.payers.length : 0,
      solTodayCount: win.dayCount,
      solTodaySol: win.daySum / 1_000_000_000,
      solHourCount: win.hourCount,
      solHourSol: win.hourSum / 1_000_000_000,
      solMedianGapSec: win.medianGapSec,
      solTopPayers: topPayers,
      solFirstSeenAt: firstSeenSec !== null ? new Date(firstSeenSec * 1000).toISOString() : null,
      solLargestSol: largestLamports / 1_000_000_000,
      solLargestAt: solAgg.largestAt ?? null,
      solLargestSignature: solAgg.largestSig ?? null,
      solDepositBars: win.bars,
      solTotalLamports,
      solDepositRows: depRows,
      solFirstSeenSec: firstSeenSec,
      solPayerTotals: Array.isArray(solAgg.payerTotals) ? solAgg.payerTotals : [],
      solLargestLamports: largestLamports,
      solLargestSig: solAgg.largestSig ?? null,
      solLargestAt: solAgg.largestAt ?? null,
      payers: Array.isArray(solAgg.payers) ? solAgg.payers : [],
      knownSigs: Array.isArray(solAgg.knownSigs) ? solAgg.knownSigs : [],
      solScanCursor: solAgg.scanCursor ?? null,
      solScanDone: solAgg.scanDone === true,
      solScope: SOL_RAIL_SCOPE,
      solCampaignSinceSec: SIM_CAMPAIGN_START_SEC,
      simCampaignStartAt: SIM_CAMPAIGN_START_AT,
      fingerprint: usable
        ? simpleHash(JSON.stringify({
            simSupply,
            mintSig: mintLatest?.signature,
            destSig: destLatest?.signature,
            solLamports: solTotalLamports,
            solCount: solDepositCount,
          }))
        : null,
      reason: usable
        ? null
        : "Solana RPC did not return supply or signature history",
    };
  } catch (error) {
    const depRows = Array.isArray(previous?.solDepositRows) ? previous.solDepositRows : [];
    const win = simDepositWindows(depRows, "s", Date.now() / 1000);
    const prevLamports = Number.isFinite(previous?.solTotalLamports) && previous?.solCampaignSinceSec === SIM_CAMPAIGN_START_SEC ? previous.solTotalLamports : 0;
    const firstSeenSec = Number.isFinite(previous?.solFirstSeenSec) ? previous.solFirstSeenSec : null;
    const largestLamports = Number.isFinite(previous?.solLargestLamports) ? previous.solLargestLamports : 0;
    return {
      source: "sim.chain",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: SIM_CHAIN_SOURCE_URL,
      tokenMint: SIM_TOKEN_MINT,
      simSupply: null,
      simDecimals: null,
      mintLatestSignature: null,
      mintLatestAt: null,
      destWallet: SIM_SOL_DESTINATION,
      destLatestSignature: null,
      destLatestAt: null,
      // Carry the last observed SOL totals forward; a read error must never zero them.
      solDepositsSol: prevLamports > 0 ? prevLamports / 1_000_000_000 : null,
      solDepositCount: Number.isFinite(previous?.solDepositCount) ? previous.solDepositCount : null,
      solUniquePayers: Array.isArray(previous?.payers) ? previous.payers.length : null,
      solTodayCount: win.dayCount,
      solTodaySol: win.daySum / 1_000_000_000,
      solHourCount: win.hourCount,
      solHourSol: win.hourSum / 1_000_000_000,
      solMedianGapSec: win.medianGapSec,
      solTopPayers: (Array.isArray(previous?.solPayerTotals) ? previous.solPayerTotals.slice(0, 5) : [])
        .map((p) => ({
          wallet: p.w,
          sol: p.s / 1_000_000_000,
          share: prevLamports > 0 ? p.s / prevLamports : 0,
        })),
      solFirstSeenAt: firstSeenSec !== null ? new Date(firstSeenSec * 1000).toISOString() : null,
      solLargestSol: largestLamports > 0 ? largestLamports / 1_000_000_000 : null,
      solLargestAt: previous?.solLargestAt ?? null,
      solLargestSignature: previous?.solLargestSig ?? null,
      solDepositBars: win.bars,
      solTotalLamports: prevLamports > 0 ? prevLamports : null,
      solDepositRows: depRows,
      solFirstSeenSec: firstSeenSec,
      solPayerTotals: Array.isArray(previous?.solPayerTotals) ? previous.solPayerTotals : [],
      solLargestLamports: previous?.solLargestLamports != null ? previous.solLargestLamports : 0,
      solLargestSig: previous?.solLargestSig ?? null,
      solScanCursor: previous?.solScanCursor ?? null,
      solScanDone: previous?.solScanDone === true,
      solScope: previous?.solScope ?? SOL_RAIL_SCOPE,
      solCampaignSinceSec: previous?.solCampaignSinceSec ?? SIM_CAMPAIGN_START_SEC,
      simCampaignStartAt: SIM_CAMPAIGN_START_AT,
      solLargestAt: previous?.solLargestAt ?? null,
      payers: Array.isArray(previous?.payers) ? previous.payers : [],
      knownSigs: Array.isArray(previous?.knownSigs) ? previous.knownSigs : [],
      fingerprint: null,
      reason: error?.message || String(error),
    };
  }
}

// AZY (azy.life · The Ascension Protocol) SOL intake into its custody wallet, on the
// same bounded-walk as SIM's SOL pot. Separate state (azy* prefix) and destination, so
// the two pots never mix; identical campaign cutoff (SIM_CAMPAIGN_START_SEC) keeps the
// numbers comparable with the SIM rails. No payer exclusions: this is a volume audit —
// every positive inbound balance delta counts. Failed reads carry the last totals.
export async function sniffAzyChain({ previous } = {}) {
  const started = Date.now();
  try {
    const [destSigs, solAgg] = await Promise.all([
      solanaRpc("getSignaturesForAddress", [AZY_SOL_DESTINATION, { limit: 1, commitment: "confirmed" }]),
      simSolDepositTotals(previous, { destination: AZY_SOL_DESTINATION, excludedPayers: new Set(), fieldPrefix: "azy" }),
    ]);
    const destLatest = Array.isArray(destSigs) && destSigs[0] ? destSigs[0] : null;
    const destLatestAt = destLatest?.blockTime != null
      ? new Date(destLatest.blockTime * 1000).toISOString()
      : null;
    const azyTotalLamports = Number.isFinite(solAgg.totalLamports) ? solAgg.totalLamports : 0;
    const azyDepositCount = Number.isFinite(solAgg.count) ? solAgg.count : 0;
    const depRows = Array.isArray(solAgg.rows) ? solAgg.rows : [];
    const win = simDepositWindows(depRows, "s", Date.now() / 1000);
    const firstSeenSec = Number.isFinite(solAgg.firstSeenSec) ? solAgg.firstSeenSec : null;
    const topPayers = (Array.isArray(solAgg.payerTotals) ? solAgg.payerTotals.slice(0, 5) : [])
      .map((p) => ({
        wallet: p.w,
        sol: p.s / 1_000_000_000,
        share: azyTotalLamports > 0 ? p.s / azyTotalLamports : 0,
      }));
    const largestLamports = Number.isFinite(solAgg.largestLamports) ? solAgg.largestLamports : 0;
    const usable = solAgg.okAgg === true;
    return {
      source: "azy.chain",
      ok: usable,
      status: usable ? 200 : 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: AZY_CHAIN_SOURCE_URL,
      destWallet: AZY_SOL_DESTINATION,
      destLatestSignature: destLatest?.signature ?? null,
      destLatestAt,
      azySolDepositsSol: azyTotalLamports / 1_000_000_000,
      azyDepositCount,
      azyRateLimited: solAgg.rateLimited === true,
      azyUniquePayers: Array.isArray(solAgg.payers) ? solAgg.payers.length : 0,
      azyTodayCount: win.dayCount,
      azyTodaySol: win.daySum / 1_000_000_000,
      azyHourCount: win.hourCount,
      azyHourSol: win.hourSum / 1_000_000_000,
      azyMedianGapSec: win.medianGapSec,
      azyTopPayers: topPayers,
      azyFirstSeenAt: firstSeenSec !== null ? new Date(firstSeenSec * 1000).toISOString() : null,
      azyLargestSol: largestLamports / 1_000_000_000,
      azyLargestAt: solAgg.largestAt ?? null,
      azyLargestSignature: solAgg.largestSig ?? null,
      azyDepositBars: win.bars,
      azyTotalLamports,
      azyDepositRows: depRows,
      azyFirstSeenSec: firstSeenSec,
      azyPayerTotals: Array.isArray(solAgg.payerTotals) ? solAgg.payerTotals : [],
      azyLargestLamports: largestLamports,
      azyLargestSig: solAgg.largestSig ?? null,
      azyLargestAt: solAgg.largestAt ?? null,
      payers: Array.isArray(solAgg.payers) ? solAgg.payers : [],
      knownSigs: Array.isArray(solAgg.knownSigs) ? solAgg.knownSigs : [],
      azyScanCursor: solAgg.scanCursor ?? null,
      azyScanDone: solAgg.scanDone === true,
      azyScope: SOL_RAIL_SCOPE,
      azyCampaignSinceSec: SIM_CAMPAIGN_START_SEC,
      azyCampaignStartAt: SIM_CAMPAIGN_START_AT,
      fingerprint: usable
        ? simpleHash(JSON.stringify({
            destSig: destLatest?.signature,
            lamports: azyTotalLamports,
            count: azyDepositCount,
          }))
        : null,
      reason: usable
        ? null
        : "AZY custody wallet SOL walk returned no verifiable deposits",
    };
  } catch (error) {
    const depRows = Array.isArray(previous?.azyDepositRows) ? previous.azyDepositRows : [];
    const win = simDepositWindows(depRows, "s", Date.now() / 1000);
    const prevLamports = Number.isFinite(previous?.azyTotalLamports) && previous?.azyCampaignSinceSec === SIM_CAMPAIGN_START_SEC ? previous.azyTotalLamports : 0;
    const firstSeenSec = Number.isFinite(previous?.azyFirstSeenSec) ? previous.azyFirstSeenSec : null;
    const largestLamports = Number.isFinite(previous?.azyLargestLamports) ? previous.azyLargestLamports : 0;
    return {
      source: "azy.chain",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: AZY_CHAIN_SOURCE_URL,
      destWallet: AZY_SOL_DESTINATION,
      destLatestSignature: null,
      destLatestAt: null,
      // Carry the last observed AZY totals forward; a read error must never zero them.
      azySolDepositsSol: prevLamports > 0 ? prevLamports / 1_000_000_000 : null,
      azyDepositCount: Number.isFinite(previous?.azyDepositCount) ? previous.azyDepositCount : null,
      azyUniquePayers: Array.isArray(previous?.payers) ? previous.payers.length : null,
      azyTodayCount: win.dayCount,
      azyTodaySol: win.daySum / 1_000_000_000,
      azyHourCount: win.hourCount,
      azyHourSol: win.hourSum / 1_000_000_000,
      azyMedianGapSec: win.medianGapSec,
      azyTopPayers: (Array.isArray(previous?.azyPayerTotals) ? previous.azyPayerTotals.slice(0, 5) : [])
        .map((p) => ({
          wallet: p.w,
          sol: p.s / 1_000_000_000,
          share: prevLamports > 0 ? p.s / prevLamports : 0,
        })),
      azyFirstSeenAt: firstSeenSec !== null ? new Date(firstSeenSec * 1000).toISOString() : null,
      azyLargestSol: largestLamports > 0 ? largestLamports / 1_000_000_000 : null,
      azyLargestAt: previous?.azyLargestAt ?? null,
      azyLargestSignature: previous?.azyLargestSig ?? null,
      azyDepositBars: win.bars,
      azyTotalLamports: prevLamports > 0 ? prevLamports : null,
      azyDepositRows: depRows,
      azyFirstSeenSec: firstSeenSec,
      azyPayerTotals: Array.isArray(previous?.azyPayerTotals) ? previous.azyPayerTotals : [],
      azyLargestLamports: previous?.azyLargestLamports != null ? previous.azyLargestLamports : 0,
      azyLargestSig: previous?.azyLargestSig ?? null,
      azyScanCursor: previous?.azyScanCursor ?? null,
      azyScanDone: previous?.azyScanDone === true,
      azyScope: previous?.azyScope ?? SOL_RAIL_SCOPE,
      azyCampaignSinceSec: previous?.azyCampaignSinceSec ?? SIM_CAMPAIGN_START_SEC,
      azyCampaignStartAt: SIM_CAMPAIGN_START_AT,
      payers: Array.isArray(previous?.payers) ? previous.payers : [],
      knownSigs: Array.isArray(previous?.knownSigs) ? previous.knownSigs : [],
      fingerprint: null,
      reason: error?.message || String(error),
    };
  }
}

// ETH mainnet rail totals from the public Blockscout v2 API (keyless). Pages the
// address's transaction list newest-first (no historic-sum endpoint; `limit` is
// not a supported param here), dedupes by tx hash, sums `value` wei of incoming
// `ok` coin transfers, and tracks unique senders. Stops as soon as a page adds
// nothing new, so idle polls cost one request; increments ride carried state.
export async function sniffSimEth({ previous } = {}) {
  return sniffSimEthRail({ previous, cfg: { source: "sim.eth", explorer: SIM_ETH_EXPLORER, sourceUrl: SIM_ETH_SOURCE_URL, chainLabel: "Sepolia (11155111)" } });
}

export async function sniffSimEthMainnet({ previous } = {}) {
  return sniffSimEthRail({ previous, cfg: { source: "sim.ethm", explorer: SIM_ETH_MAINNET_EXPLORER, sourceUrl: SIM_ETH_MAINNET_SOURCE_URL, chainLabel: "Ethereum mainnet (1)" } });
}

async function sniffSimEthRail({ previous = {}, cfg = {} }) {
  const { source = "sim.eth", explorer = SIM_ETH_EXPLORER, sourceUrl = SIM_ETH_SOURCE_URL, chainLabel = "Sepolia (11155111)" } = cfg;
  const started = Date.now();
  const knownHashes = Array.isArray(previous?.ethKnownHashes) ? previous.ethKnownHashes.slice(0, 12000) : [];
  const senders = Array.isArray(previous?.ethSenders) ? previous.ethSenders.slice(0, 400) : [];
  const senderTotals = Array.isArray(previous?.ethSenderTotals)
    ? previous.ethSenderTotals.slice(0, 200)
    : [];
  let rows = Array.isArray(previous?.ethDepositRows) ? previous.ethDepositRows : [];
  let firstSeenSec = Number.isFinite(previous?.ethFirstSeenSec) ? previous.ethFirstSeenSec : null;
  let totalWei = Number.isFinite(previous?.ethTotalWei) ? previous.ethTotalWei : 0;
  let count = Number.isFinite(previous?.ethDepositCount) ? previous.ethDepositCount : 0;
  let latestHash = typeof previous?.ethLatestHash === "string" ? previous.ethLatestHash : null;
  let largestWei = Number.isFinite(previous?.ethLargestWei) ? previous.ethLargestWei : 0;
  let largestHash = typeof previous?.ethLargestHash === "string" ? previous.ethLargestHash : null;
  let largestAt = typeof previous?.ethLargestAt === "string" ? previous.ethLargestAt : null;
  let explorerFallback = null;
  // Has this rail already walked its full page budget (or the explorer's history
  // end) since the walker epoch last changed? Until it has, the walk must keep
  // paging even through pages that add nothing new (all-known) — stopping at the
  // first no-add page is exactly how a carried ring of only the newest N hashes
  // wedged the total before. Once coverage is complete the window is fixed and
  // maintenance stops at the first no-add page again.
  let ethScanDone = previous?.ethScanDone === true && previous?.ethScanEpoch === SIM_ETH_SCAN_EPOCH;
  // v1 coverage is tracked separately: a v2-only walk that shelled out to empty
  // pages must never gate the fallback's first page behind a "done" marker.
  let v1ScanDone = previous?.ethExplorerFallback === "v1" && previous?.ethScanDone === true && previous?.ethScanEpoch === SIM_ETH_SCAN_EPOCH;
  // If the campaign scope changed OR the walker semantics changed since the last
  // read, the accumulated totals were built under different rules — inheriting
  // them would re-sum (a previous build's inflated carry and its ring-trimmed
  // hash set re-add together). Any such change must rebuild the whole
  // accumulation from a clean ring and zeroed totals; the full walk then lands
  // exactly on the explorer's served set.
  if (previous?.ethCampaignSinceSec !== SIM_CAMPAIGN_START_SEC || previous?.ethScanEpoch !== SIM_ETH_SCAN_EPOCH) {
    totalWei = 0;
    count = 0;
    rows = [];
    senders.length = 0;
    senderTotals.length = 0;
    knownHashes.length = 0;
    firstSeenSec = null;
    largestWei = 0;
    largestHash = null;
    largestAt = null;
    ethScanDone = false;
    v1ScanDone = false;
  }
  try {
    let cursor = null;
    let pages = 0;
    let addedLast = 0; // newest walked page's new-hash count; 0 mean all-known
    let ingested = 0;
    let unresolved = 0; // items the explorer withheld (throttle variants)
    // Fixed-budget walk. Blockscout v2 `next_page_params` is NOT monotonic for
    // this address (pages bounce between Sep 2026, Jul 2025, Oct 2025 and Dec
    // 2024 camps), so no timestamp heuristic can decide where the window ends —
    // a first-page-below-cutoff read stops the walk early and misses real
    // in-window deposits hidden in the bounced-back pages (measured: mainnet pot
    // seated at 11.6 ETH instead of ~758.7). Instead we walk up to 100 pages,
    // dedupe by hash, count only in-window deposits, and stop at a genuine
    // history end (no next_page_params / empty page) or the page budget. The
    // hash ring cap (12000) is far above the ~5000 hashes such a walk can touch,
    // so nothing is ever dropped and no hash is ever re-counted across passes:
    // totals only ever accrue toward the explorer's served set, never re-sum.
    while (pages < 100 && !(ethScanDone && addedLast === 0)) {
      const url = cursor
        ? `${sourceUrl}?${new URLSearchParams(cursor).toString()}`
        : sourceUrl;
      const res = await fetchJson(url, { timeoutMs: 8_000 });
      const items = res.json && Array.isArray(res.json.items) ? res.json.items : null;
      // A fetch failure or an empty items array is NOT a trustworthy coverage
      // end — Blockscout throttles this egress IP with empty shells. Break
      // without flipping the scan marker so a later healthy pass continues the
      // walk (totals only accrue, dedupe prevents any re-sum).
      if (!res.ok || !items || items.length === 0) break;
      let added = 0;
      for (const item of items) {
        const hash = item?.hash;
        const tsSec = Number.isFinite(Date.parse(item?.timestamp))
          ? Math.round(Date.parse(item.timestamp) / 1000)
          : null;
        if (!hash || knownHashes.includes(hash)) continue;
        if (["error", "reverted", "dropped", "failed"].includes(item?.result) || item?.to?.hash !== SIM_ETH_ADDRESS) {
          knownHashes.unshift(hash);
          continue;
        }
        const wei = Number(item?.value);
        // A throttled "UNAVAILABLE: values withheld" item carries no value field
        // (null/undefined/empty — Number(null) even reads as 0, so test the raw
        // field, not the parsed number). Committing its hash to the ring now —
        // with the value lost — would strand those deposits permanently once the
        // walk is marked done. Leave unresolvable items uncommitted so a later
        // healthy pass retries them: they can only add, never re-sum (the ring
        // only ever commits real, fully-resolvable rows).
        if (!item?.value || !Number.isFinite(wei)) {
          unresolved += 1;
          continue;
        }
        if (Number.isFinite(wei) && wei > 0) {
          const tSec = tsSec;
          if (tSec === null || tSec < SIM_CAMPAIGN_START_SEC) {
            knownHashes.unshift(hash);
            continue;
          }
          totalWei += wei;
          count += 1;
          const from = item?.from?.hash;
          if (from && !senders.includes(from)) senders.push(from);
          latestHash = hash;
          if (Number.isFinite(tSec)) {
            rows.push({ t: tSec, w: wei });
            if (firstSeenSec === null || tSec < firstSeenSec) firstSeenSec = tSec;
          }
          if (from) {
            const hit = senderTotals.find((s) => s.w === from);
            if (hit) hit.v += wei;
            else senderTotals.push({ w: from, v: wei });
          }
          if (wei > largestWei) {
            largestWei = wei;
            largestHash = hash;
            largestAt = tSec !== null ? new Date(tSec * 1000).toISOString() : null;
          }
        }
        knownHashes.unshift(hash);
        added += 1;
      }
      if (knownHashes.length > 12000) knownHashes.length = 12000;
      cursor = res.json?.next_page_params || null;
      pages += 1;
      ingested += added;
      addedLast = added;
      if (!cursor) {
        // End of the explorer's served history for this walk. Coverage is
        // complete only when nothing was withheld; unresolved items keep
        // coverage open so a later pass retries them.
        if (unresolved === 0) ethScanDone = true;
        break;
      }
    }
    if (ingested === 0) {
      // v2 gave nothing new (Blockscout's edge shell returns empty pages to some
      // egress IPs): fall back to the v1 txlist API for the same wallet.
      let offset = 0;
      let v1Pages = 0;
      let v1AddedLast = 0;
      let v1Unresolved = 0; // v1 items the explorer withheld (throttle variants)
      while (v1Pages < 100 && !(v1ScanDone && v1AddedLast === 0)) {
        const v1 = await fetchJson(
          `${explorer}/api?module=account&action=txlist&address=${SIM_ETH_ADDRESS}&startblock=0&endblock=99999999&page=${v1Pages + 1}&offset=50&sort=desc`,
          { timeoutMs: 8_000 }
        );
        const list = v1.json && Array.isArray(v1.json.result) ? v1.json.result : null;
        if (!v1.ok || !list || list.length === 0) {
          if (v1Unresolved === 0) {
            v1ScanDone = true; // explorer history ends, fully resolved
            ethScanDone = true; // either walker covering to its end = coverage complete
          }
          break;
        }
        let added = 0;
        for (const item of list) {
          const hash = item?.hash;
          const tsSec = Number(item?.timeStamp) > 0 ? Number(item.timeStamp) : null;
          if (!hash || knownHashes.includes(hash)) continue;
          const targetOk = typeof item?.to === "string" && item.to.toLowerCase() === SIM_ETH_ADDRESS.toLowerCase();
          const badState = typeof item?.isError === "string" && item.isError !== "0";
          if (!targetOk || badState) {
            knownHashes.unshift(hash);
            continue;
          }
          const wei = Number(item?.value);
          // Same guard as v2: a withheld-value row must not be ring-committed,
          // or a later completed walk would strand its deposits forever.
          if (!item?.value || !Number.isFinite(wei)) {
            v1Unresolved += 1;
            continue;
          }
          if (Number.isFinite(wei) && wei > 0) {
            const tSec = tsSec;
            if (tSec === null || tSec < SIM_CAMPAIGN_START_SEC) {
              knownHashes.unshift(hash);
              continue;
            }
            totalWei += wei;
            count += 1;
            const from = typeof item?.from === "string" ? item.from : null;
            if (from && !senders.includes(from)) senders.push(from);
            latestHash = hash;
            if (Number.isFinite(tSec)) {
              rows.push({ t: tSec, w: wei });
              if (firstSeenSec === null || tSec < firstSeenSec) firstSeenSec = tSec;
            }
            if (from) {
              const hit = senderTotals.find((s) => s.w === from);
              if (hit) hit.v += wei;
              else senderTotals.push({ w: from, v: wei });
            }
            if (wei > largestWei) {
              largestWei = wei;
              largestHash = hash;
              largestAt = tSec !== null ? new Date(tSec * 1000).toISOString() : null;
            }
          }
          knownHashes.unshift(hash);
          added += 1;
        }
        if (knownHashes.length > 12000) knownHashes.length = 12000;
        v1Pages += 1;
        offset += added;
        v1AddedLast = added;
      }
      if (offset > 0) ingested = offset;
      explorerFallback = offset > 0 ? "v1" : "v1-empty";
    }
    // A read that produced no verifiable deposits in-window must not be written
    // as a confident 0.0000 ETH. When Blockscout throttles this egress IP it
    // serves "UNAVAILABLE: values withheld" shells or empty pages that decode
    // into exactly that zero — the desk would print 0.0000 for a wallet with
    // ~1000 positive deposits. Throw so the catch carries the last observed
    // totals (or null on a never-seen wallet). An IDLE read with carried
    // positive totals (count/totalWei > 0) is a legitimate ok:true no-change.
    if (ingested === 0 && totalWei === 0 && count === 0) {
      throw new Error(`${chainLabel} explorer returned no verifiable deposits (${explorerFallback || "v2"}); keeping last observed totals`);
    }
    rows.sort((a, b) => a.t - b.t);
    if (rows.length > 1500) rows = rows.slice(rows.length - 1500);
    senderTotals.sort((a, b) => b.v - a.v);
    if (senderTotals.length > 200) senderTotals.length = 200;
    const usable = pages > 0 || ingested > 0 || count > 0;
    const win = simDepositWindows(rows, "w", Date.now() / 1000);
    const topSenders = senderTotals.slice(0, 5).map((p) => ({
      wallet: p.w,
      eth: p.v / 1e18,
      share: totalWei > 0 ? p.v / totalWei : 0,
    }));
    return {
      source,
      ok: usable,
      status: usable ? 200 : 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl,
      ethName: SIM_ETH_DESTINATION,
      ethAddress: SIM_ETH_ADDRESS,
      ethChain: chainLabel,
      ethDepositsEth: totalWei / 1e18,
      ethDepositCount: count,
      ethUniqueSenders: senders.length,
      ethTodayCount: win.dayCount,
      ethTodayEth: win.daySum / 1e18,
      ethHourCount: win.hourCount,
      ethHourEth: win.hourSum / 1e18,
      ethMedianGapSec: win.medianGapSec,
      ethTopSenders: topSenders,
      ethFirstSeenAt: firstSeenSec !== null ? new Date(firstSeenSec * 1000).toISOString() : null,
      ethLargestEth: largestWei / 1e18,
      ethLargestAt: largestAt,
      ethLargestHash: largestHash,
      ethDepositBars: win.bars,
      ethLatestHash: latestHash,
      ethPages: pages,
      ethExplorerFallback: explorerFallback,
      ethScanDone,
      ethScanEpoch: SIM_ETH_SCAN_EPOCH,
      ethTotalWei: totalWei,
      ethDepositRows: rows,
      ethFirstSeenSec: firstSeenSec,
      ethSenderTotals: senderTotals,
      ethLargestWei: largestWei,
      ethLargestHash: largestHash,
      ethLargestAt: largestAt,
      ethKnownHashes: knownHashes,
      ethSenders: senders,
      ethCampaignSinceSec: SIM_CAMPAIGN_START_SEC,
      simCampaignStartAt: SIM_CAMPAIGN_START_AT,
      fingerprint: usable
        ? simpleHash(JSON.stringify({ wei: totalWei, count, latestHash }))
        : null,
      reason: usable ? null : `${chainLabel} explorer returned no transaction history`,
    };
  } catch (error) {
    rows.sort((a, b) => a.t - b.t);
    const win = simDepositWindows(rows, "w", Date.now() / 1000);
    const carriedWei = Number.isFinite(previous?.ethTotalWei) && previous?.ethCampaignSinceSec === SIM_CAMPAIGN_START_SEC ? previous.ethTotalWei : 0;
    const firstSeenSec = Number.isFinite(previous?.ethFirstSeenSec) ? previous.ethFirstSeenSec : null;
    const largestWei = Number.isFinite(previous?.ethLargestWei) ? previous.ethLargestWei : 0;
    return {
      source,
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl,
      ethName: SIM_ETH_DESTINATION,
      ethAddress: SIM_ETH_ADDRESS,
      ethChain: chainLabel,
      ethDepositsEth: carriedWei > 0 ? carriedWei / 1e18 : null,
      ethDepositCount: Number.isFinite(previous?.ethDepositCount) ? previous.ethDepositCount : null,
      ethUniqueSenders: Array.isArray(previous?.ethSenders) ? previous.ethSenders.length : null,
      ethTodayCount: win.dayCount,
      ethTodayEth: win.daySum / 1e18,
      ethHourCount: win.hourCount,
      ethHourEth: win.hourSum / 1e18,
      ethMedianGapSec: win.medianGapSec,
      ethTopSenders: (Array.isArray(previous?.ethSenderTotals) ? previous.ethSenderTotals.slice(0, 5) : [])
        .map((p) => ({
          wallet: p.w,
          eth: p.v / 1e18,
          share: carriedWei > 0 ? p.v / carriedWei : 0,
        })),
      ethFirstSeenAt: firstSeenSec !== null ? new Date(firstSeenSec * 1000).toISOString() : null,
      ethLargestEth: largestWei > 0 ? largestWei / 1e18 : null,
      ethLargestAt: previous?.ethLargestAt ?? null,
      ethLargestHash: previous?.ethLargestHash ?? null,
      ethDepositBars: win.bars,
      ethLatestHash: latestHash,
      ethPages: 0,
      ethExplorerFallback: explorerFallback ?? null,
      ethScanDone: previous?.ethScanDone === true && previous?.ethScanEpoch === SIM_ETH_SCAN_EPOCH,
      ethScanEpoch: SIM_ETH_SCAN_EPOCH,
      ethTotalWei: carriedWei > 0 ? carriedWei : null,
      ethDepositRows: rows,
      ethFirstSeenSec: firstSeenSec,
      ethSenderTotals: Array.isArray(previous?.ethSenderTotals) ? previous.ethSenderTotals : [],
      ethLargestWei: largestWei,
      ethLargestHash: previous?.ethLargestHash ?? null,
      ethLargestAt: previous?.ethLargestAt ?? null,
      ethKnownHashes: knownHashes,
      ethSenders: senders,
      ethCampaignSinceSec: previous?.ethCampaignSinceSec ?? SIM_CAMPAIGN_START_SEC,
      simCampaignStartAt: SIM_CAMPAIGN_START_AT,
      fingerprint: null,
      reason: error?.message || String(error),
    };
  }
}

// MAGMA — "The Simulation" (SIM) ERC-721 collection mint-rate counter on
// Ethereum mainnet (contract "SimulationTypes"). Two cheap Blockscout GETs per
// check (token meta + counters). Collapses burn inputs and issue one output:
// outstanding supply can FALL. A supply delta is net change, not gross mints.
// Version 2 discards the old peak-held baseline and preserves failed-read age.
export async function sniffMagmaEth({ previous = {} } = {}) {
  const started = Date.now();
  const prevSupply = previous?.magmaSupplyVersion === 2 && Number.isFinite(previous?.magmaSupply) ? previous.magmaSupply : null;
  const prev = previous?.fingerprint ?? null;
  let supply = prevSupply;
  let holders = Number.isFinite(previous?.magmaHolders) ? previous.magmaHolders : null;
  let transfers = Number.isFinite(previous?.magmaTransfers) ? previous.magmaTransfers : null;
  const firstSeenAt = typeof previous?.magmaFirstSeenAt === "string" ? previous.magmaFirstSeenAt : new Date().toISOString();
  try {
    const [metaRes, countersRes] = await Promise.all([
      fetchJson(MAGMA_TOKEN_URL, { timeoutMs: 8_000 }),
      fetchJson(MAGMA_COUNTERS_URL, { timeoutMs: 8_000 }),
    ]);
    const meta = metaRes?.json && typeof metaRes.json === "object" ? metaRes.json : null;
    const counters = countersRes?.json && typeof countersRes.json === "object" ? countersRes.json : null;
    const rawSupply = meta?.total_supply == null ? NaN : Number(meta.total_supply);
    const rawHolders = Number(meta?.holders_count ?? counters?.token_holders_count);
    const rawTransfers = Number(counters?.transfers_count);
    if (!metaRes.ok || !meta || !Number.isSafeInteger(rawSupply) || rawSupply < 0) {
      throw new Error("Blockscout returned no readable The Simulation token meta");
    }
    supply = rawSupply;
    // An index claiming more nonzero holders than live NFTs is not reconciled.
    holders = Number.isInteger(rawHolders) && rawHolders >= 0 && rawHolders <= supply ? rawHolders : null;
    transfers = Number.isFinite(rawTransfers) ? rawTransfers : transfers;
  } catch (error) {
    return {
      source: "magma.eth",
      ok: false,
      status: 0,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
      sourceUrl: MAGMA_SOURCE_URL,
      magmaName: "The Simulation",
      magmaSymbol: "SIM",
      magmaType: "ERC-721",
      magmaContract: MAGMA_CONTRACT_DISPLAY,
      magmaOpenseaUrl: MAGMA_OPENSEA_URL,
      magmaSupply: supply,
      magmaSupplyVersion: 2,
      magmaDataAt: previous?.magmaSupplyVersion === 2 ? previous?.magmaDataAt ?? null : null,
      magmaHolders: holders,
      magmaTransfers: transfers,
      magmaPrevSupply: prevSupply,
      magmaNetChange: null,
      magmaMintedSincePrev: null,
      magmaMintedPerHour: null,
      magmaActive: null,
      stale: true,
      magmaFirstSeenAt: firstSeenAt,
      fingerprint:
        prevSupply !== null && supply !== null && supply !== prevSupply ? simpleHash(JSON.stringify({ supply })) : prev,
      reason: error?.message || String(error),
    };
  }
  const checkedAt = new Date().toISOString();
  const netChange = prevSupply !== null ? supply - prevSupply : null;
  return {
    source: "magma.eth",
    ok: true,
    status: 200,
    ms: Date.now() - started,
    checkedAt,
    sourceUrl: MAGMA_SOURCE_URL,
    magmaName: "The Simulation",
    magmaSymbol: "SIM",
    magmaType: "ERC-721",
    magmaContract: MAGMA_CONTRACT_DISPLAY,
    magmaOpenseaUrl: MAGMA_OPENSEA_URL,
    magmaSupply: supply,
    magmaSupplyVersion: 2,
    magmaDataAt: checkedAt,
    magmaHolders: holders,
    magmaTransfers: transfers,
    magmaPrevSupply: prevSupply,
    magmaNetChange: netChange,
    magmaMintedSincePrev: null,
    magmaMintedPerHour: null,
    magmaActive: netChange === null ? null : netChange !== 0,
    magmaFirstSeenAt: firstSeenAt,
    fingerprint: simpleHash(JSON.stringify({ supply, holders, transfers })),
    reason: null,
    note: "Current explorer-reported outstanding supply, including burns; net change is not gross mint count. Unreconciled holder counts are withheld. The supply-watch panel separately verifies live supply, lifetime issuance and burns at a pinned Ethereum block.",
  };
}

function simAttempts(previous) {
  return [
    ["sim.site", sniffSimSite()],
    ["sim.front", sniffSimFront()],
    ["sim.chain", sniffSimChain({ previous: previous?.sources?.["sim.chain"] || null })],
    ["sim.eth", sniffSimEth({ previous: previous?.sources?.["sim.eth"] || null })],
    ["sim.ethm", sniffSimEthMainnet({ previous: previous?.sources?.["sim.ethm"] || null })],
    ["azy.chain", sniffAzyChain({ previous: previous?.sources?.["azy.chain"] || null })],
    ["magma.eth", sniffMagmaEth({ previous: previous?.sources?.["magma.eth"] || null })],
  ];
}

function simMinuteAttempts(previous) {
  return [
    ["sim.site", sniffSimSite()],
    ["sim.front", sniffSimFront()],
    ["sim.chain", sniffSimChain({ previous: previous?.sources?.["sim.chain"] || null })],
    ["azy.chain", sniffAzyChain({ previous: previous?.sources?.["azy.chain"] || null })],
    ["magma.eth", sniffMagmaEth({ previous: previous?.sources?.["magma.eth"] || null })],
  ];
}

function trixAttempts(previous) {
  const memeMarket = sniffTrixMemeMarket();
  return [
    ["trix.geoff", sniffTrixGeoff({ previous: previous?.sources?.["trix.geoff"] || null })],
    ["trix.market", sniffTrixMarket({ previous: previous?.sources?.["trix.market"] })],
    ["trix.money", sniffTrixMoney({ previous: previous?.sources?.["trix.money"] })],
    ["trix.voids", sniffTrixVoids({ previous: previous?.sources?.["trix.voids"], siblings: previous?.sources || null })],
    ["trix.boxes", sniffTrixBoxes()],
    ["trix.boxboard", sniffTrixBoxBoard({ previous: previous?.sources?.["trix.boxboard"] || null })],
    ["trix.boxchain", sniffTrixBoxChain()],
    ["trix.packflow", sniffTrixPackSales(previous?.sources?.["trix.packflow"], previous?.sources?.["trix.cardlistings"]?.inventory?.claimChecks)],
    ["trix.rankedpulls", sniffTrixRankedPulls()],
    ["trix.packcensus", collectPackCensus(solanaRpc, previous?.sources?.["trix.packcensus"] || null)],
    ["trix.packmints", sniffPackMints()],
    ["trix.cardlistings", sniffCardListings(previous?.sources?.["trix.cardlistings"], previous?.sources?.["trix.geoff"]?.records)],
    ["trix.preorder", sniffTrixPreorder({ previous: previous?.sources?.["trix.preorder"] || null })],
    ["trix.meme.market", memeMarket],
    ["trix.holdings", memeMarket.then(market => collectVoidHoldings(solanaRpc, market, previous?.sources?.["trix.holdings"]))],
    ["trix.frontpage", sniffTrixFrontpage()],
    ["trix.tiers", sniffTrixTiers()],
    ["trix.fee.config", sniffTrixFeeConfig()],
    ["trix.terms", sniffTrixTerms()],
    ["trix.privacy", sniffTrixPrivacy()],
    ["dibzi.names", sniffDibzi()],
    ["dibzi.about", sniffDibziAbout()],
  ];
}

export async function runSniff({ forceMiningSurface = false, previous = null } = {}) {
  const startedAt = new Date().toISOString();
  const sources = await Promise.all([
    ["geoff.version", sniffGeoffVersion()],
    ["geoff.deploy", sniffGeoffDeploy()],
    ["geoff.catalog", sniffGeoffCatalog()],
    ["geoff.docs.pricing", sniffGeoffTokenPlan()],
    ["geoff.docs.surface", sniffGeoffDocsSurface()],
    ["geoff.explore", sniffGeoffExplore()],
    ["geoff.max.solana", sniffGeoffMaxSolana()],
    ["geoff.product.lanes", sniffGeoffProductLanes()],
    ["geoff.public.surfaces", sniffGeoffPublicSurfaces()],
    ["geoff.subscription", sniffGeoffSubscription()],
    ...trixAttempts(previous),
    ...simAttempts(previous),
    ["stacknet.health", sniffStacknetHealth()],
    ["poolvoid.archive", sniffPoolVoid()],
    ["stacknet.root", sniffStacknetRoot()],
    ["stacknet.network", sniffStacknetNetwork()],
    ["stacknet.pile", sniffStacknetPile()],
    ["stacknet.keysale", sniffStacknetKeySale()],
    ["stacknet.x402", sniffStacknetX402()],
    ["stacknet.node", sniffStacknetNode()],
    ["stacknet.models", sniffStacknetModels()],
    ["stacknet.widgets", sniffStacknetWidgets()],
    ["opencode.zen", sniffOpencodeZen()],
    ["opencode.registry", sniffOpencodeRegistry()],
    ["opencode.releases", sniffOpencodeReleases()],
    ["opencode.go", sniffOpencodeGo()],
    ["surface.mining", sniffMiningSurface(forceMiningSurface)],
    ["geoff.keys.9g", sniffNodeKeys9g({ previous: previous?.sources?.["geoff.keys.9g"] || null })],
    ["opencode.zenerr", sniffZenErrorShape()],
    ["pond0x.stats", sniffPond0xStats()],
    ["pond0x.geoff", sniffPond0xGeoff()],
  ].map(([source, attempt]) => observeSource(source, attempt, previous?.sources?.[source])));

  const treasuryAddress =
    sources.find((s) => s.source === "stacknet.network")?.treasury?.treasuryAddress ||
    DEVNET_TEST_TREASURY_ADDRESS;
  sources.push(await observeSource("solana.treasury", sniffSolanaTreasury(treasuryAddress)));
  sources.push(await observeSource("solana.tokens", sniffSolanaTokens()));
  sources.push(await observeSource("solana.price", sniffSolPrice()));

  const bySource = Object.fromEntries(sources.map((s) => [s.source, s]));
  // service.js can retain old mint values after an empty/failed read.
  // Keep their provenance separate from this attempt's checkedAt.
  const tokens = bySource["solana.tokens"];
  const previousTokens = previous?.sources?.["solana.tokens"];
  tokens.mintsCheckedAt = tokens.mints?.length
    ? tokens.checkedAt
    : previousTokens?.mintsCheckedAt ?? null;

  return {
    id: `snap_${Date.now().toString(36)}`,
    takenAt: startedAt,
    sources: bySource,
    summary: summarizeSnapshot(bySource, startedAt),
  };
}

export function summarizeSnapshot(bySource, startedAt) {
  return {
      geoffBuildId: bySource["geoff.version"]?.buildId ?? null,
      geoffDeployId: bySource["geoff.deploy"]?.deployId ?? null,
      chunkHash: bySource["geoff.deploy"]?.chunks?.hash ?? null,
      chunkCount: bySource["geoff.deploy"]?.chunks?.count ?? null,
      ...summarizeStacknet(bySource, startedAt),
      widgets: bySource["stacknet.widgets"]?.count ?? null,
      pile: bySource["stacknet.pile"]?.pile ?? null,
      keySaleActive: bySource["stacknet.keysale"]?.saleActive ?? null,
      keySaleEpoch: bySource["stacknet.keysale"]?.epoch ?? null,
      keySaleDay: bySource["stacknet.keysale"]?.day ?? null,
      keySaleDaysUntilHalving: bySource["stacknet.keysale"]?.daysUntilHalving ?? null,
      keySaleKeysSold: bySource["stacknet.keysale"]?.keysSold ?? null,
      keySalePriceUsd: bySource["stacknet.keysale"]?.priceUsd ?? null,
      keySaleFingerprint: bySource["stacknet.keysale"]?.fingerprint ?? null,
      x402Version: bySource["stacknet.x402"]?.version ?? null,
      x402WeeklyDownloads: bySource["stacknet.x402"]?.weeklyDownloads ?? null,
      x402PeriodStart: bySource["stacknet.x402"]?.periodStart ?? null,
      x402PeriodEnd: bySource["stacknet.x402"]?.periodEnd ?? null,
      x402PaymentMints: bySource["stacknet.x402"]?.paymentMints ?? [],
      x402Fingerprint: bySource["stacknet.x402"]?.fingerprint ?? null,
      treasuryRpcOk: Boolean(bySource["solana.treasury"]?.ok),
      treasuryRpcAddress: bySource["solana.treasury"]?.address ?? null,
      treasuryRpcDevnetTest: Boolean(bySource["solana.treasury"]?.devnetTest),
      treasuryRpcKnownDustTarget: Boolean(bySource["solana.treasury"]?.knownDustTarget),
      treasuryRpcLamports: bySource["solana.treasury"]?.lamports ?? null,
      treasuryRpcSol: bySource["solana.treasury"]?.sol ?? null,
      treasuryRpcSigCount: bySource["solana.treasury"]?.sigCount ?? null,
      treasuryLatestActivityAt: bySource["solana.treasury"]?.latestActivityAt ?? null,
      tokenPress: bySource["solana.tokens"]?.mints ?? [],
      tokenPressOwner: bySource["solana.tokens"]?.owner ?? null,
      tokenPressStale: Boolean(bySource["solana.tokens"]?.stale),
      tokenPressFingerprint: bySource["solana.tokens"]?.fingerprint ?? null,
      zenModelCount: bySource["opencode.zen"]?.count ?? null,
      zenFreeCount: bySource["opencode.zen"]?.freeCount ?? null,
      zenGhostIds: bySource["opencode.zen"]?.ghostIds ?? [],
      zenFreeIds: bySource["opencode.zen"]?.freeIds ?? [],
      zenFreeContextTotal: bySource["opencode.zen"]?.freeContextTotal ?? null,
      zenGhostContextTotal: bySource["opencode.zen"]?.ghostContextTotal ?? null,
      zenMissingGhosts: bySource["opencode.zen"]?.missingGhosts ?? [],
      zenFingerprint: bySource["opencode.zen"]?.fingerprint ?? null,
      ocRegistryProviders: bySource["opencode.registry"]?.registryProviders ?? null,
      ocRegistryModels: bySource["opencode.registry"]?.count ?? null,
      ocGhostHits: bySource["opencode.registry"]?.ghostHits ?? [],
      ocGhostSpecs: bySource["opencode.registry"]?.ghostSpecs ?? [],
      ocRegistryFingerprint: bySource["opencode.registry"]?.fingerprint ?? null,
      ocReleaseTag: bySource["opencode.releases"]?.latestTag ?? null,
      ocReleaseName: bySource["opencode.releases"]?.latestName ?? null,
      ocReleaseAt: bySource["opencode.releases"]?.latestAt ?? null,
      ocReleaseRecentTags: bySource["opencode.releases"]?.recentTags ?? [],
      goPriceIntroUsd: bySource["opencode.go"]?.priceIntroUsd ?? null,
      goPriceMonthlyUsd: bySource["opencode.go"]?.priceMonthlyUsd ?? null,
      goLineupCount: bySource["opencode.go"]?.lineupCount ?? null,
      goOxAlphaPromo: Boolean(bySource["opencode.go"]?.oxAlphaPromo),
      goGptLunaListed: Boolean(bySource["opencode.go"]?.gptLunaListed),
      goFingerprint: bySource["opencode.go"]?.fingerprint ?? null,
      goLadder: bySource["opencode.go"]?.goLadder ?? [],
      goTierTabs: bySource["opencode.go"]?.tierTabs ?? [],
      goFreeDailyRequests: bySource["opencode.go"]?.freeDailyRequests ?? null,
      goEquiv5hUsd: bySource["opencode.go"]?.equiv5hUsd ?? null,
      goEquivWeekUsd: bySource["opencode.go"]?.equivWeekUsd ?? null,
      goEquivMonthUsd: bySource["opencode.go"]?.equivMonthUsd ?? null,
      miningSurfaceOk: Boolean(bySource["surface.mining"]?.ok),
      miningSurfaceStatus: bySource["surface.mining"]?.status ?? null,
      miningSurfaceTitle: bySource["surface.mining"]?.title ?? null,
      miningClaimsOn: bySource["surface.mining"]?.claimsOn ?? null,
      miningMiners60m: bySource["surface.mining"]?.miners60m ?? null,
      miningPayouts60m: bySource["surface.mining"]?.payouts60m ?? null,
      miningMiners60mAt: bySource["surface.mining"]?.miners60mAt ?? null,
      miningSilentSince: bySource["surface.mining"]?.silentSince ?? null,
      miningFacetState: bySource["surface.mining"]?.facetState ?? null,
      miningBand: bySource["surface.mining"]?.band ?? null,
      miningPayoutWallet: bySource["surface.mining"]?.payoutWallet ?? null,
      miningPayoutTokenAccount: bySource["surface.mining"]?.payoutTokenAccount ?? null,
      miningPayoutMint: bySource["surface.mining"]?.payoutMint ?? null,
      miningPayoutMinimum: bySource["surface.mining"]?.payoutMinimum ?? null,
      miningPayoutCount: bySource["surface.mining"]?.payoutCount ?? null,
      miningPayoutTotal: bySource["surface.mining"]?.payoutTotal ?? null,
      miningPayoutDate: bySource["surface.mining"]?.payoutDate ?? null,
      miningPayoutLatestAt: bySource["surface.mining"]?.payoutLatestAt ?? null,
      miningPayoutLatestSignature: bySource["surface.mining"]?.payoutLatestSignature ?? null,
      miningPayoutActivityCount: bySource["surface.mining"]?.payoutActivityCount ?? null,
      miningPayoutTruncated: Boolean(bySource["surface.mining"]?.payoutTruncated),
      miningPayouts: bySource["surface.mining"]?.payouts ?? [],
      miningArchiveClaims: bySource["surface.mining"]?.archiveClaims ?? null,
      miningArchiveWallets: bySource["surface.mining"]?.archiveWallets ?? null,
      miningArchiveTotalWpond: bySource["surface.mining"]?.archiveTotalWpond ?? null,
miningArchiveGeneratedAt: bySource["surface.mining"]?.archiveGeneratedAt ?? null,
      miningArchiveMinimum: bySource["surface.mining"]?.archiveMinimum ?? null,
      ...summarizeKey9g(bySource["geoff.keys.9g"]),
      zenErrShape: bySource["opencode.zenerr"]?.shape ?? null,
      zenErrLeakHit: Boolean(bySource["opencode.zenerr"]?.leakHit),
      catalogModels: bySource["geoff.catalog"]?.models?.length ?? null,
      catalogSkipped: Boolean(bySource["geoff.catalog"]?.skipped),
      catalogSkipReason: bySource["geoff.catalog"]?.reason ?? null,
      tokenPlanCount: bySource["geoff.docs.pricing"]?.plans?.length ?? null,
      tokenPlanScraped: Boolean(bySource["geoff.docs.pricing"]?.scraped),
      tokenPlanFingerprint: bySource["geoff.docs.pricing"]?.fingerprint ?? null,
      docsSurfaceScraped: bySource["geoff.docs.surface"]?.scraped ?? null,
      docsSurfaceFingerprint: bySource["geoff.docs.surface"]?.fingerprint ?? null,
      docsLinkedPageCount: bySource["geoff.docs.surface"]?.linkedPageCount ?? null,
      docsPublishedModelLayers: bySource["geoff.docs.surface"]?.publishedModelLayers ?? [],
      exploreCount: bySource["geoff.explore"]?.count ?? null,
      exploreAuthors: bySource["geoff.explore"]?.authorCount ?? null,
      exploreFingerprint: bySource["geoff.explore"]?.fingerprint ?? null,
      exploreMedia: bySource["geoff.explore"]?.mediaCounts ?? null,
      maxSolanaLive: Boolean(bySource["geoff.max.solana"]?.solanaLive),
      maxHubLive: Boolean(bySource["geoff.max.solana"]?.maxLive),
      maxSolanaFingerprint: bySource["geoff.max.solana"]?.fingerprint ?? null,
      maxSolanaRoutes: bySource["geoff.max.solana"]?.liveCount ?? null,
      productLanesLive: bySource["geoff.product.lanes"]?.liveCount ?? null,
      productLanesTotal: bySource["geoff.product.lanes"]?.total ?? null,
      productLanesLabels: bySource["geoff.product.lanes"]?.liveLabels ?? null,
      productLanesFingerprint: bySource["geoff.product.lanes"]?.fingerprint ?? null,
      publicSurfacesLive: bySource["geoff.public.surfaces"]?.liveCount ?? null,
      publicSurfacesTotal: bySource["geoff.public.surfaces"]?.total ?? null,
      publicSurfacesFingerprint: bySource["geoff.public.surfaces"]?.fingerprint ?? null,
      ...summarizeTrix(bySource),
      subscriptionLiveCount: bySource["geoff.subscription"]?.liveCount ?? null,
      subscriptionTotal: bySource["geoff.subscription"]?.total ?? null,
      subscriptionFingerprint: bySource["geoff.subscription"]?.fingerprint ?? null,
      subscriptionLiveLabels: bySource["geoff.subscription"]?.liveLabels ?? null,
      subscriptionAccount: Boolean(bySource["geoff.subscription"]?.accountLive),
      subscriptionBilling: Boolean(bySource["geoff.subscription"]?.billingLive),
      subscriptionPlans: Boolean(bySource["geoff.subscription"]?.plansLive),
      subscriptionRoute: Boolean(bySource["geoff.subscription"]?.subscriptionLive),
      ...summarizeCoverage(bySource),
  };
}

export function summarizeTrix(bySource) {
  const geoff = bySource["trix.geoff"];
  const market = bySource["trix.market"];
  const meme = bySource["trix.meme.market"];
  const frontpage = bySource["trix.frontpage"];
  const tiers = bySource["trix.tiers"];
  const fee = bySource["trix.fee.config"];
  const money = bySource["trix.money"];
  const boxes = bySource["trix.boxes"];
  const board = bySource["trix.boxboard"];
  const chain = bySource["trix.boxchain"];
  return {
    trixGeoffOk: Boolean(geoff?.ok),
    trixGeoffCount: geoff?.count ?? null,
    trixGeoffPaidSol: geoff?.paidSol ?? null,
    trixGeoffFingerprint: geoff?.fingerprint ?? null,
    // Explicit nulls clear retired fields in persisted partial-snapshot summaries.
    trixCardCount: null,
    trixCardMaxMultiplier: null,
    trixArtworkCount: market?.artworks?.total ?? null,
    trixArtworkPrinted: market?.artworks?.printed ?? null,
    trixArtworkSupply: market?.artworks?.printedSupply ?? null,
    trixArtworkCapped: Boolean(market?.artworks?.capped),
    trixAuctionCount: market?.auctions?.active ?? null,
    trixAuctionBidCount: market?.auctions?.withBid ?? null,
    trixTreasurySol: market?.treasury?.balanceSol ?? null,
    trixTreasuryPoints: market?.treasury?.totalPoints ?? null,
    trixActivityCount: market?.activity?.items ?? null,
    trixLeaderboardEntries: market?.leaderboard?.entries ?? null,
    trixRecentMints: market?.recentMints ?? [],
    trixLeaderboard: market?.leaderboard?.rows ?? [],
    trixLeaderboardCap: market?.leaderboard?.capped ?? false,
    trixMarketFingerprint: market?.fingerprint ?? null,
    trixMemeMarketOk: Boolean(meme?.ok),
    trixMemeMarketStale: Boolean(meme?.stale),
    trixMemeMarketCoins: meme?.totalCoins ?? null,
    trixMemeMarketCatalogTotal: meme?.catalogTotal ?? null,
    trixMemeMarketTotalMc: meme?.totalMarketCap ?? null,
    trixMemeMarketTotalVol: null,
    trixMemeMarketTotalLiq: null,
    trixMemeMarketTotalHolders: null,
    trixMemeMarketSnapshotAt: null,
    trixMemeMarketDataUpdatedAt: meme?.dataUpdatedAt ?? null,
    trixMemeMarketTypeCounts: (meme?.coins || []).reduce((counts, coin) => {
      if (coin.type === "Agent" || coin.type === "Token") counts[coin.type] = (counts[coin.type] || 0) + 1;
      return counts;
    }, {}),
    trixMemeMarketFingerprint: meme?.fingerprint ?? null,
    trixFrontpageFeatured: frontpage?.featuredCount ?? null,
    trixFrontpageBoosted: frontpage?.boostedCount ?? null,
    trixFrontpageRecent: frontpage?.recentCount ?? null,
    trixFrontpageBuiltAt: frontpage?.builtAt ?? null,
    trixFrontpageFingerprint: frontpage?.fingerprint ?? null,
    trixTiersCount: tiers?.count ?? null,
    trixTiersFingerprint: tiers?.fingerprint ?? null,
    trixFeeWallet: fee?.feeWallet ?? null,
    trixFeeTreasuryWallet: fee?.treasuryWallet ?? null,
    trixFeeBps: fee?.feeBps ?? null,
    trixFeeConfigFingerprint: fee?.fingerprint ?? null,
    trixBoxesOk: Boolean(boxes?.ok),
    trixBoxesStale: Boolean(boxes?.stale),
    trixBoxesStatus: boxes?.status ?? null,
    trixBoxesCheckedAt: boxes?.checkedAt ?? null,
    trixBoxesLastAttemptAt: boxes?.lastAttemptAt ?? null,
    trixBoxesSourceUrl: boxes?.sourceUrl ?? null,
    trixBoxesShopUrl: boxes?.shopUrl ?? null,
    trixBoxesTopCoins: boxes?.topCoins ?? null,
    trixBoxesBiggestPulls: boxes?.biggestPulls ?? null,
    trixBoxesTopCollectors: boxes?.topCollectors ?? null,
    trixBoxesReason: boxes?.reason ?? null,
    trixBoxesFingerprint: boxes?.fingerprint ?? null,
    trixBoxBoardOk: Boolean(board?.ok),
    trixBoxBoardDataUpdatedAt: board?.dataUpdatedAt ?? null,
    trixBoxBoardCheckedAt: board?.checkedAt ?? null,
    trixBoxBoardRound: board?.round ?? null,
    trixBoxBoardRoundStatus: board?.roundStatus ?? null,
    trixBoxBoardMintedTotal: board?.mintedTotal ?? null,
    trixBoxBoardBoxesLeft: board?.boxesLeft ?? null,
    trixBoxBoardCollectorCount: board?.collectors?.length ?? null,
    trixBoxBoardChainTreasury: board?.chain?.treasury ?? null,
    trixBoxBoardFallbackReason: board?.fallbackReason ?? null,
    trixBoxBoardReason: board?.reason ?? null,
    trixBoxChainOk: Boolean(chain?.ok),
    trixBoxChainEventsSinceLaunch: chain?.eventsSinceLaunch ?? null,
    trixBoxChainNewestAt: chain?.newestAt ?? null,
    trixBoxChainCheckedAt: chain?.checkedAt ?? null,
    trixBoxChainReason: chain?.reason ?? null,
    trixMoneyOk: Boolean(money?.ok),
    trixMoneyRecentTrades: money?.recentTrades ?? null,
    trixMoneyTreasurySol: money?.treasury?.balanceSol ?? null,
    trixMoneyTreasuryOnChain: money?.treasury?.balanceSolOnChain ?? null,
    trixMoneyGeoLeg1Sol: money?.geoffLeg1?.balanceSol ?? null,
    trixMoneyTreasuryPoints: money?.treasury?.totalPoints ?? null,
    trixMoneyPlatformFeeBps: money?.feeSplit?.platformFeeBps ?? null,
    trixMoneyCreatorFeeBps: money?.feeSplit?.creatorFeeBps ?? null,
    trixMoneyLaunchFeeSol: money?.feeSplit?.platformLaunchFeeSol ?? null,
    trixMoneyRecentBuysSol: money?.fees?.recentBuysSol ?? null,
    trixMoneyRecentSellsSol: money?.fees?.recentSellsSol ?? null,
    trixMoneyRecentNetSol: money?.fees?.recentNetSol ?? null,
    trixMoneyTopCoins: money?.fees?.topCoins ?? [],
    trixMoneyMarketVolume24h: null,
    trixMoneyMarketLiquidity: null,
    trixMoneyFingerprint: money?.fingerprint ?? null,
  };
}

export function summarizeCoverage(bySource) {
  const sources = Object.values(bySource);
  return {
    healthySources: sources.filter((s) => s.ok && !s.skipped).length,
    skippedSources: sources.filter((s) => s.skipped).length,
    failedSources: sources.filter((s) => !s.ok && !s.skipped).length,
    partialSources: sources.filter((s) => s.partial).length,
    totalSources: sources.length,
    coverage: sources.map((s) => ({
      source: s.source,
      optional: Boolean(s.optional),
      ok: Boolean(s.ok),
      stale: Boolean(s.stale),
      partial: Boolean(s.partial),
      skipped: Boolean(s.skipped),
      checkedAt: s.checkedAt ?? null,
      lastAttemptAt: s.lastAttemptAt ?? null,
      reason: s.reason || s.error || null,
      ms: s.ms ?? null,
    })),
  };
}

export async function runMinuteSniff({ previous = null } = {}) {
  const takenAt = new Date().toISOString();
  const started = Date.now();
  // Reserve the shared slots for all TRIX stages, including follow-up histories.
  // Stacknet's 18s clocks start now and include this wait, not an extra 18s later.
  const trixRead = Promise.all([...trixAttempts(previous), ...simMinuteAttempts(previous)].map(([source, attempt]) =>
    observeSource(source, attempt, previous?.sources?.[source]),
  ));
  const pond0xRead = Promise.all([
    ["pond0x.stats", sniffPond0xStats()],
    ["pond0x.geoff", sniffPond0xGeoff()],
  ].map(([source, attempt]) =>
    observeSource(source, attempt, previous?.sources?.[source]),
  ));
  const [trix, stacknet, pond0x] = await Promise.all([
    trixRead,
    sniffStacknetMinute({ previous, waitFor: trixRead }),
    pond0xRead,
  ]);
  const sources = {
    ...(previous?.sources || {}),
    ...stacknet.sources,
    ...Object.fromEntries(trix.map((source) => [source.source, source])),
    ...Object.fromEntries(pond0x.map((source) => [source.source, source])),
  };
  return {
    ...(previous || {}),
    id: `snap_${Date.now().toString(36)}`,
    takenAt,
    durationMs: Date.now() - started,
    sources,
    summary: {
      ...(previous?.summary || {}),
      ...stacknet.summary,
      ...summarizeTrix(sources),
      ...summarizeCoverage(sources),
    },
  };
}

export async function sniffStacknetMinute({ previous = null, waitFor = null } = {}) {
  const takenAt = new Date().toISOString();
  const started = Date.now();
  const sources = await Promise.all([
    ["stacknet.health", sniffStacknetHealth({ waitFor })],
    ["stacknet.root", sniffStacknetRoot({ waitFor })],
    ["stacknet.network", sniffStacknetNetwork({ waitFor })],
    ["stacknet.node", sniffStacknetNode({ waitFor })],
    ["stacknet.models", sniffStacknetModels({ waitFor })],
  ].map(([source, attempt]) => observeSource(source, attempt, previous?.sources?.[source])));
  const bySource = Object.fromEntries(sources.map((source) => [source.source, source]));
  return {
    takenAt,
    durationMs: Date.now() - started,
    sources: bySource,
    summary: summarizeStacknet(bySource, takenAt),
  };
}

function summarizeStacknet(bySource, checkedAt = null) {
  const health = bySource["stacknet.health"] ?? {};
  const network = bySource["stacknet.network"] ?? {};
  const fleet = fleetTaxonomy(network.models || []);
  const vramPct =
    isFiniteNumber(network.totalVramGb) &&
    network.totalVramGb > 0 &&
    isFiniteNumber(network.availableVramGb)
      ? Math.round((network.availableVramGb / network.totalVramGb) * 100)
      : null;
  return {
    stacknetCheckedAt: checkedAt,
    stacknetVersion: health.version ?? bySource["stacknet.root"]?.version ?? null,
    stacknetStatus: health.statusText
      ?? (health.reachable === false
        ? `unreachable (${health.httpError || "error"})`
        : null),
    mcpContract: health.remoteMcp?.contract_id ?? null,
    mcpOnHealth: Boolean(health.remoteMcp?.contract_id),
    inFlight: health.inFlight ?? null,
    maxInFlight: health.maxInFlight ?? null,
    taskCount: bySource["stacknet.node"]?.taskCount ?? null,
    nodeId: bySource["stacknet.node"]?.nodeId ?? health.nodeId ?? null,
    nodes: network.availableNodes ?? null,
    totalNodes: network.totalNodes ?? null,
    gpus: network.totalGpus ?? null,
    vramGb: network.totalVramGb ?? null,
    availableVramGb: network.availableVramGb ?? null,
    vramAvailablePct: vramPct,
    averageLoad: network.averageLoad ?? null,
    models: network.totalModels ?? null,
    apiModels: bySource["stacknet.models"]?.count ?? null,
    capabilities: network.capabilities?.length ?? null,
    solPriceUsd:
      network.treasury?.solPriceUsd ?? bySource["solana.price"]?.priceUsd ?? null,
    treasuryAddress: network.treasury?.treasuryAddress ?? null,
    treasuryCluster: network.treasury?.cluster ?? null,
    treasuryStaleSeconds: network.treasury?.staleSeconds ?? null,
    treasuryTotalUsd: network.treasury?.totalUsd ?? null,
    treasuryReceivableUsd: network.treasury?.receivableUsd ?? null,
    treasuryPending: network.treasury?.pendingObligations ?? null,
    treasuryWarnings: network.treasury?.warnings?.length ?? 0,
    metaproofsTotal: network.metaproofs?.total ?? null,
    metaproofsPaperworkUsd: network.metaproofs?.totalPaperworkUsd ?? null,
    metaproofsPaidUsd: network.metaproofs?.paidPaperworkUsd ?? null,
    metaproofsOutstandingUsd: network.metaproofs?.outstandingUsd ?? null,
    fleetBases: fleet.bases,
    fleetLines: fleet.lines,
  };
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
