#!/usr/bin/env node
/**
 * Proactive Omni Model Tester for Claude Code
 *
 * Claude counterpart of pi-omni-model-tester.mjs. Claude Code's /model list is
 * populated by gateway model discovery (CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY),
 * which fetches OmniRoute's /v1/models catalog and caches it at
 * ~/.claude/cache/gateway-models.json. This script actively queries each listed
 * model via the OmniRoute /v1/messages API to verify it works, then removes the
 * broken ones from the cached list (and keeps a denylist so re-runs stay stable).
 *
 * By default the denylist is ALSO pushed to the OmniRoute source, so a later
 * Claude launch re-fetches a clean catalog instead of re-advertising pruned
 * models. Two per-model levers are written straight to the gateway's SQLite DB
 * (WAL, safe to write alongside the running server):
 *   - ccDiscoveryAliases gate `model:<catalog-id>` = "off"  → drops the
 *     `claude/<catalog-id>` mirror that Claude discovery surfaces.
 *   - modelCompatOverrides entry `{id: <unprefixed>, isHidden: true}` under the
 *     provider key → drops the bare `<prefix>/<model>` entry.
 * A recovered (unbanned) model is unhidden again so the source mirrors the
 * denylist exactly.
 *
 * Usage:
 *   node claude-omni-model-tester.mjs --dry-run          # preview only (incl. source sync)
 *   node claude-omni-model-tester.mjs                    # apply (auto-backup + source sync)
 *   node claude-omni-model-tester.mjs --no-source        # cache-prune only, no OmniRoute writes
 *   node claude-omni-model-tester.mjs --min-success 1    # require at least 1 successful response
 *   node claude-omni-model-tester.mjs --timeout 10000    # custom timeout in ms
 *   node claude-omni-model-tester.mjs --attempts 3       # max attempts per model before judging
 *   node claude-omni-model-tester.mjs --unban <model-id> # allow a model back (and unhide it)
 *
 * A model is only denylisted when it fails every attempt with a model-level
 * error (not supported / not found / blocked / missing CLI). Transient 429
 * rate limits, 5xx upstream errors, and timeouts are never treated as a dead
 * model. Denylisted models are re-tested every run and unbanned automatically
 * once they pass, so a recovered model never stays blocked.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const HOME = os.homedir();
const CLAUDE_HOME = process.env.CLAUDE_HOME || path.join(HOME, ".claude");
const GATEWAY_JSON = path.join(CLAUDE_HOME, "cache", "gateway-models.json");
const DENYLIST_JSON = path.join(CLAUDE_HOME, "omniroute-denylist.json");
const SETTINGS_JSON = path.join(CLAUDE_HOME, "settings.json");

const DEFAULT_BASE_URL = "http://127.0.0.1:20128";
const DEFAULT_TIMEOUT = 15000;
const TEST_MESSAGE = "Hi";

// OmniRoute's SQLite store. The running server keeps this open in WAL mode, so
// writing alongside it from this script is safe; OMNIROUTE_DB overrides for a
// non-default install layout.
const OMNIROUTE_DB = process.env.OMNIROUTE_DB || path.join(HOME, ".omniroute", "storage.sqlite");
// ccDiscoveryAliases gates the `claude/…` mirrors Claude discovery surfaces.
const CC_ALIAS_NS = "ccDiscoveryAliases";
// modelCompatOverrides holds the dashboard eye-toggle `isHidden` flags.
const COMPAT_NS = "modelCompatOverrides";
const CC_PREFIX = "claude/";
// The catalog response is cached by the gateway (default 60s TTL), so after
// source writes the script polls that long before declaring a model clear.
const CATALOG_POLL_MS = 75_000;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run") || args.includes("-n");
const noSource = args.includes("--no-source");
const unbanIds = (() => {
  const i = args.indexOf("--unban");
  return i >= 0 ? args.slice(i + 1).filter((a) => !a.startsWith("--")) : [];
})();
const minSuccess = (() => {
  const i = args.indexOf("--min-success");
  const v = i >= 0 ? parseInt(args[i + 1], 10) : NaN;
  return Number.isFinite(v) && v >= 0 ? v : 1;
})();
const timeoutMs = (() => {
  const i = args.indexOf("--timeout");
  const v = i >= 0 ? parseInt(args[i + 1], 10) : NaN;
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TIMEOUT;
})();
// How many attempts each model gets before it may be judged broken. The
// min-success flag is honored as "pass once you have this many successes",
// so a single transient failure can no longer condemn a healthy model.
const maxAttempts = (() => {
  const i = args.indexOf("--attempts");
  const v = i >= 0 ? parseInt(args[i + 1], 10) : NaN;
  return Number.isFinite(v) && v > 0 ? v : 3;
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── source sync: hide/unhide denylisted models at the OmniRoute source ────
// Two levers remove a model from the /v1/models catalog Claude discovery lists:
//   - a ccDiscoveryAliases gate `model:<catalog-id>` = "off" drops the `claude/…`
//     mirror (the mirror is what Claude Code's discovery surfaces for every
//     non-Claude model).
//   - a modelCompatOverrides entry `{id: <unprefixed>, isHidden: true}` under the
//     provider key drops the bare `<prefix>/<model>` entry itself.
// Both are required because a compat-hidden bare model would still get a fresh
// mirror unless the gate also suppresses it.

/** Strip the `claude/` mirror prefix; bare ids pass through unchanged. */
function stripCcPrefix(id) {
  return id.startsWith(CC_PREFIX) ? id.slice(CC_PREFIX.length) : id;
}

/** Gate key for a base catalog id. Combo-owned entries gate under the synthetic
 *  "combo" provider key (mirrors buildCcAliasPredicate's own split), everything
 *  else gates under its bare id. */
function gateKeyFor(base, entry) {
  return `model:${entry?.owned_by === "combo" ? `combo/${base}` : base}`;
}

/** Fetch the live /v1/models catalog. The endpoint is public (no auth). */
async function fetchCatalog() {
  const res = await fetch(`${omniBaseUrl}/v1/models`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`catalog fetch failed: HTTP ${res.status}`);
  const data = await res.json();
  const arr = data?.data;
  return Array.isArray(arr) ? arr : [];
}

/**
 * Map of unprefixed model-id → provider keys that already carry a compat
 * override row for it. A single-owner entry is the fallback for resolving the
 * provider key of a base that has already disappeared from the live catalog:
 * the compat row that keeps the bare entry hidden is the durable record of
 * which provider owns the model. If the row is ever lost, the base reappears
 * in /v1/models and the catalog lookup takes over again (self-healing).
 */
function readCompatOwners() {
  const owners = new Map();
  const db = new DatabaseSync(OMNIROUTE_DB);
  try {
    const rows = db.prepare("SELECT key, value FROM key_value WHERE namespace = ?").all(COMPAT_NS);
    for (const row of rows) {
      let list = [];
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        continue;
      }
      for (const e of list) {
        if (e && typeof e === "object" && typeof e.id === "string" && e.id) {
          if (!owners.has(e.id)) owners.set(e.id, new Set());
          owners.get(e.id).add(row.key);
        }
      }
    }
  } finally {
    db.close();
  }
  return owners;
}

/** Resolve the provider key for a base no longer visible in the catalog. */
function resolveCompatOwner(base, compatOwners) {
  const unpref = base.split("/").slice(1).join("/");
  if (!unpref) return null;
  const owners = compatOwners.get(unpref);
  return owners && owners.size === 1 ? [...owners][0] : null;
}

/**
 * Derive the full set of source writes from the hide/unhide id lists.
 * Every denied id resolves to a base catalog id (mirror forms lose the
 * `claude/` prefix); mirror and bare forms of the same model converge.
 * `compatOwners` resolves the provider key for bases that are already hidden
 * (absent from `catalog`), so re-runs and --unban keep reconciling compat.
 */
function planSourceSync(denyIds, unhideIds, catalog, compatOwners) {
  const byId = new Map(catalog.map((m) => [m.id, m]));
  const gatesToOff = new Set();
  const gatesToDelete = new Set();
  // providerKey -> modelId -> "hide" | "unhide"
  const compat = new Map();
  const expectedAbsent = new Set();

  const visit = (id, hide) => {
    const base = stripCcPrefix(id);
    const entry = byId.get(base);
    const gateKey = gateKeyFor(base, entry);
    if (hide) {
      gatesToOff.add(gateKey);
      // The mirror is claude/<base> for providers and claude/combo/<base> for
      // combos; base already carries the `combo/` prefix for combo mirrors, so
      // `claude/${base}` covers both.
      expectedAbsent.add(base);
      expectedAbsent.add(`claude/${base}`);
    } else {
      gatesToDelete.add(gateKey);
    }
    // Provider key comes from the live catalog while the base is still visible,
    // otherwise from the existing compat rows (single-owner unpref match).
    const providerKey =
      entry && entry.owned_by && entry.owned_by !== "combo"
        ? entry.owned_by
        : resolveCompatOwner(base, compatOwners);
    if (providerKey) {
      const unpref = base.split("/").slice(1).join("/");
      if (!unpref) return;
      if (!compat.has(providerKey)) compat.set(providerKey, new Map());
      compat.get(providerKey).set(unpref, hide ? "hide" : "unhide");
    }
  };

  for (const id of denyIds) visit(id, true);
  for (const id of unhideIds) visit(id, false);

  return {
    gatesToOff: [...gatesToOff].sort(),
    gatesToDelete: [...gatesToDelete].sort(),
    compat,
    expectedAbsent: [...expectedAbsent].sort(),
  };
}

/** Merge a hide/unhide for one model into a compat-override list, preserving
 *  every other entry and every other flag on the same model. */
function mergeCompatEntry(list, modelId, hide) {
  const idx = list.findIndex((e) => e && typeof e === "object" && e.id === modelId);
  let entry = idx >= 0 ? { ...list[idx] } : { id: modelId };
  if (hide) entry.isHidden = true;
  else delete entry.isHidden;
  const hasFlags = Object.keys(entry).some((k) => k !== "id");
  const next = list.filter((e) => !(e && typeof e === "object" && e.id === modelId));
  if (hasFlags) next.push(entry);
  return next;
}

/** Apply the planned gates + compat writes to OmniRoute's SQLite store. */
function writeSourceChanges(plan) {
  const db = new DatabaseSync(OMNIROUTE_DB);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("BEGIN");
    const upsert = db.prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)"
    );
    const del = db.prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?");
    for (const k of plan.gatesToOff) upsert.run(CC_ALIAS_NS, k, "off");
    for (const k of plan.gatesToDelete) del.run(CC_ALIAS_NS, k);
    const getCompat = db.prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?");
    for (const [providerKey, modelMap] of plan.compat) {
      let list = [];
      const row = getCompat.get(COMPAT_NS, providerKey);
      if (row && row.value) {
        try {
          const parsed = JSON.parse(row.value);
          if (Array.isArray(parsed)) list = parsed;
        } catch {
          /* unparseable row — replace with the merged list */
        }
      }
      for (const [modelId, action] of modelMap) {
        list = mergeCompatEntry(list, modelId, action === "hide");
      }
      if (list.length === 0) del.run(COMPAT_NS, providerKey);
      else upsert.run(COMPAT_NS, providerKey, JSON.stringify(list));
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw err;
  } finally {
    db.close();
  }
}

/** Poll /v1/models until the planned-absent ids are gone (catalog TTL ~60s). */
async function verifyCatalogAbsent(plan) {
  const absentSet = new Set(plan.expectedAbsent);
  const deadline = Date.now() + CATALOG_POLL_MS;
  let remaining = [];
  while (Date.now() < deadline) {
    const fresh = await fetchCatalog();
    remaining = fresh.filter((m) => absentSet.has(m.id)).map((m) => m.id);
    if (remaining.length === 0) return [];
    await sleep(5_000);
  }
  return remaining;
}

// Only a failure that is specific to the model (or its route) should ban it.
// Rate limits (429/408/425), upstream 5xx, timeouts, and network errors are
// transient gateway conditions, not evidence a model is dead — a healthy model
// behind a throttled provider would otherwise get banned for no reason.
const DEFINITIVE_MSG =
  /not supported|not found|unsupported|unknown model|does not exist|not available|blocked|not installed|cli not found|doesn'?t exist|no such model/i;
function isDefinitiveFailure(code, msg) {
  if (msg && DEFINITIVE_MSG.test(msg)) return true; // strong model/env-level signal
  if (code === 0) return false; // network error / timeout → transient
  const s = String(code);
  if (/^4(29|08|25)/.test(s)) return false; // rate limit / timeout-ish → transient
  if (/^5/.test(s)) return false; // upstream error → transient
  return /^4/.test(s); // other 4xx → model-level rejection
}

async function probeModel(modelId) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${omniBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${omniApiKey}`,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: modelId,
        max_tokens: 10,
        messages: [{ role: "user", content: TEST_MESSAGE }],
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (res.ok) return { ok: true, httpStatus: res.status, error: "" };
    const errData = await res.json().catch(() => ({}));
    return { ok: false, httpStatus: res.status, error: errData.error?.message || `HTTP ${res.status}` };
  } catch (err) {
    clearTimeout(timeoutId);
    let error;
    if (err.name === "AbortError" || err.code === "ETIMEDOUT") error = `Timeout after ${timeoutMs}ms`;
    else if (err.code === "ECONNREFUSED") error = "Connection refused - is OmniRoute running?";
    else error = err.message || String(err);
    return { ok: false, httpStatus: 0, error };
  }
}

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(p, data) {
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
}

// ── settings: base URL, auth token, and active models to protect ─────────
const settings = readJson(SETTINGS_JSON, {});
const env = settings.env || {};
const omniBaseUrl = (env.ANTHROPIC_BASE_URL || DEFAULT_BASE_URL).replace(/\/v1$/, "");
const omniApiKey = env.ANTHROPIC_AUTH_TOKEN || "sk-4a5d6e73de7dbe86-ab7dfb-0679c40b";
// Models currently in use are never removed, mirroring the pi script's
// "skip the default model" guard.
const activeModelIds = new Set(
  [settings.model, env.ANTHROPIC_MODEL, env.ANTHROPIC_SMALL_FAST_MODEL].filter(Boolean)
);

// ── denylist ─────────────────────────────────────────────────────────────
let denied = readJson(DENYLIST_JSON, []);
if (!Array.isArray(denied)) denied = [];
if (unbanIds.length) {
  denied = denied.filter((id) => !unbanIds.includes(id));
  console.log(`Unbanned: ${unbanIds.join(", ")}`);
  if (!dryRun) writeJson(DENYLIST_JSON, [...new Set(denied)].sort());
}

// ── gateway cache (Claude's /model list) ─────────────────────────────────
const gateway = readJson(GATEWAY_JSON, null);
const models = Array.isArray(gateway?.models) ? gateway.models : null;
if (!models) {
  console.error(`No models array in ${GATEWAY_JSON} (gateway model discovery cache). Nothing to do.`);
  process.exit(1);
}

console.log(
  `Testing ${models.length} models against ${omniBaseUrl}/v1/messages (timeout: ${timeoutMs}ms, min-success: ${minSuccess}, attempts: ${maxAttempts})`
);

// ── test each model ──────────────────────────────────────────────────────
// Every model is tested, including denylisted ones, so a model that recovers
// is removed from the denylist automatically (a denylist entry is a hint that
// a model was broken, not an eternal truth about it).
const results = [];
for (const model of models) {
  const modelId = model.id;
  const modelName = model.name;

  if (activeModelIds.has(modelId)) {
    console.log(`  ⏭  ${modelId} (active model, skipping)`);
    results.push({ id: modelId, name: modelName, status: "skipped (active)", success: true, wasDenied: denied.includes(modelId) });
    continue;
  }

  let successes = 0;
  const failures = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const r = await probeModel(modelId);
    if (r.ok) {
      successes++;
      if (successes >= minSuccess) break;
    } else {
      failures.push(r);
    }
    if (attempt < maxAttempts) await sleep(500);
  }

  const passed = successes >= minSuccess;
  const definitive = !passed && failures.some((f) => isDefinitiveFailure(f.httpStatus, f.error));
  const lastErr = failures[failures.length - 1]?.error || "";
  const lastCode = failures[failures.length - 1]?.httpStatus || 0;

  let status;
  if (passed) status = "✅ PASS";
  else if (definitive) status = `❌ DEAD (${lastCode || "error"})`;
  else status = `⚠️  TRANSIENT (${lastCode || "error"})`;
  console.log(`  ${status}  ${modelId}  ${passed ? "" : `→ ${lastErr}`}${passed && denied.includes(modelId) ? "  (was denylisted — now unbanned)" : ""}`);
  results.push({
    id: modelId, name: modelName, status, success: passed, wasDenied: denied.includes(modelId),
    definitive,
  });
}

// ── summary ──────────────────────────────────────────────────────────────
const passed = results.filter((r) => r.success).length;
const dead = results.filter((r) => r.status.startsWith("❌")).length;
const transient = results.filter((r) => r.status.startsWith("⚠️")).length;
const skipped = results.filter((r) => r.status === "skipped (active)").length;

console.log(`\nResults: ${passed} passed, ${dead} dead, ${transient} transient, ${skipped} skipped (active)`);

// Denylist = existing entries that are still definitively dead ∪ newly dead.
// Models that now pass are dropped from the denylist. Transient-only failures
// never touch the denylist: a throttled provider must not ban a healthy model.
const deniedSet = new Set(denied);
for (const r of results) {
  if (r.success) deniedSet.delete(r.id); // recovered → unban
  else if (r.definitive) deniedSet.add(r.id); // dead → ban / keep banned
  // else: transient → leave denylist state unchanged
}

const unbanned = denied.filter((id) => !deniedSet.has(id));
const newlyBanned = results.filter((r) => r.definitive && !denied.includes(r.id)).map((r) => r.id);

if (newlyBanned.length === 0 && unbanned.length === 0 && denied.length === 0) {
  console.log("\nNo broken models found. Nothing to remove.");
  process.exit(0);
}

const keptModels = models.filter((m) => !deniedSet.has(m.id));
const removedCount = models.length - keptModels.length;

console.log(`\nDenylist ${denied.length} → ${deniedSet.size}`);
if (newlyBanned.length) console.log(`  Newly dead: ${newlyBanned.join(", ")}`);
if (unbanned.length) console.log(`  Recovered (unbanned): ${unbanned.join(", ")}`);
console.log(`  Catalog after prune: ${models.length} → ${keptModels.length}`);

// ── source sync plan ─────────────────────────────────────────────────────
// Push the final denylist to the OmniRoute source so a later Claude restart
// re-fetches a clean catalog instead of re-advertising pruned models. Models
// currently in use are never hidden; unbanned or --unban'd models are re-shown.
const hideSet = [...deniedSet].filter((id) => !activeModelIds.has(id));
const unhideList = [...new Set([...unbanned, ...unbanIds])];
let sourcePlan = null;
if (!noSource) {
  try {
    const catalog = await fetchCatalog();
    const compatOwners = readCompatOwners();
    sourcePlan = planSourceSync(hideSet, unhideList, catalog, compatOwners);
    const compatCount = [...sourcePlan.compat.values()].reduce((n, m) => n + m.size, 0);
    const compatHide = [...sourcePlan.compat.values()].reduce(
      (n, m) => n + [...m.values()].filter((a) => a === "hide").length,
      0
    );
    const compatUnhide = compatCount - compatHide;
    console.log(
      `\nSource sync (${omniBaseUrl}): ${sourcePlan.gatesToOff.length} mirror(s) to hide, ` +
        `${sourcePlan.gatesToDelete.length} mirror(s) to restore, ` +
        `${compatHide} catalog entry(ies) to hide, ${compatUnhide} to restore`
    );
  } catch (err) {
    console.warn(`\nSource sync unavailable (continuing with cache prune): ${err.message}`);
  }
}

if (dryRun) {
  if (sourcePlan) {
    console.log("\nSource sync preview (not applied in dry run):");
    if (sourcePlan.gatesToOff.length) {
      console.log(`  Hide mirrors (${sourcePlan.gatesToOff.length}):`);
      for (const k of sourcePlan.gatesToOff) console.log(`    ${CC_ALIAS_NS}  ${k} = off`);
    }
    if (sourcePlan.gatesToDelete.length) {
      console.log(`  Restore mirrors (${sourcePlan.gatesToDelete.length}):`);
      for (const k of sourcePlan.gatesToDelete) console.log(`    ${CC_ALIAS_NS}  ${k} (remove)`);
    }
    for (const [providerKey, modelMap] of sourcePlan.compat) {
      for (const [modelId, action] of modelMap) {
        console.log(`    ${COMPAT_NS}  ${providerKey}  ${modelId}  → ${action}`);
      }
    }
  }
  console.log("\nDry run — no changes. Re-run without --dry-run to apply.");
  process.exit(0);
}

// ── backup + write ───────────────────────────────────────────────────────
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backup = `${GATEWAY_JSON}.bak-${stamp}`;
fs.copyFileSync(GATEWAY_JSON, backup);

gateway.models = keptModels;
writeJson(GATEWAY_JSON, gateway);
writeJson(DENYLIST_JSON, [...deniedSet].sort());

console.log(`\nRemoved ${removedCount} model(s) → ${GATEWAY_JSON} (${keptModels.length} remain)`);
console.log(`Backup: ${backup}`);
console.log(`Denylist (${[...deniedSet].length} ids): ${DENYLIST_JSON}`);

// ── apply source sync + verify ───────────────────────────────────────────
if (sourcePlan) {
  try {
    writeSourceChanges(sourcePlan);
    const compatCount = [...sourcePlan.compat.values()].reduce((n, m) => n + m.size, 0);
    console.log(
      `\nSource sync applied → ${OMNIROUTE_DB}\n  gates: ${sourcePlan.gatesToOff.length} hidden, ` +
        `${sourcePlan.gatesToDelete.length} restored; compat: ${compatCount} updated`
    );
    console.log("  Verifying /v1/models (catalog TTL ~60s)…");
    const remaining = await verifyCatalogAbsent(sourcePlan);
    if (remaining.length === 0) {
      console.log("  Verified: none of the denylisted models are advertised anymore.");
    } else {
      console.warn(
        `  ⚠  Still advertised after ${Math.round(CATALOG_POLL_MS / 1000)}s: ${remaining.join(", ")}`
      );
      console.warn("     Re-run after the catalog cache expires to re-check.");
    }
  } catch (err) {
    console.warn(`\nSource sync failed: ${err.message}`);
    console.warn("Cache prune still applied; re-run with --no-source to skip source writes.");
  }
} else if (noSource) {
  console.log("\n--no-source: OmniRoute untouched (cache prune only).");
}
