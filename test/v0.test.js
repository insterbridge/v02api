import { describe, expect, test } from "bun:test";
import { create } from "jsondiffpatch";
import { V0Client, V0Error, QuotaError, Session } from "../src/v0.js";
import {
  ConversationStore,
  buildPrompt,
  completion,
  resolveModel,
  usageFromMeta,
} from "../src/openai.js";

const jdp = create({});

function doc(parts, meta = {}) {
  return [
    [0, parts],
    [1, meta],
  ];
}

/** Minimal v0 upstream: streams newline rows, mimicking the real endpoint. */
function fakeUpstream({ rows, status = 200, body = "ok", headers = {} }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (status !== 200) {
      return new Response(body, { status, headers: { "content-type": "text/plain" } });
    }
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const row of rows) controller.enqueue(enc.encode(`${JSON.stringify(row)}\n`));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/plain;charset=UTF-8",
        "x-v0-user-message-id": "user-1",
        "x-v0-response-message-id": "resp-1",
        "x-v0-response-model-id": "v0-max",
        ...headers,
      },
    });
  };
  return { fetchImpl, calls };
}

function textRows(chunks, meta = { finishReason: "stop" }) {
  const rows = [doc([])];
  let current = [];
  for (const chunk of chunks) {
    current = [...current, { type: "text", text: chunk }];
    rows.push(jdp.diff(doc(current.slice(0, -1)), doc(current)));
  }
  rows.push(jdp.diff(doc(current), doc(current, meta)));
  return rows;
}

describe("V0Client.send", () => {
  test("sends the verified request shape", async () => {
    const { fetchImpl, calls } = fakeUpstream({ rows: textRows(["Hi"]) });
    const client = new V0Client({ sessions: [new Session("anon-id=anon%3Atest")], fetchImpl });
    await client.send({ prompt: "Say hi", model: "v0-max" });

    const [{ url, init }] = calls;
    expect(url).toBe("https://v0.app/chat/api/chat");
    expect(init.method).toBe("POST");
    expect(init.headers["x-v0-stream-heartbeat"]).toBe("1");
    expect(init.headers["x-v0-stream-reconnect"]).toBe("live");
    expect(init.headers.cookie).toBe("anon-id=anon%3Atest");

    const body = JSON.parse(init.body);
    expect(body.messageContent.parts).toEqual([{ type: "text", text: "Say hi" }]);
    expect(body.messageContent.version).toBe(1);
    expect(body.messageContent.type).toBe("parts");
    expect(body.action).toBeUndefined();
    expect(body.isNew).toBe(true);
    expect(body.permissionsMode).toBe("auto");
    expect(body.modelConfiguration.modelId).toBe("v0-max");
    expect(body.modelConfiguration.thinkingEffort).toBeNull();
    expect(body.messageId).toHaveLength(32);
    expect(body.assistantMessageId).toHaveLength(32);
    expect(body.chatId).toHaveLength(12);
    expect(body.parentId).toBeUndefined();
  });

  test("streams text and captures continuity headers", async () => {
    const { fetchImpl } = fakeUpstream({ rows: textRows(["Hel", "lo", " world"]) });
    const client = new V0Client({ sessions: [new Session("anon-id=anon%3Atest")], fetchImpl });
    const seen = [];
    const result = await client.send({ prompt: "hi", onText: (c) => seen.push(c) });

    expect(seen.join("")).toBe("Hello world");
    expect(result.text).toBe("Hello world");
    expect(result.parentId).toBe("resp-1");
    expect(result.meta.finishReason).toBe("stop");
  });

  test("passes parentId and isNew:false for follow-ups", async () => {
    const { fetchImpl, calls } = fakeUpstream({ rows: textRows(["ok"]) });
    const client = new V0Client({ sessions: [new Session("anon-id=anon%3Atest")], fetchImpl });
    await client.send({ prompt: "again", chatId: "chat-1", parentId: "resp-1", isNew: false });
    const body = JSON.parse(calls[0].init.body);
    expect(body.chatId).toBe("chat-1");
    expect(body.parentId).toBe("resp-1");
    expect(body.isNew).toBe(false);
  });

  test("forwards an x-is-human attestation when supplied", async () => {
    const { fetchImpl, calls } = fakeUpstream({ rows: textRows(["ok"]) });
    const client = new V0Client({ sessions: [new Session("anon-id=anon%3Atest")], fetchImpl });
    await client.send({ prompt: "hi", isHuman: '{"b":0,"v":0.5}' });
    expect(calls[0].init.headers["x-is-human"]).toBe('{"b":0,"v":0.5}');
  });

  test("omits x-is-human when not supplied", async () => {
    const { fetchImpl, calls } = fakeUpstream({ rows: textRows(["ok"]) });
    const client = new V0Client({ sessions: [new Session("anon-id=anon%3Atest")], fetchImpl });
    await client.send({ prompt: "hi" });
    expect(calls[0].init.headers["x-is-human"]).toBeUndefined();
  });

  test("maps 401/45 to QuotaError and retires the session", async () => {
    const { fetchImpl } = fakeUpstream({ status: 401, body: "45" });
    const session = new Session("anon-id=anon%3Atest");
    const client = new V0Client({ sessions: [session], fetchImpl });
    await expect(client.send({ prompt: "hi" })).rejects.toBeInstanceOf(QuotaError);
    expect(session.exhausted).toBe(true);
  });

  test("maps 400/8 to a plain V0Error", async () => {
    const { fetchImpl } = fakeUpstream({ status: 400, body: "8" });
    const client = new V0Client({ sessions: [new Session("anon-id=anon%3Atest")], fetchImpl });
    await expect(client.send({ prompt: "hi" })).rejects.toBeInstanceOf(V0Error);
  });

  test("rotates to a healthy session after a quota failure", async () => {
    let call = 0;
    const fetchImpl = async () => {
      call++;
      if (call === 1) return new Response("45", { status: 401 });
      const rows = textRows(["ok"]);
      const stream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          for (const row of rows) controller.enqueue(enc.encode(`${JSON.stringify(row)}\n`));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "x-v0-response-message-id": "resp-2" } });
    };
    const a = new Session("anon-id=anon%3Aa");
    const b = new Session("anon-id=anon%3Ab");
    const client = new V0Client({ sessions: [a, b], fetchImpl });
    const result = await client.send({ prompt: "hi" });
    expect(result.text).toBe("ok");
    expect(a.exhausted).toBe(true);
    expect(b.exhausted).toBe(false);
  });

  test("throws QuotaError when every session is exhausted", async () => {
    const { fetchImpl } = fakeUpstream({ status: 401, body: "45" });
    const client = new V0Client({ sessions: [new Session("anon-id=anon%3Aa")], fetchImpl });
    await client.send({ prompt: "hi" }).catch(() => {});
    await expect(client.send({ prompt: "hi" })).rejects.toBeInstanceOf(QuotaError);
  });
});

describe("buildPrompt", () => {
  const messages = [
    { role: "system", content: "Be terse." },
    { role: "user", content: "first" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "second" },
  ];

  test("sends only the newest user turn when v0 holds the history", () => {
    expect(buildPrompt(messages, { hasContinuity: true })).toBe("second");
  });

  test("flattens the transcript when there is no continuity", () => {
    const prompt = buildPrompt(messages, { hasContinuity: false });
    expect(prompt).toContain("System: Be terse.");
    expect(prompt).toContain("User: first");
    expect(prompt).toContain("Assistant: answer");
    expect(prompt.trimEnd().endsWith("User: second")).toBe(true);
  });

  test("supports array content parts", () => {
    const parts = [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }];
    expect(buildPrompt(parts, { hasContinuity: true })).toBe("ab");
  });

  test("rejects a request without a user message", () => {
    expect(() => buildPrompt([{ role: "system", content: "x" }], { hasContinuity: false })).toThrow();
  });
});

describe("ConversationStore", () => {
  test("returns continuity for an identical prior transcript", () => {
    const store = new ConversationStore();
    const first = [{ role: "user", content: "a" }];
    const key = store.key("v0-max", [...first, { role: "assistant", content: "b" }, { role: "user", content: "c" }]);
    store.set(key, { chatId: "chat", parentId: "resp" });
    const again = store.key("v0-max", [...first, { role: "assistant", content: "b" }, { role: "user", content: "c" }]);
    expect(store.get(again)).toEqual({ chatId: "chat", parentId: "resp" });
  });

  test("evicts the oldest entry past the limit", () => {
    const store = new ConversationStore(2);
    store.set("a", 1);
    store.set("b", 2);
    store.set("c", 3);
    expect(store.get("a")).toBeNull();
    expect(store.get("c")).toBe(3);
  });
});

describe("resolveModel", () => {
  test("accepts known v0 ids and aliases", () => {
    expect(resolveModel("v0-pro")).toBe("v0-pro");
    expect(resolveModel("max")).toBe("v0-max");
    expect(resolveModel("v0-unknown")).toBe("v0-max");
    expect(resolveModel(undefined)).toBe("v0-max");
  });

  test("passes AI Gateway ids through verbatim", () => {
    expect(resolveModel("anthropic/claude-opus-5.5")).toBe("anthropic/claude-opus-5.5");
    expect(resolveModel("openai/gpt-6.2-astra")).toBe("openai/gpt-6.2-astra");
    expect(resolveModel("deepseek/deepseek-v4.1-flash-1017")).toBe("deepseek/deepseek-v4.1-flash-1017");
  });

  test("does not treat a stray slash as a gateway id", () => {
    expect(resolveModel("/")).toBe("v0-max");
    expect(resolveModel("a/")).toBe("v0-max");
    expect(resolveModel("openai/gpt-6.2-astra/extra")).toBe("v0-max");
  });
});

describe("usage and completion shape", () => {
  test("maps v0 usage fields to OpenAI token counts", () => {
    expect(usageFromMeta({ usage: { input: 3, output: 5 } })).toEqual({
      prompt_tokens: 3,
      completion_tokens: 5,
      total_tokens: 8,
    });
    expect(usageFromMeta({})).toBeNull();
  });

  test("produces an OpenAI chat.completion", () => {
    const out = completion({ id: "x", model: "v0-max", created: 1, text: "hi", meta: {} });
    expect(out.object).toBe("chat.completion");
    expect(out.choices[0].message).toEqual({ role: "assistant", content: "hi" });
    expect(out.choices[0].finish_reason).toBe("stop");
  });
});
