// v0's model catalog. The web client fetches this on load; it is public.
//   GET https://v0.app/api/v2/internal/gateway-models
// Response: { zeroDataRetentionRequired, restrictToV0Models, categories[], models[] }
// Each model: { id, name, description, ownedBy, released, contextWindow,
//               maxTokens, supportsFast, availableToAdd, reasoningOptions,
//               zdr, noTraining, pricing }

import { readFileSync, writeFileSync } from "node:fs";

export const CATALOG_URL = "https://v0.app/api/v2/internal/gateway-models";
export const V0_MODELS = ["v0-max", "v0-pro", "v0-mini", "v0-max-fast"];

const CACHE_PATH = new URL("../.models-cache.json", import.meta.url).pathname;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let memory = null;

function readCache() {
  try {
    const raw = JSON.parse(readFileSync(CACHE_PATH, "utf8"));
    if (!raw || typeof raw.fetchedAt !== "number" || !Array.isArray(raw.models)) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeCache(models) {
  try {
    writeFileSync(CACHE_PATH, JSON.stringify({ fetchedAt: Date.now(), models }), "utf8");
  } catch {
    /* cache is best effort */
  }
}

function staticModels() {
  return V0_MODELS.map((id) => ({ id, name: id, ownedBy: "v0", released: 0 }));
}

/**
 * Load the catalog: memory -> fresh disk cache -> network -> stale cache -> v0 only.
 * Never throws; a model list is always returned.
 */
export async function loadCatalog({ fetchImpl = fetch, force = false } = {}) {
  if (memory && !force) return memory;

  const cached = readCache();
  if (cached && !force && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    memory = cached.models;
    return memory;
  }

  try {
    const res = await fetchImpl(CATALOG_URL, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`catalog ${res.status}`);
    const data = await res.json();
    const models = Array.isArray(data.models) && data.models.length > 0
      ? data.models.map((m) => ({
          id: m.id,
          name: m.name ?? m.id,
          ownedBy: m.ownedBy ?? "v0",
          released: m.released ?? 0,
          contextWindow: m.contextWindow ?? null,
          maxTokens: m.maxTokens ?? null,
          supportsFast: Boolean(m.supportsFast),
          reasoningOptions: Array.isArray(m.reasoningOptions) ? m.reasoningOptions : [],
        }))
      : staticModels();
    memory = models;
    writeCache(models);
    return models;
  } catch {
    if (cached) {
      memory = cached.models;
      return memory;
    }
    memory = staticModels();
    return memory;
  }
}

/** Synchronous best-effort view; empty until loadCatalog has run once. */
export function cachedCatalog() {
  return memory ?? readCache()?.models ?? staticModels();
}

export function isGatewayModelId(id) {
  return typeof id === "string" && /^[a-z0-9._-]+\/[a-z0-9._:+-]+$/i.test(id);
}

/** v0's own models first, then the gateway catalog, deduplicated by id. */
export function withV0Models(models) {
  const out = V0_MODELS.map((id) => ({ id, name: id, ownedBy: "v0", released: 0 }));
  const seen = new Set(out.map((m) => m.id));
  for (const m of models) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

export function toOpenAiModels(models) {
  const seen = new Set();
  const out = [];
  for (const m of models) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({
      id: m.id,
      object: "model",
      created: m.released ?? 0,
      owned_by: m.ownedBy ?? "v0",
      name: m.name ?? m.id,
      ...(m.contextWindow ? { context_window: m.contextWindow } : {}),
    });
  }
  return out;
}
