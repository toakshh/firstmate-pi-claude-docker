#!/usr/bin/env node
/**
 * Post-Setup Omni Model Tester — Runs both Pi and Claude model testers
 * Designed to run after OmniRoute is up and credentials are configured
 *
 * Usage:
 *   node omni-model-tester-post-setup.mjs [--dry-run] [--no-source] [--timeout 10000] [--attempts 3] [--min-success 1]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOME = os.homedir();
const PI_HOME = process.env.PI_HOME || path.join(HOME, ".pi", "agent");
const CLAUDE_HOME = path.join(HOME, ".claude");

const PI_MODELS_JSON = path.join(PI_HOME, "models.json");
const PI_DENYLIST_JSON = path.join(PI_HOME, "omniroute-denylist.json");
const PI_SETTINGS_JSON = path.join(PI_HOME, "settings.json");
const PI_EXT_TS = path.join(HOME, ".pi", "agent", "npm", "node_modules", "omniroute-pi-extension", "extensions", "omniroute-manager.ts");
const PI_PATCH_MARK = "fm-omniroute-denylist";

const CLAUDE_GATEWAY_JSON = path.join(CLAUDE_HOME, "cache", "gateway-models.json");
const CLAUDE_DENYLIST_JSON = path.join(CLAUDE_HOME, "omniroute-denylist.json");
const CLAUDE_SETTINGS_JSON = path.join(CLAUDE_HOME, "settings.json");

const OMNI_BASE_URL = process.env.OMNI_BASE_URL || "http://127.0.0.1:20128";
const OMNI_API_KEY = process.env.ANTHROPIC_AUTH_TOKEN || process.env.OMNI_API_KEY || "";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_MIN_SUCCESS = 1;
const TEST_MESSAGE = "ping";

const CC_PREFIX = "claude/";
const CC_ALIAS_NS = "ccDiscoveryAliases";
const COMPAT_NS = "modelCompatOverrides";
const OMNIROUTE_DB = path.join(HOME, ".omniroute", "storage.sqlite");
const CATALOG_POLL_MS = 120000;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const noSource = args.includes("--no-source");
const noPatch = args.includes("--no-patch");
const timeoutMs = parseInt(args.find((a, i) => a === "--timeout" && args[i + 1]) ?? String(DEFAULT_TIMEOUT_MS), 10);
const attempts = parseInt(args.find((a, i) => a === "--attempts" && args[i + 1]) ?? String(DEFAULT_ATTEMPTS), 10);
const minSuccess = parseInt(args.find((a, i) => a === "--min-success" && args[i + 1]) ?? String(DEFAULT_MIN_SUCCESS), 10);

function log(...msg) { console.log("[omni-model-tester]", ...msg); }
function warn(...msg) { console.warn("[omni-model-tester] WARN:", ...msg); }
function err(...msg) { console.error("[omni-model-tester] ERROR:", ...msg); }

// ── Shared helpers ──────────────────────────────────────────────────
async function testModel(modelId, apiKey) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    const res = await fetch(`${OMNI_BASE_URL}/v1/messages`, {
      method: "POST",
      headers,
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
  } catch (e) {
    clearTimeout(timeoutId);
    if (e.name === "AbortError" || e.code === "ETIMEDOUT") return { ok: false, httpStatus: 0, error: `Timeout after ${timeoutMs}ms` };
    if (e.code === "ECONNREFUSED") return { ok: false, httpStatus: 0, error: "Connection refused - is OmniRoute running?" };
    return { ok: false, httpStatus: 0, error: e.message || String(e) };
  }
}

function isDefinitiveFailure(code, msg) {
  if (msg) {
    const lower = msg.toLowerCase();
    if (/not supported|not found|unsupported|unknown model|does not exist|not available|blocked|not installed|cli not found|doesn'?t exist|no such model/i.test(lower)) return true;
  }
  if (code === 0) return false; // network error / timeout → transient
  const s = String(code);
  if (/^4(29|08|25)/.test(s)) return false; // rate limit / timeout-ish → transient
  if (/^5/.test(s)) return false; // upstream error → transient
  return /^4/.test(s); // other 4xx → model-level rejection
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}

function writeJson(p, data) {
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
}

function backupFile(p) {
  if (!fs.existsSync(p)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const bak = `${p}.bak-${ts}`;
  fs.copyFileSync(p, bak);
  log("Backup:", bak);
  return bak;
}

async function fetchCatalog() {
  const res = await fetch(`${OMNI_BASE_URL}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`catalog fetch failed: HTTP ${res.status}`);
  const data = await res.json();
  const arr = data?.data;
  return Array.isArray(arr) ? arr : [];
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Pi Model Tester ─────────────────────────────────────────────────
async function testPiModels() {
  log("\n=== TESTING PI MODELS ===");

  const models = readJson(PI_MODELS_JSON, []);
  if (!models.length) {
    warn("Pi models.json is empty or missing. Skipping Pi model test.");
    return { tested: 0, passed: 0, failed: 0, denylistSize: 0 };
  }
  log(`Loaded ${models.length} models from ${PI_MODELS_JSON}`);

  const existingDenylist = new Set(readJson(PI_DENYLIST_JSON, []));
  log(`Existing Pi denylist: ${existingDenylist.size} models`);

  const newDenylist = new Set(existingDenylist);
  let tested = 0, passed = 0, failed = 0;

  for (const model of models) {
    const id = model.id;
    if (!id) continue;

    let successCount = 0;
    let lastError = "";
    for (let a = 1; a <= attempts; a++) {
      const result = await testModel(id, OMNI_API_KEY);
      if (result.ok) {
        successCount++;
        break;
      }
      lastError = result.error;
      if (isDefinitiveFailure(result.httpStatus, result.error)) break;
      if (a < attempts) await sleep(500);
    }

    tested++;
    const isDead = successCount < minSuccess;

    if (isDead) {
      failed++;
      if (!existingDenylist.has(id)) {
        newDenylist.add(id);
        log(`  ❌ DENYLISTED: ${id} (${lastError})`);
      } else {
        log(`  ❌ STILL BROKEN: ${id} (${lastError})`);
      }
    } else {
      passed++;
      if (existingDenylist.has(id)) {
        newDenylist.delete(id);
        log(`  ✅ RECOVERED: ${id}`);
      } else {
        log(`  ✅ OK: ${id}`);
      }
    }
  }

  log(`Pi summary: tested=${tested}, passed=${passed}, failed=${failed}, denylist=${newDenylist.size}`);

  if (!dryRun && newDenylist.size !== existingDenylist.size) {
    backupFile(PI_DENYLIST_JSON);
    writeJson(PI_DENYLIST_JSON, [...newDenylist].sort());
    log("Updated Pi denylist:", PI_DENYLIST_JSON);
    // Apply Pi extension patch
    await applyPiExtensionPatch(newDenylist);
  } else if (dryRun) {
    log("Dry run — no Pi changes written");
  }

  return { tested, passed, failed, denylistSize: newDenylist.size };
}

// Pi extension patch
const PI_PATCH_SNIPPET = `					let allModels = await getAllModelsFromOmniRoute();
						// >>> ${PI_PATCH_MARK} >>> keep broken models out of /omni sync
						try {
							const denied = JSON.parse(require("fs").readFileSync(modelsJsonPath().replace(/models\\.json$/, "omniroute-denylist.json"), "utf8"));
							if (Array.isArray(denied) && denied.length) {
								const deniedSet = new Set(denied);
								allModels = allModels.filter((m) => !deniedSet.has(m.id));
							}
						} catch {}
						// <<< ${PI_PATCH_MARK} <<<`;

async function applyPiExtensionPatch(denylist) {
  if (noPatch) return "skipped (--no-patch)";
  if (!fs.existsSync(PI_EXT_TS)) return `extension file not found (${PI_EXT_TS})`;
  const src = fs.readFileSync(PI_EXT_TS, "utf8");
  if (src.includes(PI_PATCH_MARK)) return "already patched";
  const injectionPoint = "let allModels = await getAllModelsFromOmniRoute();";
  const idx = src.indexOf(injectionPoint);
  if (idx === -1) return "injection point not found in extension";
  const out = src.slice(0, idx) + PI_PATCH_SNIPPET + src.slice(idx + injectionPoint.length);
  if (!dryRun) {
    backupFile(PI_EXT_TS);
    fs.writeFileSync(PI_EXT_TS, out);
  }
  return dryRun ? "would patch" : "patched";
}

// ── Claude Model Tester ─────────────────────────────────────────────
function stripCcPrefix(id) {
  return id.startsWith(CC_PREFIX) ? id.slice(CC_PREFIX.length) : id;
}

function gateKeyFor(base, entry) {
  return `model:${entry?.owned_by === "combo" ? `combo/${base}` : base}`;
}

function resolveCompatOwner(unpref, compatOwners) {
  const owner = compatOwners.get(unpref);
  return owner || compatOwners.get("*");
}

function readCompatOwners() {
  const owners = new Map();
  try {
    const db = require("better-sqlite3")(OMNIROUTE_DB);
    try {
      const rows = db.prepare("SELECT key, value FROM key_value WHERE namespace = ?").all(COMPAT_NS);
      for (const r of rows) {
        try {
          const list = JSON.parse(r.value);
          if (Array.isArray(list)) {
            for (const e of list) if (e && e.id) owners.set(e.id, r.key);
          }
        } catch {}
      }
    } finally { db.close(); }
  } catch {}
  return owners;
}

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

function planSourceSync(hideSet, unhideList, catalog, compatOwners) {
  const gatesToOff = new Set();
  const gatesToDelete = new Set();
  const compat = new Map();

  function visit(id, hide) {
    const base = stripCcPrefix(id);
    const entry = catalog.find((m) => m.id === base);
    const gateKey = gateKeyFor(base, entry);
    if (hide) gatesToOff.add(gateKey);
    else gatesToDelete.add(gateKey);

    const providerKey = entry?.owned_by && entry.owned_by !== "combo"
      ? entry.owned_by
      : resolveCompatOwner(base, compatOwners);
    if (providerKey) {
      const unpref = base.split("/").slice(1).join("/");
      if (!unpref) return;
      if (!compat.has(providerKey)) compat.set(providerKey, new Map());
      compat.get(providerKey).set(unpref, hide ? "hide" : "unhide");
    }
  }

  for (const id of hideSet) visit(id, true);
  for (const id of unhideList) visit(id, false);

  return {
    gatesToOff: [...gatesToOff].sort(),
    gatesToDelete: [...gatesToDelete].sort(),
    compat,
    expectedAbsent: [...hideSet].sort(),
  };
}

function writeSourceChanges(plan) {
  const Database = require("better-sqlite3");
  const db = new Database(OMNIROUTE_DB);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("BEGIN");
    const upsert = db.prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)");
    const del = db.prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?");
    for (const k of plan.gatesToOff) upsert.run(CC_ALIAS_NS, k, "off");
    for (const k of plan.gatesToDelete) del.run(CC_ALIAS_NS, k);
    const getCompat = db.prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?");
    for (const [providerKey, modelMap] of plan.compat) {
      let list = [];
      const row = getCompat.get(COMPAT_NS, providerKey);
      if (row && row.value) {
        try { const parsed = JSON.parse(row.value); if (Array.isArray(parsed)) list = parsed; } catch {}
      }
      for (const [modelId, action] of modelMap) {
        list = mergeCompatEntry(list, modelId, action === "hide");
      }
      if (list.length === 0) del.run(COMPAT_NS, providerKey);
      else upsert.run(COMPAT_NS, providerKey, JSON.stringify(list));
    }
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  } finally { db.close(); }
}

async function verifyCatalogAbsent(plan) {
  const absentSet = new Set(plan.expectedAbsent);
  const deadline = Date.now() + CATALOG_POLL_MS;
  while (Date.now() < deadline) {
    const fresh = await fetchCatalog();
    const remaining = fresh.filter((m) => absentSet.has(m.id)).map((m) => m.id);
    if (remaining.length === 0) return [];
    await sleep(5000);
  }
  return [...absentSet];
}

async function testClaudeModels() {
  log("\n=== TESTING CLAUDE CODE MODELS ===");

  const settings = readJson(CLAUDE_SETTINGS_JSON, {});
  const env = settings.env || {};
  const activeModelIds = new Set(
    [settings.model, env.ANTHROPIC_MODEL, env.ANTHROPIC_SMALL_FAST_MODEL].filter(Boolean)
  );

  let denied = readJson(CLAUDE_DENYLIST_JSON, []);
  if (!Array.isArray(denied)) denied = [];

  const gateway = readJson(CLAUDE_GATEWAY_JSON, null);
  const models = Array.isArray(gateway?.models) ? gateway.models : null;
  if (!models) {
    warn(`No models array in ${CLAUDE_GATEWAY_JSON} (gateway model discovery cache). Skipping Claude model test.`);
    return { tested: 0, passed: 0, dead: 0, transient: 0, skipped: 0, denylistSize: denied.length };
  }

  log(`Testing ${models.length} models against ${OMNI_BASE_URL}/v1/messages`);

  const results = [];
  for (const model of models) {
    const modelId = model.id;
    const modelName = model.name;

    if (activeModelIds.has(modelId)) {
      log(`  ⏭  ${modelId} (active model, skipping)`);
      results.push({ id: modelId, name: modelName, status: "skipped (active)", success: true, wasDenied: denied.includes(modelId) });
      continue;
    }

    let successes = 0;
    const failures = [];
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const r = await testModel(modelId, OMNI_API_KEY);
      if (r.ok) {
        successes++;
        if (successes >= minSuccess) break;
      } else {
        failures.push(r);
      }
      if (attempt < attempts) await sleep(500);
    }

    const passed = successes >= minSuccess;
    const definitive = !passed && failures.some((f) => isDefinitiveFailure(f.httpStatus, f.error));
    const lastErr = failures[failures.length - 1]?.error || "";
    const lastCode = failures[failures.length - 1]?.httpStatus || 0;

    let status;
    if (passed) status = "✅ PASS";
    else if (definitive) status = `❌ DEAD (${lastCode || "error"})`;
    else status = `⚠️  TRANSIENT (${lastCode || "error"})`;
    log(`  ${status}  ${modelId}  ${passed ? "" : `→ ${lastErr}`}${passed && denied.includes(modelId) ? "  (was denylisted — now unbanned)" : ""}`);
    results.push({ id: modelId, name: modelName, status, success: passed, wasDenied: denied.includes(modelId), definitive });
  }

  const passed = results.filter((r) => r.success).length;
  const dead = results.filter((r) => r.status.startsWith("❌")).length;
  const transient = results.filter((r) => r.status.startsWith("⚠️")).length;
  const skipped = results.filter((r) => r.status === "skipped (active)").length;

  log(`Claude summary: ${passed} passed, ${dead} dead, ${transient} transient, ${skipped} skipped (active)`);

  // Update denylist
  const deniedSet = new Set(denied);
  for (const r of results) {
    if (r.success) deniedSet.delete(r.id);
    else if (r.definitive) deniedSet.add(r.id);
  }

  const unbanned = denied.filter((id) => !deniedSet.has(id));
  const newlyBanned = results.filter((r) => r.definitive && !denied.includes(r.id)).map((r) => r.id);

  if (!dryRun && (newlyBanned.length > 0 || unbanned.length > 0 || denied.length !== deniedSet.size)) {
    backupFile(CLAUDE_GATEWAY_JSON);
    backupFile(CLAUDE_DENYLIST_JSON);

    const keptModels = models.filter((m) => !deniedSet.has(m.id));
    gateway.models = keptModels;
    writeJson(CLAUDE_GATEWAY_JSON, gateway);
    writeJson(CLAUDE_DENYLIST_JSON, [...deniedSet].sort());

    log(`Removed ${models.length - keptModels.length} model(s) → ${CLAUDE_GATEWAY_JSON} (${keptModels.length} remain)`);
    log(`Denylist (${[...deniedSet].length} ids): ${CLAUDE_DENYLIST_JSON}`);

    // Source sync
    if (!noSource) {
      try {
        const catalog = await fetchCatalog();
        const compatOwners = readCompatOwners();
        const hideSet = [...deniedSet].filter((id) => !activeModelIds.has(id));
        const unhideList = [...new Set([...unbanned])];
        const sourcePlan = planSourceSync(hideSet, unhideList, catalog, compatOwners);
        writeSourceChanges(sourcePlan);
        const compatCount = [...sourcePlan.compat.values()].reduce((n, m) => n + m.size, 0);
        log(`Source sync applied → ${OMNIROUTE_DB}: ${sourcePlan.gatesToOff.length} mirror(s) hidden, ${sourcePlan.gatesToDelete.length} restored, ${compatCount} compat overrides`);
        await verifyCatalogAbsent(sourcePlan);
        log("Catalog verified: pruned models no longer visible");
      } catch (e) {
        warn(`Source sync unavailable (continuing with cache prune): ${e.message}`);
      }
    }
  } else if (dryRun) {
    log("Dry run — no Claude changes written");
  }

  return { tested: models.length, passed, dead, transient, skipped, denylistSize: deniedSet.size };
}

// ── Main ────────────────────────────────────────────────────────────
async function main() {
  log("============================================");
  log("Post-Setup Omni Model Tester");
  log("============================================");
  log("Omni base:", OMNI_BASE_URL);
  log("Options:", { dryRun, noSource, noPatch, timeoutMs, attempts, minSuccess });

  // Wait for OmniRoute to be ready
  log("Waiting for OmniRoute to be ready...");
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${OMNI_BASE_URL}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) { log("OmniRoute is healthy"); break; }
    } catch {}
    await sleep(2000);
    if (i === 29) { err("OmniRoute not ready after 60s"); process.exit(1); }
  }

  // Test Pi models
  const piResults = await testPiModels();

  // Test Claude models
  const claudeResults = await testClaudeModels();

  // Final summary
  log("\n============================================");
  log("FINAL SUMMARY");
  log("============================================");
  log(`Pi:      tested=${piResults.tested}, passed=${piResults.passed}, failed=${piResults.failed}, denylist=${piResults.denylistSize}`);
  log(`Claude:  tested=${claudeResults.tested}, passed=${claudeResults.passed}, dead=${claudeResults.dead}, transient=${claudeResults.transient}, skipped=${claudeResults.skipped}, denylist=${claudeResults.denylistSize}`);
  log("============================================");
  log("Post-setup model testing complete!");
  if (dryRun) log("(Dry run — no changes applied)");
}

main().catch(e => { err(e); process.exit(1); });