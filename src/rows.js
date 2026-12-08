import { create } from "jsondiffpatch";

// v0 streams newline-delimited JSON "rows". The client accumulates them with
// jsondiffpatch into a document shaped like:
//   [ [0, markdownParts], [1, metadata] ]
// plus a custom fast-append delta of the form [pathString, 9, 9, char].
// Verified against v0.app client bundle module 150140 (reducer) and 931067
// (metadata/blocks derivation).

const jdp = create({});

const APPEND_CODE = 9;

function applyFastAppend(doc, delta) {
  const [path, , , ch] = delta;
  if (typeof path !== "string" && !Array.isArray(path)) return false;
  const keys = Array.isArray(path)
    ? path.map(String)
    : String(path).split(/[./]/).filter(Boolean);
  if (keys.length === 0) return false;
  let node = doc;
  for (let i = 0; i < keys.length - 1; i++) {
    if (node == null) return false;
    node = node[keys[i]];
  }
  const last = keys[keys.length - 1];
  if (node == null || typeof node[last] !== "string") return false;
  node[last] += typeof ch === "string" ? ch : "";
  return true;
}

/**
 * Apply one decoded row delta to the accumulated document.
 * Returns the new document. Never throws: an unparseable delta leaves the
 * document untouched so a single bad row cannot kill a whole response.
 */
function looksLikeDocument(value) {
  // A document is [ [0, parts], [1, meta], ... ]; a trivial delta is [value].
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => Array.isArray(entry) && typeof entry[0] === "number")
  );
}

export function applyDelta(doc, delta) {
  if (delta == null) return doc;
  if (Array.isArray(delta) && delta.length >= 3 && delta[1] === APPEND_CODE && delta[2] === APPEND_CODE) {
    const next = structuredClone(doc);
    if (applyFastAppend(next, delta)) return next;
    return doc;
  }
  if (looksLikeDocument(delta)) return structuredClone(delta);
  if (!delta || typeof delta !== "object") return doc;
  try {
    const patched = jdp.patch(structuredClone(doc), delta);
    return patched === undefined ? doc : patched;
  } catch {
    return doc;
  }
}

/** Mirror of the client's metadata reader: the [1, meta] tuple. */
export function readMetadata(doc) {
  if (!Array.isArray(doc)) return {};
  const entry = doc.find((e) => Array.isArray(e) && e[0] === 1);
  return entry && entry[1] && typeof entry[1] === "object" ? entry[1] : {};
}

const TEXT_TYPES = new Set(["text", "markdown", "markdown-text", "message"]);

function pushText(out, value) {
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return true;
  }
  if (Array.isArray(value)) {
    for (const item of value) pushText(out, item);
    return true;
  }
  if (value && typeof value === "object") {
    if (typeof value.text === "string" && (!value.type || TEXT_TYPES.has(value.type))) {
      out.push(value.text);
      return true;
    }
    if (value.part) pushText(out, value.part);
    if (Array.isArray(value.parts)) pushText(out, value.parts);
    return true;
  }
  return false;
}

/**
 * Extract the assistant's visible text from an accumulated document.
 * Primary source is the markdown tuple [0, parts]; falls back to a recursive
 * scan for text-typed nodes.
 */
export function docToText(doc) {
  const out = [];
  if (Array.isArray(doc)) {
    const markdown = doc.find((e) => Array.isArray(e) && e[0] === 0);
    if (markdown) pushText(out, markdown[1]);
    if (out.length === 0) {
      for (const entry of doc) {
        if (Array.isArray(entry) && entry[0] === 1) continue;
        pushText(out, entry);
      }
    }
  } else {
    pushText(out, doc);
  }
  return out.join("");
}

/**
 * Stateful row reader for one response stream.
 * `push(line)` returns null for blank/heartbeat lines, otherwise
 * { delta, doc, meta, text, appended } where `appended` is the newly added
 * text relative to the previous state.
 */
export function createRowReader() {
  let doc = [];
  let text = "";
  return {
    get doc() {
      return doc;
    },
    get text() {
      return text;
    },
    push(line) {
      const raw = line.trim();
      if (raw === "" || raw === "null") return null;
      let delta;
      try {
        delta = JSON.parse(raw);
      } catch {
        return null;
      }
      doc = applyDelta(doc, delta);
      const next = docToText(doc);
      let appended = "";
      if (next.length > text.length && next.startsWith(text)) {
        appended = next.slice(text.length);
      } else if (next !== text) {
        appended = commonSuffixAppend(text, next);
      }
      text = next;
      return { delta, doc, meta: readMetadata(doc), text, appended };
    },
  };
}

function commonSuffixAppend(prev, next) {
  // Longest common prefix; emit the remainder of the new text.
  const max = Math.min(prev.length, next.length);
  let i = 0;
  while (i < max && prev[i] === next[i]) i++;
  return next.slice(i);
}

/** Split a byte stream into complete lines, buffering partial trailing data. */
export function createLineSplitter(onLine) {
  let buffer = "";
  const decoder = new TextDecoder();
  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const line of parts) onLine(line);
    },
    flush() {
      if (buffer.length > 0) onLine(buffer);
      buffer = "";
    },
  };
}
