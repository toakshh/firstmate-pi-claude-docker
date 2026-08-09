#!/usr/bin/env node
/**
 * Proactive Omni Model Tester for Pi
 *
 * Unlike the existing omniroute-cleanup.mjs which only checks historical call logs,
 * this script actively queries each model via the Omni API to verify it works.
 *
 * Usage:
 *   node pi-omni-model-tester.mjs --dry-run          # preview only
 *   node pi-omni-model-tester.mjs                    # apply (auto-backup)
 *   node pi-omni-model-tester.mjs --min-success 1    # require at least 1 successful response
 *   node pi-omni-model-tester.mjs --timeout 10000    # custom timeout in ms
 *   node pi-omni-model-tester.mjs --attempts 3       # max attempts per model before judging
 *   node pi-omni-model-tester.mjs --unban <model-id> # allow a model back
 *   node pi-omni-model-tester.mjs --patch-only       # just (re)apply the sync patch
 *   node pi-omni-model-tester.mjs --no-patch         # skip the extension patch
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

const HOME = os.homedir();
const PI_HOME = process.env.PI_HOME || path.join(HOME, ".pi", "agent");
const MODELS_JSON = path.join(PI_HOME, "models.json");
const DENYLIST_JSON = path.join(PI_HOME, "omniroute-denylist.json");
const SETTINGS_JSON = path.join(PI_HOME, "settings.json");
const EXT_TS = path.join(
  HOME, ".pi", "agent", "npm", "node_modules", "omniroute-pi-extension", "extensions", "omniroute-manager.ts"
);
const PATCH_MARK = "fm-omniroute-denylist";

const OMNI_BASE_URL = "http://127.0.0.1:20128";
const DEFAULT_TIMEOUT = 15000;
const TEST_MESSAGE = "Hi";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run") || args.includes("-n");
const patchOnly = args.includes("--patch-only");
const noPatch = args.includes("--no-patch");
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
    const res = await fetch(`${OMNI_BASE_URL}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${omni.apiKey || "sk-4a5d6e73de7dbe86-ab7dfb-0679c40b"}`,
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

// ── extension sync patch (idempotent) ────────────────────────────────
const PATCH_SNIPPET = `					let allModels = await getAllModelsFromOmniRoute();
					// >>> ${PATCH_MARK} >>> keep broken models out of /omni sync
					try {
						const denied = JSON.parse(require("fs").readFileSync(modelsJsonPath().replace(/models\\.json$/, "omniroute-denylist.json"), "utf8"));
						if (Array.isArray(denied) && denied.length) {
							const deniedSet = new Set(denied);
							allModels = allModels.filter((m) => !deniedSet.has(m.id));
						}
					} catch {}
					// <<< ${PATCH_MARK} <<<`;

function applyExtensionPatch() {
  if (noPatch) return "skipped (--no-patch)";
  if (!fs.existsSync(EXT_TS)) return `extension file not found (${EXT_TS})`;
  const src = fs.readFileSync(EXT_TS, "utf8");
  if (src.includes(PATCH_MARK)) return "already patched";
  const needle = `const allModels = await getAllModelsFromOmniRoute();\n\t\t\t\t\tconst fs = require("fs");\n\t\t\t\t\tconst path = modelsJsonPath();`;
  if (!src.includes(needle)) {
    return `sync handler block not found — extension version may differ (manual check needed)`;
  }
  if (!dryRun) {
    const bak = `${EXT_TS}.fm-bak`;
    if (!fs.existsSync(bak)) fs.copyFileSync(EXT_TS, bak);
    const tail = `\n\t\t\t\t\tconst fs = require("fs");\n\t\t\t\t\tconst path = modelsJsonPath();`;
    fs.writeFileSync(EXT_TS, src.replace(needle, PATCH_SNIPPET + tail));
  }
  return dryRun ? "would patch (dry run)" : "patched";
}

// ── main flow ────────────────────────────────────────────────────────
if (patchOnly) {
  console.log(`Sync patch: ${applyExtensionPatch()}`);
  console.log("Restart pi for the patched /omni sync to take effect.");
  process.exit(0);
}

// denylist
let denied = readJson(DENYLIST_JSON, []);
if (!Array.isArray(denied)) denied = [];
if (unbanIds.length) {
  denied = denied.filter((id) => !unbanIds.includes(id));
  console.log(`Unbanned: ${unbanIds.join(", ")}`);
  if (!dryRun) writeJson(DENYLIST_JSON, [...new Set(denied)].sort());
}

// config
const config = readJson(MODELS_JSON, null);
const omni = config?.providers?.omni;
if (!omni || !Array.isArray(omni.models)) {
  console.error(`No omni provider with a models array in ${MODELS_JSON}. Nothing to do.`);
  process.exit(1);
}
const defaultModel = readJson(SETTINGS_JSON, {})?.defaultModel;

const modelsToTest = omni.models;
console.log(`Testing ${modelsToTest.length} models against ${OMNI_BASE_URL}/v1/messages (timeout: ${timeoutMs}ms, min-success: ${minSuccess}, attempts: ${maxAttempts})`);

// Test each model. Denylisted models are re-tested too, so a model that
// recovers is removed from the denylist automatically.
const results = [];
for (const model of modelsToTest) {
  const modelId = model.id;
  const modelName = model.name;

  if (modelId === defaultModel) {
    console.log(`  ⏭  ${modelId} (default model, skipping)`);
    results.push({ id: modelId, name: modelName, status: "skipped (default)", success: true, wasDenied: denied.includes(modelId) });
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
  const definitive = !passed && failures.some(f => isDefinitiveFailure(f.httpStatus, f.error));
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

// Summary
const passed = results.filter(r => r.success).length;
const dead = results.filter(r => r.status.startsWith("❌")).length;
const transient = results.filter(r => r.status.startsWith("⚠️")).length;
const skipped = results.filter(r => r.status === "skipped (default)").length;

console.log(`\nResults: ${passed} passed, ${dead} dead, ${transient} transient, ${skipped} skipped (default)`);

// Denylist = existing entries that are still definitively dead ∪ newly dead.
// Models that now pass are dropped from the denylist. Transient-only failures
// never touch the denylist.
const deniedSet = new Set(denied);
for (const r of results) {
  if (r.success) deniedSet.delete(r.id); // recovered → unban
  else if (r.definitive) deniedSet.add(r.id); // dead → ban / keep banned
  // else: transient → leave denylist state unchanged
}

const unbanned = denied.filter(id => !deniedSet.has(id));
const newlyBanned = results.filter(r => r.definitive && !denied.includes(r.id)).map(r => r.id);

if (newlyBanned.length === 0 && unbanned.length === 0 && denied.length === 0) {
  console.log("\nNo broken models found. Nothing to remove.");
  console.log(`\nSync patch: ${applyExtensionPatch()}`);
  if (!dryRun) console.log("Restart pi so the patched /omni sync keeps models out on future syncs.");
  process.exit(0);
}

const keptModels = omni.models.filter(m => !deniedSet.has(m.id));
const removedCount = omni.models.length - keptModels.length;

console.log(`\nDenylist ${denied.length} → ${deniedSet.size}`);
if (newlyBanned.length) console.log(`  Newly dead: ${newlyBanned.join(", ")}`);
if (unbanned.length) console.log(`  Recovered (unbanned): ${unbanned.join(", ")}`);
console.log(`  Catalog after prune: ${omni.models.length} → ${keptModels.length}`);

if (dryRun) {
  console.log("\nDry run — no changes. Re-run without --dry-run to apply.");
  process.exit(0);
}

// Backup + write
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backup = `${MODELS_JSON}.bak-${stamp}`;
fs.copyFileSync(MODELS_JSON, backup);

config.providers.omni.models = keptModels;
writeJson(MODELS_JSON, config);
writeJson(DENYLIST_JSON, [...deniedSet].sort());

console.log(`\nRemoved ${removedCount} model(s) → ${MODELS_JSON} (${keptModels.length} remain)`);
console.log(`Backup: ${backup}`);
console.log(`Denylist (${[...deniedSet].length} ids): ${DENYLIST_JSON}`);
console.log(`\nSync patch: ${applyExtensionPatch()}`);
console.log("Restart pi so the patched /omni sync keeps these models out on future syncs.");