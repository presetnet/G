import { config } from "../server/config.js";
import { metric } from "@vercel/functions";
import { restoreVoidHistory } from "../server/trix-voids.js";
import { upsertDailyActivity } from "../server/daily-activity.js";
import {
  acquireSharedLock,
  loadSharedBundle,
  normalizeBundle,
  pruneEvents,
  releaseSharedLock,
  saveSharedBundle,
  sharedStoreConfig,
} from "../server/shared-store.js";
import {
  runSniff,
  runMinuteSniff,
} from "../server/sniffer.js";
import { computeTemperature, translate } from "../server/translator.js";
import {
  preserveLastKnownTokenPress,
  preserveTrixHistory,
  publicConfig,
} from "../server/service.js";

function authorized(req) {
  const secret = process.env.CRON_SECRET || process.env.GT_TICK_SECRET || "";
  if (!secret) return false;
  const header = req.headers["authorization"] || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const query = typeof req.query?.secret === "string" ? req.query.secret : "";
  return bearer === secret || query === secret;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (!authorized(req)) {
    res.status(401).json({ error: "Unauthorized tick", config: publicConfig() });
    return;
  }

  const store = sharedStoreConfig();
  if (!store.writable) {
    res.status(503).json({
      error: "Shared store not writable — set GT_GITHUB_TOKEN on Vercel",
      config: publicConfig(),
    });
    return;
  }

  const requestedProfile = typeof req.query?.profile === "string" ? req.query.profile : "";
  const profile = requestedProfile === "full" || requestedProfile === "trix"
    ? requestedProfile
    : new Date().getUTCMinutes() % 15 === 0
      ? "full"
      : "trix";
  let lock = null;
  try {
    lock = store.redis ? await acquireSharedLock("collector") : null;
    if (store.redis && !lock) {
      res.status(202).json({ ok: true, skipped: true, reason: "Collector already running." });
      return;
    }
    const previous = await loadSharedBundle();
    const baseline = restoreVoidHistory(previous.latest, previous.voidLedger);

    let snapshot;
    if (profile === "full") {
      snapshot = preserveTrixHistory(
        previous.latest,
        preserveLastKnownTokenPress(
          previous.latest,
          await runSniff({ previous: baseline }),
        ),
      );
      const docs = snapshot.sources["geoff.docs.surface"];
      const outcome = !docs?.ok ? "error" : docs.pages?.filter(p => p.tools?.length).length === 3 ? "success" : "partial";
      metric("geoff.docs_checks", 1, {outcome});
      if (docs?.ok && Number.isFinite(docs.ms)) metric("geoff.docs_check_ms", docs.ms, {outcome});
    } else {
      snapshot = preserveTrixHistory(
        previous.latest,
        await runMinuteSniff({ previous: baseline }),
      );
    }
    const newEvents = translate(previous.latest, snapshot);
    const events = pruneEvents([...newEvents, ...(previous.events || [])]);
    const dailyActivity = upsertDailyActivity(previous.dailyActivity || [], newEvents, {
      heatmapDays: config.heatmapDays,
    });
    const temperature = computeTemperature(events, snapshot);
    const saved = await saveSharedBundle(
      normalizeBundle({
        latest: snapshot,
        voidLedger: previous.voidLedger,
        events,
        historicalEvents: previous.historicalEvents,
        dailyActivity,
        state: {
          startedAt: previous.state?.startedAt || new Date().toISOString(),
          lastPollAt: profile === "full" ? snapshot.takenAt : previous.state?.lastPollAt || null,
          lastTrixPollAt: snapshot.sources?.["trix.geoff"]?.checkedAt || previous.state?.lastTrixPollAt || null,
          lastStacknetPollAt: snapshot.summary?.stacknetCheckedAt || null,
          lastError: null,
          pollCount: (previous.state?.pollCount || 0) + 1,
          temperature: temperature.value,
        },
      }),
      {
        message: `vercel ${profile} tick · ${newEvents.length} new · temp ${temperature.value}`,
        mirrorGithub: profile === "full",
      },
    );

    res.status(200).json({
      ok: true,
      profile,
      changed: true,
      newEvents: newEvents.length,
      events: saved.events.length,
      temperature: temperature.value,
      updatedAt: saved.updatedAt,
      config: publicConfig(),
    });
  } catch (error) {
    res.status(500).json({ error: error.message, config: publicConfig() });
  } finally {
    await releaseSharedLock(lock).catch(() => {});
  }
}
