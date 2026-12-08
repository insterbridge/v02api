// OpenAI <-> v0 translation: prompt building, conversation continuity,
// and chat.completion / chat.completion.chunk shaping.

import { createHash } from "node:crypto";
import { DEFAULT_MODEL, V0_MODELS } from "./v0.js";
import { isGatewayModelId } from "./catalog.js";

const MAX_CONVERSATIONS = 500;

export class ConversationStore {
  constructor(limit = MAX_CONVERSATIONS) {
    this.limit = limit;
    this.map = new Map();
  }

  key(model, messages) {
    const history = messages.slice(0, -1).map((m) => `${m.role}:${contentText(m)}`);
    return createHash("sha256").update(`${model}\n${history.join("\n")}`, "utf8").digest("hex");
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
}

export function contentText(message) {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return "";
}

export function resolveModel(requested) {
  if (!requested) return DEFAULT_MODEL;
  const id = String(requested).trim();
  if (V0_MODELS.includes(id)) return id;
  // AI Gateway ids pass through verbatim: "openai/gpt-6.2-astra".
  if (isGatewayModelId(id)) return id;
  // Accept common aliases and bare suffixes (e.g. "max" -> "v0-max").
  const alias = id.startsWith("v0-") ? id : `v0-${id}`;
  if (V0_MODELS.includes(alias)) return alias;
  return DEFAULT_MODEL;
}

/**
 * Build the single text prompt v0 receives.
 * With continuity the conversation already lives in v0, so only the newest
 * user message is sent. Without it the whole transcript is flattened.
 */
export function buildPrompt(messages, { hasContinuity }) {
  const lastUserIndex = findLastUser(messages);
  if (lastUserIndex < 0) throw new Error("no user message in request");
  const lastText = contentText(messages[lastUserIndex]);
  if (hasContinuity) return lastText;

  const lines = [];
  for (const message of messages.slice(0, lastUserIndex)) {
    const text = contentText(message).trim();
    if (!text) continue;
    const role = message.role === "assistant" ? "Assistant" : message.role === "system" ? "System" : "User";
    lines.push(`${role}: ${text}`);
  }
  if (lines.length === 0) return lastText;
  return `${lines.join("\n\n")}\n\nUser: ${lastText}`;
}

function findLastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return i;
  }
  return -1;
}

export function completionId() {
  return `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function usageFromMeta(meta) {
  const u = meta?.usage;
  if (!u || typeof u !== "object") return null;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const prompt = num(u.input ?? u.prompt_tokens ?? u.promptTokens);
  const completion = num(u.output ?? u.completion_tokens ?? u.completionTokens);
  const total = num(u.total ?? u.totalTokens) || prompt + completion;
  if (prompt === 0 && completion === 0 && total === 0) return null;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

export function streamChunk({ id, model, created, delta, finishReason = null }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

export function completion({ id, model, created, text, meta }) {
  const usage = usageFromMeta(meta);
  const out = {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: meta?.finishReason ? "stop" : "stop",
        logprobs: null,
      },
    ],
  };
  if (usage) out.usage = usage;
  return out;
}

export function modelList(models) {
  const list = Array.isArray(models) && models.length > 0 ? models : V0_MODELS.map((id) => ({ id }));
  return { object: "list", data: list };
}

export function openaiError(message, { type = "api_error", code = null, param = null } = {}) {
  return { error: { message, type, code, param } };
}
