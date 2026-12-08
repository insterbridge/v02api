// Upstream client for v0.app's anonymous "free trial" chat endpoint.
//
// Contract (verified against v0.app's own client bundle):
//   POST https://v0.app/chat/api/chat
//   headers: content-type: application/json
//            x-v0-stream-heartbeat: 1
//            x-v0-stream-reconnect: live
//            cookie: anon-id=anon%3A<id>
//   body:    { messageContent: {version:1, parts:[{type:"text", text}], type:"parts"},
//              messageId (32ch), assistantMessageId (32ch), chatId (12ch), isNew,
//              modelConfiguration: {modelId, imageGenerations, thinking,
//                                   thinkingEffort, fast},
//              suggestedActionsEnabled, mcpServers: [], permissionsMode: "auto",
//              chatCreationTime [, parentId on follow-ups] }
//   resp:    newline-delimited JSON rows (see rows.js)

import { createRowReader, createLineSplitter } from "./rows.js";

export const V0_BASE = "https://v0.app";
export const V0_MODELS = ["v0-max", "v0-pro", "v0-mini", "v0-max-fast"];
export const DEFAULT_MODEL = "v0-max";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** v0 ids are 32 chars (messages) / 12 chars (chats) of base62. */
export function randomId(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (let i = 0; i < length; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return out;
}

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

// Error codes observed from the endpoint's own error envelope.
const CODE_SCHEMA = "8";
const CODE_QUOTA = "45";

export class V0Error extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = "V0Error";
    this.status = status;
    this.code = code;
  }
}

export class QuotaError extends V0Error {
  constructor(message, details) {
    super(message, details);
    this.name = "QuotaError";
  }
}

export class Session {
  constructor(cookie) {
    this.cookie = cookie;
    this.exhausted = false;
    this.lastError = null;
    this.uses = 0;
  }

  get anonId() {
    const m = /anon-id=([^;]+)/.exec(this.cookie);
    return m ? decodeURIComponent(m[1]) : null;
  }
}

/**
 * Mint a fresh anonymous session. v0 issues an `anon-id` cookie on the first
 * HTML request; that cookie is what the chat endpoint authenticates with.
 */
export async function mintSession({ fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${V0_BASE}/`, {
    headers: { "user-agent": UA, accept: "text/html" },
    signal,
  });
  const raw = res.headers.getSetCookie?.() ?? [];
  const anon = raw.find((c) => c.startsWith("anon-id="));
  if (!anon) throw new V0Error("v0 did not issue an anon-id cookie");
  const value = anon.split(";")[0];
  return new Session(value);
}

export function sessionFromCookieString(cookie) {
  const trimmed = cookie.trim();
  if (!trimmed) throw new V0Error("empty cookie");
  return new Session(trimmed);
}

/** Remaining anonymous messages for this session's scope (best effort). */
export async function getRateLimit(session, { fetchImpl = fetch, signal } = {}) {
  const scope = session.anonId;
  if (!scope) return null;
  const res = await fetchImpl(`${V0_BASE}/chat/api/rate-limit?scope=${encodeURIComponent(scope)}`, {
    headers: { "user-agent": UA, cookie: session.cookie, accept: "application/json" },
    signal,
  });
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export class V0Client {
  /**
   * @param {object} opts
   * @param {Session[]} opts.sessions
   * @param {Function} [opts.fetchImpl]
   * @param {boolean} [opts.dumpRows] log raw rows (V0_DUMP_ROWS=1)
   */
  constructor({ sessions = [], fetchImpl = fetch, dumpRows = false } = {}) {
    this.sessions = sessions;
    this.fetchImpl = fetchImpl;
    this.dumpRows = dumpRows;
    this.cursor = 0;
  }

  get available() {
    return this.sessions.filter((s) => !s.exhausted);
  }

  nextSession() {
    const live = this.available;
    if (live.length === 0) {
      throw new QuotaError(
        this.sessions.length === 0
          ? "no v0 session available (minting failed)"
          : "all v0 sessions are out of free messages (anonymous limit is 3/day per IP)",
        { status: 429, code: CODE_QUOTA },
      );
    }
    const session = live[this.cursor % live.length];
    this.cursor++;
    return session;
  }

  /**
   * Send one user turn and stream the assistant text.
   * @returns {Promise<{text:string, meta:object, chatId:string, parentId:string|null,
   *                    responseId:string|null, userMessageId:string|null}>}
   */
  async send({
    prompt,
    model = DEFAULT_MODEL,
    chatId = null,
    parentId = null,
    isNew = true,
    conversationKey = null,
    isHuman = null,
    signal,
    onText,
    onMeta,
    onRawRow,
  } = {}) {
    if (typeof prompt !== "string" || prompt.length === 0) {
      throw new V0Error("prompt must be a non-empty string");
    }

    let lastError = null;
    for (let attempt = 0; attempt < this.sessions.length; attempt++) {
      const session = this.nextSession();
      try {
        return await this.#sendWith(session, {
          prompt,
          model,
          chatId,
          parentId,
          isNew,
          conversationKey,
          isHuman,
          signal,
          onText,
          onMeta,
          onRawRow,
        });
      } catch (err) {
        if (err instanceof QuotaError) {
          session.exhausted = true;
          session.lastError = err.message;
          lastError = err;
          continue;
        }
        throw err;
      }
    }
    throw lastError ?? new QuotaError("all v0 sessions are exhausted", { status: 429 });
  }

  async #sendWith(session, { prompt, model, chatId, parentId, isNew, isHuman, signal, onText, onMeta, onRawRow }) {
    const userMessageId = randomId(32);
    const assistantMessageId = randomId(32);
    if (!chatId) chatId = randomId(12);

    // Field-for-field match of the payload v0's own web client sends.
    const body = {
      messageContent: {
        version: 1,
        parts: [{ type: "text", text: prompt }],
        type: "parts",
      },
      messageId: userMessageId,
      assistantMessageId,
      chatId,
      isNew,
      modelConfiguration: {
        modelId: model,
        imageGenerations: false,
        thinking: false,
        thinkingEffort: null,
        fast: model.endsWith("-fast"),
      },
      suggestedActionsEnabled: true,
      mcpServers: [],
      permissionsMode: "auto",
      chatCreationTime: Date.now(),
    };
    if (parentId) body.parentId = parentId;

    const headers = {
      "content-type": "application/json",
      "x-v0-stream-heartbeat": "1",
      "x-v0-stream-reconnect": "live",
      "user-agent": UA,
      origin: V0_BASE,
      referer: `${V0_BASE}/`,
      cookie: session.cookie,
    };
    // v0 gates this endpoint behind a per-page bot attestation. Without one the
    // endpoint answers 400/8; with one minted elsewhere it also answers 400/8
    // (the token is not replayable). Pass-through only.
    if (isHuman) headers["x-is-human"] = isHuman;

    const res = await this.fetchImpl(`${V0_BASE}/chat/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const code = text.trim();
      if (res.status === 401 && code === CODE_QUOTA) {
        throw new QuotaError("v0 free messages exhausted", { status: 429, code });
      }
      if (res.status === 400 && code === CODE_SCHEMA) {
        throw new V0Error("v0 rejected the request body", { status: 400, code });
      }
      throw new V0Error(`v0 upstream error ${res.status}${code ? ` (${code})` : ""}`, {
        status: res.status,
        code,
      });
    }
    if (!res.body) throw new V0Error("v0 returned an empty body", { status: 502 });

    const meta = {
      userMessageId: res.headers.get("x-v0-user-message-id"),
      responseId: res.headers.get("x-v0-response-message-id"),
      modelId: res.headers.get("x-v0-response-model-id"),
      createdAt: res.headers.get("x-v0-response-message-created-at"),
    };
    session.uses++;

    const reader = createRowReader();
    let finalMeta = {};
    const splitter = createLineSplitter((line) => {
      const row = reader.push(line);
      if (!row) return;
      if (this.dumpRows) console.error("[v0 row]", line.slice(0, 2000));
      if (onRawRow) onRawRow(line, row);
      if (row.appended && onText) onText(row.appended, row.text);
      if (row.meta && Object.keys(row.meta).length > 0) {
        finalMeta = row.meta;
        if (onMeta) onMeta(finalMeta);
      }
    });

    for await (const chunk of res.body) {
      if (signal?.aborted) break;
      splitter.push(chunk);
    }
    splitter.flush();

    return {
      text: reader.text,
      meta: finalMeta,
      chatId,
      parentId: meta.responseId ?? null,
      responseId: meta.responseId ?? null,
      userMessageId: meta.userMessageId ?? userMessageId,
      modelId: meta.modelId ?? model,
    };
  }
}
