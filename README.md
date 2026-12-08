# v02api

Experimental OpenAI-compatible proxy for v0.app's anonymous chat endpoint.

> **Not a verified working completion service. No successful live upstream
> completion has been observed.** The server implements request translation,
> response decoding and OpenAI-style output, with offline tests using a fake
> upstream. Passing those tests does not establish that v0 accepts these requests
> or that any listed model is available anonymously. The internal upstream API
> is unsupported and may change without notice.

## Run

Requires [Bun](https://bun.sh/).

```bash
bun install
cp .env.example .env                # optional local configuration; never commit secrets
bun run start                      # port 8787; attempts to mint an anonymous session
```

Implemented routes:

```text
POST /v1/chat/completions   # non-stream JSON or stream: true SSE
GET  /v1/models
GET  /health               # also available at /
```

Example request (may return an upstream error rather than a completion):

```bash
curl http://localhost:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"v0-max","messages":[{"role":"user","content":"Say hi in one sentence."}],"stream":false}'
```

For OpenAI-compatible chat clients, use `http://localhost:8787/v1` as the base
URL. If the client requires an API key, a placeholder works only when
`V02API_KEY` is unset. When it is set, send its exact value as
`Authorization: Bearer <key>`. This is a local proxy key, not a v0 API key.
Only the routes above and the supported text-chat subset are implemented;
this is not full OpenAI API compatibility.

**Keep the service on a trusted network.** The server does not explicitly bind
to loopback. `V02API_KEY` protects the two `/v1` routes, not `/health` or `/`.
Health responses include anonymous session identifiers and may query upstream
rate limits; `ok: true` means a non-exhausted local session exists, not that a
completion has succeeded. Use network restrictions or an authenticated reverse
proxy before exposing it beyond your machine.

## Models

`GET /v1/models` combines these built-in IDs with v0's catalog:

- `v0-max`
- `v0-pro`
- `v0-mini`
- `v0-max-fast`

Catalog source:
[`https://v0.app/api/v2/internal/gateway-models`](https://v0.app/api/v2/internal/gateway-models).
The catalog has been readable without authentication, but **catalog presence
does not prove anonymous inference access**. Neither catalog metadata such as
`restrictToV0Models` nor accepting a model ID locally establishes upstream
permission to use that model. Counts and availability can change.

Syntactically valid `creator/model` IDs are passed through as
`modelConfiguration.modelId` without checking catalog membership or access.
Built-in aliases such as `max` resolve to `v0-max`; unrecognized names fall
back to `v0-max`.

The disk cache, `.models-cache.json`, is considered fresh for 24 hours when
loading. Once loaded, the catalog stays in memory for the process lifetime.
A failed fetch falls back to stale disk data, or just the four built-in models
if no cache is available. The OpenAI model listing exposes ID, owner, creation
value, name and available context-window metadata; it does **not** expose
reasoning options. `reasoning_effort` is ignored, and upstream thinking is
disabled.

## Upstream access and errors

The proxy uses an anonymous `anon-id` cookie rather than a v0 account API key.
It can attempt to mint a session or load cookies you provide. A fresh cookie
does not guarantee a fresh quota or successful access.

Previous attempts observed `401` with body `45`, which the proxy treats as
quota exhaustion, and `400` with body `8`, which it treats as an upstream
request rejection. **The latter is not a definitive diagnosis of bot
rejection:** request validity, access restrictions and attestation requirements
have not been isolated by a successful completion. No claims are made here
about bot scores, token binding, token replayability or a working bypass.
Changing cookies or network egress is not a guarantee of renewed quota;
this project does not provide unlimited free usage.

`V0_IS_HUMAN`, or the per-request `x-v0-is-human` header, optionally forwards
a value as upstream `x-is-human`. The proxy does not generate or validate it,
and forwarding a browser-derived value has not been shown to produce a
successful completion. Treat cookie headers and attestation values as secrets.

On quota errors the client marks a session exhausted and tries other configured
sessions, with attempts bounded by the current pool size. When no sessions are
available, a later request can attempt to mint `V0_SESSIONS` more. Exhaustion
flags are in-memory and this mechanism does not establish independent quotas.

For non-streaming requests:

| Upstream response | Proxy response |
| --- | --- |
| `401`, body `45` | HTTP `429`, type `rate_limit_error`, code `v0_quota_exhausted` |
| `400`, body `8` | HTTP `400`, type `upstream_error`, code `8` |
| Other upstream HTTP errors | Upstream HTTP status with an OpenAI-style error envelope |

Once an SSE stream has started, upstream failures are sent as an `error` object
in a `data:` event followed by `[DONE]`; the HTTP status is already `200`.

## Request and response translation

The proxy sends text as JSON, not through the browser composer. This avoids
browser paste handling, but does not demonstrate that upstream accepts any
particular prompt length or bypasses its access limits.

The request body currently constructed by `src/v0.js` has this shape:

```json
{
  "messageContent": {
    "version": 1,
    "parts": [{ "type": "text", "text": "Say hi in one sentence." }],
    "type": "parts"
  },
  "messageId": "<32-character base62 message ID>",
  "assistantMessageId": "<32-character base62 assistant message ID>",
  "chatId": "<chat ID supplied by the caller>",
  "isNew": true,
  "modelConfiguration": {
    "modelId": "v0-max",
    "imageGenerations": false,
    "thinking": false,
    "thinkingEffort": null,
    "fast": false
  },
  "suggestedActionsEnabled": true,
  "mcpServers": [],
  "permissionsMode": "auto",
  "chatCreationTime": 1796601600000
}
```

`chatCreationTime` is generated with `Date.now()`, and `fast` is true for model
IDs ending in `-fast`. The HTTP route currently supplies a UUID for a new
`chatId`; the upstream client generates a 12-character base62 ID only when no
chat ID is supplied. `parentId` is added when available for a follow-up. There
is no `action` or `attachments` field in the current request body. This describes
the implementation, not a proven accepted upstream request.

Requests go to `POST https://v0.app/chat/api/chat` with JSON content type,
the session cookie, `x-v0-stream-heartbeat: 1` and
`x-v0-stream-reconnect: live`. The optional attestation is forwarded as described
above.

The decoder expects newline-delimited JSON rows, rather than upstream SSE.
It applies [jsondiffpatch](https://github.com/benjamine/jsondiffpatch) deltas to
an accumulating document and extracts assistant text; `null` rows are
heartbeats. This path is exercised by offline fixtures, not a successful live
completion capture.

## Configuration

See `.env.example` for placeholders. Use only sessions you are authorized to
use, and do not publish `.env` files, browser cookie exports or captured traffic.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Listen port |
| `V02API_KEY` | unset | Require this bearer token on the two `/v1` routes |
| `V0_COOKIES` | unset | Raw cookie headers separated by `||` |
| `V0_COOKIE_FILE` | unset | File of raw cookie-header lines or Netscape cookie rows |
| `V0_SESSIONS` | `1` | Sessions to attempt to mint when none are available |
| `V0_IS_HUMAN` | unset | Optional upstream `x-is-human` value; request header overrides it |
| `V0_DUMP_ROWS` | unset | `1` logs up to 2,000 characters of each parsed raw row |

Prefer one complete raw cookie header per line for `V0_COOKIE_FILE`: the current
Netscape reader treats individual cookie rows as separate sessions and skips
comment-prefixed rows, including `#HttpOnly_` rows.

Debug rows and traffic captures can contain private prompts, responses and
session material. Ignore rules are a precaution, not a secret scanner: they
do not remove files already tracked by Git or credentials in repository history.
Review staged files before publishing and rotate any credentials that were
previously exposed.

## Limitations and local tests

- Text content is extracted from messages; image inputs, tools, `temperature`,
  `max_tokens` and `reasoning_effort` are not forwarded.
- The implementation attempts in-memory conversation reuse, but continuity is
  not verified. Its cache uses the incoming prior-history key, not a key for the
  completed transcript, so normal full-history follow-ups are not guaranteed to
  reuse the chat. A cache miss flattens the supplied history into a text prompt.
  Cache entries are lost on restart and capped at 500.
- The internal v0 endpoint and its response format may change, and an available
  session or model listing is not a readiness check for inference.

Run the offline tests with:

```bash
bun test
```

These tests use fake upstream responses and do not certify live access.

## Layout

| File | Role |
| --- | --- |
| `src/server.js` | Bun HTTP server, OpenAI-style routes and SSE |
| `src/v0.js` | Upstream client, session pool and bounded quota retries |
| `src/rows.js` | Row-stream decoding and text extraction |
| `src/catalog.js` | Catalog loading, caching and model ID syntax helpers |
| `src/openai.js` | Prompt building, conversation cache and response shaping |
| `test/` | Offline tests |

## License

[MIT](LICENSE). This project is not affiliated with or endorsed by Vercel.
The license covers this project's code; upstream access remains subject to
the service's terms and restrictions.
