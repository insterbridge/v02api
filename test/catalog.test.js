import { describe, expect, test } from "bun:test";
import { isGatewayModelId, toOpenAiModels, withV0Models } from "../src/catalog.js";

describe("isGatewayModelId", () => {
  test("matches creator/model ids", () => {
    expect(isGatewayModelId("openai/gpt-6.2-astra")).toBe(true);
    expect(isGatewayModelId("anthropic/claude-opus-5.5")).toBe(true);
    expect(isGatewayModelId("deepseek/deepseek-v4.1-flash-1017-ultrafast")).toBe(true);
  });

  test("rejects v0 ids and malformed strings", () => {
    expect(isGatewayModelId("v0-max")).toBe(false);
    expect(isGatewayModelId("gpt-6")).toBe(false);
    expect(isGatewayModelId("openai/")).toBe(false);
    expect(isGatewayModelId("/gpt")).toBe(false);
    expect(isGatewayModelId("a/b/c")).toBe(false);
    expect(isGatewayModelId(undefined)).toBe(false);
  });
});

describe("toOpenAiModels", () => {
  test("maps catalog entries to OpenAI model objects", () => {
    const out = toOpenAiModels([
      { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", ownedBy: "anthropic", released: 1700000000, contextWindow: 200000 },
      { id: "v0-max", name: "v0 Max", ownedBy: "v0", released: 0 },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      id: "anthropic/claude-opus-5.5",
      object: "model",
      created: 1700000000,
      owned_by: "anthropic",
      name: "Claude Opus 5.5",
      context_window: 200000,
    });
    expect(out[1].id).toBe("v0-max");
  });

  test("deduplicates ids and tolerates missing fields", () => {
    const out = toOpenAiModels([{ id: "a/b" }, { id: "a/b" }]);
    expect(out).toHaveLength(1);
    expect(out[0].created).toBe(0);
    expect(out[0].owned_by).toBe("v0");
  });
});

describe("withV0Models", () => {
  test("puts v0 models first and deduplicates", () => {
    const out = withV0Models([{ id: "openai/gpt-6.2-astra" }, { id: "v0-max" }]);
    expect(out.slice(0, 4).map((m) => m.id)).toEqual(["v0-max", "v0-pro", "v0-mini", "v0-max-fast"]);
    expect(out.filter((m) => m.id === "v0-max")).toHaveLength(1);
    expect(out).toHaveLength(5);
  });
});
