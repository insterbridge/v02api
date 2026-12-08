// OpenAI-compatible HTTP surface in front of v0.app's anonymous chat endpoint.

import { readFileSync } from "node:fs";
import {
  V0Client,
  V0Error,
  QuotaError,
  mintSession,
  sessionFromCookieString,
  getRateLimit,
  DEFAULT_MODEL,
} from "./v0.js";
import { loadCatalog, toOpenAiModels, withV0Models } from "./catalog.js";
import {
  ConversationStore,
  buildPrompt,
  completion,
  completionId,
  modelList,
  openaiError,
  resolveModel,
  streamChunk,
} from "./openai.js";

const PORT = Number(process.env.PORT ?? 8787);
const API_KEY = process.env.V02API_KEY ?? null;
const DUMP_ROWS = process.env.V0_DUMP_ROWS === "1";
const IS_HUMAN = process.env.V0_IS_HUMAN ?? null;
const SESSION_COUNT = Number(process.env.V0_SESSIONS ?? 1);

const conversations = new ConversationStore();

function loadCookieStrings() {
  const out = [];
  const inline = process.env.V0_COOKIES;
  if (inline) {
    for (const part of inline.split("||")) {
      if (part.trim()) out.push(part.trim());
    }
  }
  const file = process.env.V0_COOKIE_FILE;
  if (file) {
    const raw = readFileSync(file, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      // Netscape cookies.txt: domain \t flag \t path \t secure \t expiry \t name \t value
      const cols = trimmed.split("\t");
      if (cols.length >= 7) out.push(`${cols[5]}=${cols[6]}`);
      else if (trimmed.includes("=")) out.push(trimmed);
    }
  }
  return out;
}

const sessions = loadCookieStrings().map(sessionFromCookieString);
const client = new V0Client({ sessions, dumpRows: DUMP_ROWS });

async function ensureSessions() {
  if (client.available.length > 0) return;
  for (let i = 0; i < SESSION_COUNT; i++) {
    try {
      const session = await mintSession();
      client.sessions.push(session);
    } catch (err) {
      console.error("failed to mint anon session:", err.message);
    }
  }
}

function authorized(req) {
  if (!API_KEY) return true;
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return token === API_KEY;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(err) {
  if (err instanceof QuotaError) {
    return json(
      openaiError(err.message, {
        type: "rate_limit_error",
        code: "v0_quota_exhausted",
      }),
      429,
    );
  }
  if (err instanceof V0Error) {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
    return json(openaiError(err.message, { type: "upstream_error", code: err.code ?? null }), status);
  }
  return json(openaiError(err?.message ?? "internal error"), 500);
}

async function handleChat(req) {
  let payload;
  try {
    payload = await req.json();
  } catch {
    return json(openaiError("invalid JSON body", { type: "invalid_request_error" }), 400);
  }
  if (!payload || !Array.isArray(payload.messages) || payload.messages.length === 0) {
    return json(openaiError("messages must be a non-empty array", { type: "invalid_request_error" }), 400);
  }

  const model = resolveModel(payload.model);
  const stream = payload.stream === true;
  const key = conversations.key(model, payload.messages);
  const prior = conversations.get(key);
  const prompt = buildPrompt(payload.messages, { hasContinuity: Boolean(prior) });

  const chatId = prior?.chatId ?? crypto.randomUUID();
  const parentId = prior?.parentId ?? null;
  const isNew = !prior;
  const isHuman = req.headers.get("x-v0-is-human") ?? IS_HUMAN;

  await ensureSessions();

  const id = completionId();
  const created = Math.floor(Date.now() / 1000);

  if (!stream) {
    const result = await client.send({ prompt, model, chatId, parentId, isNew, isHuman, signal: req.signal });
    conversations.set(key, { chatId: result.chatId, parentId: result.parentId });
    return json(completion({ id, model, created, text: result.text, meta: result.meta }));
  }

  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      const send = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      let finished = false;
      try {
        send(streamChunk({ id, model, created, delta: { role: "assistant" } }));
        const result = await client.send({
          prompt,
          model,
          chatId,
          parentId,
          isNew,
          isHuman,
          signal: req.signal,
          onText: (chunk) => {
            if (chunk) send(streamChunk({ id, model, created, delta: { content: chunk } }));
          },
        });
        conversations.set(key, { chatId: result.chatId, parentId: result.parentId });
        send(streamChunk({ id, model, created, delta: {}, finishReason: "stop" }));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        finished = true;
      } catch (err) {
        const body = err instanceof QuotaError
          ? openaiError(err.message, { type: "rate_limit_error", code: "v0_quota_exhausted" })
          : openaiError(err?.message ?? "upstream error", { type: "upstream_error" });
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(body)}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } finally {
        if (!finished) {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        } else {
          controller.close();
        }
      }
    },
    cancel() {
      /* client disconnected; req.signal aborts the upstream fetch */
    },
  });

  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

async function handleHealth() {
  const info = [];
  for (const session of client.sessions) {
    info.push({
      anonId: session.anonId,
      exhausted: session.exhausted,
      uses: session.uses,
      lastError: session.lastError,
      rateLimit: session.exhausted ? null : await getRateLimit(session).catch(() => null),
    });
  }
  return json({
    ok: client.available.length > 0,
    model: DEFAULT_MODEL,
    sessions: info,
  });
}

const server = Bun.serve({
  port: PORT,
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      return handleHealth();
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      if (!authorized(req)) return json(openaiError("invalid api key", { type: "invalid_request_error" }), 401);
      const catalog = await loadCatalog();
      return json(modelList(toOpenAiModels(withV0Models(catalog))));
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      if (!authorized(req)) return json(openaiError("invalid api key", { type: "invalid_request_error" }), 401);
      try {
        return await handleChat(req);
      } catch (err) {
        return errorResponse(err);
      }
    }
    return json(openaiError(`unknown route ${req.method} ${url.pathname}`, { type: "invalid_request_error" }), 404);
  },
});

console.log(`v0 openai-compatible proxy listening on http://localhost:${server.port}`);
console.log(`sessions configured: ${client.sessions.length} (auto-mint on demand: ${SESSION_COUNT})`);
if (client.sessions.length === 0) {
  await ensureSessions();
  console.log(`minted ${client.sessions.length} anon session(s)`);
}
