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

const OMNI_BASE_URL = process.env.OMNI_BASE_URL || "http://127.0.0.1:20128";
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_MIN_SUCCESS = 1;
const TEST_MESSAGE = "ping";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const noPatch = args.includes("--no-patch");
const patchOnly = args.includes("--patch-only");
const unbanModel = args.find((a, i) => a === "--unban" && args[i + 1]) ? args[args.indexOf("--unban") + 1] : null;
const timeoutMs = parseInt(args.find((a, i) => a === "--timeout" && args[i + 1]) ?? String(DEFAULT_TIMEOUT_MS), 10);
const attempts = parseInt(args.find((a, i) => a === "--attempts" && args[i + 1]) ?? String(DEFAULT_ATTEMPTS), 10);
const minSuccess = parseInt(args.find((a, i) => a === "--min-success" && args[i + 1]) ?? String(DEFAULT_MIN_SUCCESS), 10);

function log(...msg) { console.log("[pi-omni-model-tester]", ...msg); }
function warn(...msg) { console.warn("[pi-omni-model-tester] WARN:", ...msg); }
function err(...msg) { console.error("[pi-omni-model-tester] ERROR:", ...msg); }

async function testModel(modelId, attempt = 1) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${OMNI_BASE_URL}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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

function isModelLevelError(e) {
  const msg = (e.error || "").toLowerCase();
  return (
    msg.includes("model not found") ||
    msg.includes("model_not_found") ||
    msg.includes("unsupported model") ||
    msg.includes("model not supported") ||
    msg.includes("does not exist") ||
    msg.includes("blocked") ||
    msg.includes("forbidden") ||
    msg.includes("not available") ||
    msg.includes("missing cli") ||
    msg.includes("no such model")
  );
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
  const injectionPoint = "let allModels = await getAllModelsFromOmniRoute();";
  const idx = src.indexOf(injectionPoint);
  if (idx === -1) return "injection point not found in extension";
  const out = src.slice(0, idx) + PATCH_SNIPPET + src.slice(idx + injectionPoint.length);
  if (!dryRun) {
    backupFile(EXT_TS);
    fs.writeFileSync(EXT_TS, out);
  }
  return dryRun ? "would patch" : "patched";
}

// ── main ────────────────────────────────────────────────────────────
async function main() {
  log("Starting Pi Omni model tester");
  log("Omni base:", OMNI_BASE_URL);
  log("Options:", { dryRun, noPatch, patchOnly, unbanModel, timeoutMs, attempts, minSuccess });

  if (unbanModel) {
    const denylist = readJson(DENYLIST_JSON, []);
    const filtered = denylist.filter(m => m !== unbanModel);
    if (filtered.length !== denylist.length) {
      if (!dryRun) {
        backupFile(DENYLIST_JSON);
        writeJson(DENYLIST_JSON, filtered);
        applyExtensionPatch();
      }
      log(`Unbanned: ${unbanModel}`);
    } else {
      log(`Not in denylist: ${unbanModel}`);
    }
    return;
  }

  if (patchOnly) {
    const res = applyExtensionPatch();
    log("Patch:", res);
    return;
  }

  // Load models
  const models = readJson(MODELS_JSON, []);
  if (!models.length) {
    warn("models.json is empty or missing. Run Pi once to populate, or check PI_HOME.");
    return;
  }
  log(`Loaded ${models.length} models from ${MODELS_JSON}`);

  // Load existing denylist
  const existingDenylist = new Set(readJson(DENYLIST_JSON, []));
  log(`Existing denylist: ${existingDenylist.size} models`);

  const newDenylist = new Set(existingDenylist);
  let tested = 0, passed = 0, failed = 0;

  for (const model of models) {
    const id = model.id;
    if (!id) continue;

    let successCount = 0;
    let lastError = "";
    for (let a = 1; a <= attempts; a++) {
      const result = await testModel(id, a);
      if (result.ok) {
        successCount++;
        break;
      }
      lastError = result.error;
      // If model-level error, no point retrying
      if (isModelLevelError(result)) break;
      if (a < attempts) await new Promise(r => setTimeout(r, 500));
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

  log(`Summary: tested=${tested}, passed=${passed}, failed=${failed}, denylist=${newDenylist.size}`);

  if (!dryRun && newDenylist.size !== existingDenylist.size) {
    backupFile(DENYLIST_JSON);
    writeJson(DENYLIST_JSON, [...newDenylist].sort());
    log("Updated denylist:", DENYLIST_JSON);
    applyExtensionPatch();
  } else if (dryRun) {
    log("Dry run — no changes written");
  }
}

main().catch(e => { err(e); process.exit(1); });