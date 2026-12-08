import { describe, expect, test } from "bun:test";
import { create } from "jsondiffpatch";
import {
  applyDelta,
  createLineSplitter,
  createRowReader,
  docToText,
  readMetadata,
} from "../src/rows.js";

const jdp = create({});

const emptyDoc = [
  [0, []],
  [1, {}],
];

function docWithText(parts, meta = {}) {
  return [
    [0, parts],
    [1, meta],
  ];
}

describe("applyDelta", () => {
  test("applies a jsondiffpatch delta produced by the same library", () => {
    const before = docWithText([{ type: "text", text: "Hel" }]);
    const after = docWithText([{ type: "text", text: "Hello" }]);
    const delta = jdp.diff(before, after);
    expect(docToText(applyDelta(before, delta))).toBe("Hello");
  });

  test("supports the [path, 9, 9, char] fast-append form", () => {
    const before = docWithText([{ type: "text", text: "Hel" }]);
    const next = applyDelta(before, ["0.1.0.text", 9, 9, "lo"]);
    expect(docToText(next)).toBe("Hello");
  });

  test("treats a non-patch object as a whole-document replacement", () => {
    const next = applyDelta(emptyDoc, docWithText([{ type: "text", text: "replaced" }]));
    expect(docToText(next)).toBe("replaced");
  });

  test("leaves the document untouched for garbage input", () => {
    const before = docWithText([{ type: "text", text: "keep" }]);
    expect(docToText(applyDelta(before, "not-a-delta"))).toBe("keep");
  });
});

describe("readMetadata", () => {
  test("reads the [1, meta] tuple", () => {
    const meta = readMetadata(docWithText([], { finishReason: "stop", modelId: "v0-max" }));
    expect(meta.finishReason).toBe("stop");
    expect(meta.modelId).toBe("v0-max");
  });

  test("returns an empty object when absent", () => {
    expect(readMetadata([[0, []]])).toEqual({});
  });
});

describe("docToText", () => {
  test("joins text parts in order", () => {
    const doc = docWithText([
      { type: "text", text: "Hello" },
      { type: "text", text: " world" },
    ]);
    expect(docToText(doc)).toBe("Hello world");
  });

  test("walks nested part wrappers", () => {
    const doc = docWithText([{ part: { type: "text", text: "nested" } }]);
    expect(docToText(doc)).toBe("nested");
  });

  test("ignores metadata tuples", () => {
    const doc = [[0, [{ type: "text", text: "ok" }]], [1, { title: "should not leak" }]];
    expect(docToText(doc)).toBe("ok");
  });
});

describe("createRowReader", () => {
  test("emits only the appended text per row", () => {
    const reader = createRowReader();
    const first = reader.push(JSON.stringify(docWithText([{ type: "text", text: "Hel" }])));
    expect(first.appended).toBe("Hel");
    const second = reader.push(
      JSON.stringify(jdp.diff(docWithText([{ type: "text", text: "Hel" }]), docWithText([{ type: "text", text: "Hello" }]))),
    );
    expect(second.appended).toBe("lo");
    expect(reader.text).toBe("Hello");
  });

  test("ignores null heartbeat lines", () => {
    const reader = createRowReader();
    expect(reader.push("null")).toBeNull();
    expect(reader.push("   ")).toBeNull();
  });

  test("exposes finish metadata", () => {
    const reader = createRowReader();
    reader.push(JSON.stringify(docWithText([{ type: "text", text: "done" }], { finishReason: "stop" })));
    expect(reader.push(JSON.stringify(docWithText([{ type: "text", text: "done" }], { finishReason: "stop", usage: { input: 1, output: 2 } }))).meta.usage).toEqual({ input: 1, output: 2 });
  });
});

describe("createLineSplitter", () => {
  test("reassembles rows split across chunks", () => {
    const lines = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    splitter.push('{"a":');
    splitter.push('1}\n{"b":2}\n');
    splitter.push('{"c":3}');
    splitter.flush();
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  test("decodes Uint8Array chunks", () => {
    const lines = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    const bytes = new TextEncoder().encode('{"x":"é"}\n');
    splitter.push(bytes.slice(0, 4));
    splitter.push(bytes.slice(4));
    expect(lines).toEqual(['{"x":"é"}']);
  });
});
