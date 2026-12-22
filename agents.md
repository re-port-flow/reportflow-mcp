# Re:port Flow MCP — Agent Guide

A guide for **AI agents and agent frameworks** that talk to the hosted Re:port
Flow MCP server directly — Hugging Face Agents, LangChain/LangGraph, custom
loops, or anything speaking raw JSON-RPC.

If you are a human wiring up a desktop MCP client (Claude Desktop, Cursor,
VS Code), start at the [README](./README.md) instead. This file is about
driving the server programmatically.

Runnable code for everything below lives in [`examples/`](./examples/).
The step-by-step **Skill** an agent should follow is
[`skills/re-port-flow/SKILL.md`](./skills/re-port-flow/SKILL.md) — do not
treat this file as that Skill.

## Endpoint

| | |
|---|---|
| URL | `https://mcp.re-port-flow.com/mcp` |
| Transport | MCP **Streamable HTTP**, stateless |
| Methods | `POST` only — `GET` (legacy SSE stream) and `DELETE` return `405` |
| Required request header | `Accept: application/json, text/event-stream` |
| Response body | SSE framing (`event: message` + `data: {...}`), even for single replies |
| Auth | OAuth 2.0 Bearer token (see [Authentication](#authentication)) |

Two things trip up hand-rolled clients:

- **The `Accept` header must list both media types.** Sending only
  `application/json` is rejected with `406 Not Acceptable`
  (`"Client must accept both application/json and text/event-stream"`).
- **Replies are SSE-framed.** A single JSON-RPC response arrives as
  `event: message\ndata: {...}`, so parse the `data:` line rather than the raw
  body. Every real MCP SDK does this for you.

Because the server is stateless there is no session to keep alive: no
`Mcp-Session-Id` to echo back, and no `notifications/initialized` round-trip
required before you start calling methods.

## Quick start

```python
# pip install "huggingface_hub[mcp]"
from huggingface_hub import MCPClient

async with MCPClient(model="Qwen/Qwen2.5-72B-Instruct") as client:
    await client.add_mcp_server(
        type="http",
        url="https://mcp.re-port-flow.com/mcp",
        headers={"Authorization": f"Bearer {access_token}"},
    )
    print([t.function.name for t in client.available_tools])
```

Full versions, including the JavaScript and curl equivalents and a script that
walks the OAuth flow: [`examples/`](./examples/).

## What works without a token

| Call | No `Authorization` header |
|---|---|
| `initialize` | ✅ 200 |
| `tools/list` | ✅ 200 — only the two public-gallery tools (`search_gallery_templates`, `get_gallery_template`); after sign-in, up to 14 general-purpose tools, depending on your workspace role |
| `tools/call` (**any** tool) | ❌ `401` `invalid_token` |

So an agent can connect and see the public-gallery tools with no credentials, but
cannot execute anything. The `401` carries the RFC 9728 discovery header:

```
WWW-Authenticate: Bearer realm="reportflow-mcp",
  resource_metadata="https://mcp.re-port-flow.com/.well-known/oauth-protected-resource/mcp",
  scope="openid profile designs:write pdf:generate"
```

### The header is required; its value decides your tool list

That `401` is raised by the endpoint's own gate, which looks for a Bearer
header. When a header is sent, its value is used to resolve the caller's
workspace role, and the tool list is built from that role:

- A token that has **expired**, or that the upstream API **rejects**, gets an
  HTTP `401` with the same `WWW-Authenticate` header on a `POST` — refresh it.
  (For up to about five minutes after a token is revoked upstream, while its
  resolved role is cached, you may still get `200` instead of `401`; tool calls
  in that window fail with the *"再認証が必要です…"* tool error listed under
  Errors below.)
- A value that carries **no workspace** (for example a string that is not a
  Re:port Flow access token) is treated like no token: you get `200` and only
  the public-gallery tools.

Measured against production on 2026-12-22 with a made-up string as the token
(the second case):

| Call with a **made-up** token | Result |
|---|---|
| `tools/list` | `200`, but only the two public-gallery tools — the same list as with no token |
| `tools/call` `search_gallery_templates` / `get_gallery_template` | `200` and real data — the public gallery API behind them takes no credentials |
| `tools/call` any workspace tool (`list_templates`, `generate_pdf_sync`, …) | `200` at the HTTP layer, but the JSON-RPC response is an error: `Tool list_templates disabled` |

Two consequences worth building around:

- **A gallery call is not proof of a token.** `tools/list` is a better hint:
  if it shows only the two gallery tools, the token was not accepted or the
  caller's role could not be resolved (the upstream API refused it with `403`
  or did not answer). A member whose role cannot read the workspace sees the
  two gallery tools plus the three public-form tools. A successful `list_templates` call (read-only, the cheapest
  workspace tool) confirms it.
- **Not every bad token resurfaces as an HTTP `401`.** Expired and rejected
  tokens do, but a token without a workspace comes back as a `200` carrying a
  JSON-RPC error, so a client that only branches on the status code can read it
  as a working one. Inspect the result.

## Tools

Up to fourteen tools are exposed over HTTP to a signed-in caller; which ones you see depends on your workspace role (a read-only member, for example, does not see `copy_gallery_template`). (The stdio package publishes a few more —
`authenticate`, `download_file`, `download_zip`, `generate_pdf_async`,
`generate_pdfs_sync` — which only make sense with a local filesystem.)

| Tool | Kind | Purpose |
|---|---|---|
| `list_templates` | read | Designs already in the caller's workspace (id, name, latest version, thumbnail) |
| `get_design_parameters` | read | Parameter schema for one design — **always call this before generating** |
| `generate_pdf_sync` | write | Generate one PDF; returns `fileUrl` — a link to the PDF's page in the web app's output history (sign-in required; not a direct download) — plus `requestId` / `fileId` |
| `generate_pdfs_async` | write | Batch-generate in the background; returns a request id and the output-history page URL. Check progress with `get_generation_status` |
| `suggest_params` | read | Draft a `params` object from a natural-language brief. Needs an MCP **Sampling**-capable client; without Sampling it returns the schema instead |
| `search` | read | ChatGPT-connector convention wrapper over `list_templates` (single string arg) |
| `fetch` | read | ChatGPT-connector convention wrapper over `get_design_parameters` (`"<designId>@<version>"`) |
| `search_gallery_templates` | read | Search the **public** template gallery by keyword/category. Returns `slug`s, which cannot generate PDFs directly |
| `get_gallery_template` | read | Full detail of one gallery template by `slug` |
| `copy_gallery_template` | **write** | Copy a gallery template into the authorized workspace. Returns `designId` + `version` |
| `get_generation_status` | read | Progress and result of a background generation request, by `requestId` |
| `get_public_form` | read | Input fields of a public form shared as a `/forms/#` URL, plus a blank `params` object to fill in |
| `generate_pdf_from_public_form` | **write** | Generate one PDF from a public form URL and values. The PDF and the entered values stay in the form publisher's workspace; returns a download link valid for one hour |
| `list_public_form_pdfs` | read | PDFs you generated from public forms, with fresh one-hour download links |

`search` / `fetch` are closed-world (`openWorldHint: false`): they read the
caller's own template catalog and never the web.

## The standard flow

```
list_templates
   └─ empty or nothing suitable?
        search_gallery_templates  →  copy_gallery_template   (once — see below)
   ↓
get_design_parameters   (mandatory)
   ↓
generate_pdf_sync
```

The server ships this same flow to you in the `instructions` field of the
handshake response, so a compliant client already has it in context. Read it —
it also carries the product's usage terms and tone rules (for example: reply in
the user's language, never invent business data).

## Rules an agent must follow

These are not style preferences; breaking them costs the user money or leaks
their data.

1. **Never invent business data.** Company names, addresses, amounts, tax IDs
   and dates must come from the user. If a required parameter is missing, ask.
   If you want to demonstrate the flow, generate one clearly-labelled sample and
   offer to redo it with real values.
2. **`copy_gallery_template` is not idempotent.** Every call creates a *new*
   design in the workspace. Copy a given `slug` once, keep the returned
   `designId`, and reuse it. Re-copying on retry litters the user's workspace.
3. **Never put personal or sensitive data in `passthrough`.** Top-level string
   and number values of `content.passthrough` are embedded into the generated
   PDF's XMP metadata as `key=value`, where anyone who receives the file — or
   the recipient's OS file search (Spotlight, Windows Search) — can read them.
4. **Always call `get_design_parameters` before a generate tool.** Parameter
   names and types are per-design, and a field's `description` often carries the
   template author's input guidance.
5. **The target workspace is fixed by the token.** It was chosen on the OAuth
   consent screen and cannot be passed as an argument. If the user wants a
   different workspace, they must re-authorize.
6. **Relay `plan` blocks verbatim.** When a generate response includes a `plan`
   block, pass its `message` (and upgrade link, if present) on to the user. Its
   numbers count output *pages*, not documents. With no `plan` block, do not
   state a plan name, page limit or remaining balance of your own.

## Authentication

The server is an OAuth 2.0 protected resource that advertises its own
authorization server. Registration, authorization and token exchange all live on
`mcp.re-port-flow.com` — take the endpoints from the metadata below rather than
guessing them from the API host.

```
https://mcp.re-port-flow.com/.well-known/oauth-protected-resource   (RFC 9728)
https://mcp.re-port-flow.com/.well-known/oauth-authorization-server (RFC 8414)
```

| Capability | Value |
|---|---|
| Dynamic Client Registration (RFC 7591) | `POST /register` |
| Authorization endpoint | `GET /authorize` |
| Token endpoint | `POST /token` |
| PKCE | `S256` (required) |
| Client authentication | `none` — public clients only, no client secret |
| Grants | `authorization_code`, `refresh_token` |
| Scopes | `openid`, `profile`, `designs:write`, `pdf:generate` |

Those four are the whole set a dynamically registered client may hold. Ask for
anything outside it — `designs:read`, `templates:read`, `templates:write` — and
`GET /authorize` fails with `scope_not_allowed`: the authorization server caps
DCR clients and rejects the excess rather than trimming it. No endpoint requires
those three, so nothing is lost by leaving them out.

An MCP client with built-in OAuth (claude.ai, Claude Desktop) runs this for you.
Agent SDKs generally do **not** — the Hugging Face SDK has no MCP OAuth flow —
so you obtain a token once, out of band, and inject it as an `Authorization`
header.

### Getting a token by hand

[`examples/oauth/get-token.sh`](./examples/oauth/get-token.sh) automates
everything except the browser step:

1. `POST /register` → `client_id` (public client, no secret).
2. Generate a PKCE verifier and its `S256` challenge.
3. Open `/authorize?...&resource=https://mcp.re-port-flow.com` in a browser.
   Sign in, pick a workspace, consent. Copy the `code` from the redirect URL.
4. `POST /token` with the code, the verifier, **and the same `resource` value**.

> **The RFC 8707 trap.** If you pass `resource` to `/authorize`, you must pass
> the identical value to `/token`. Omitting it there fails with
> `invalid_target: resource parameter mismatch (RFC 8707)`. Authorization codes
> are single-use and short-lived, so a failed exchange means going back to
> step 3 for a fresh code — the PKCE pair can be reused.

Store the token as a secret. Do not commit it, log it, or paste it into an
issue.

## Choosing a model

Tool-calling quality dominates the experience here — the transport is not
usually what fails.

- **Prefer models with strong instruction-following and native tool use.** In
  the Hugging Face SDK proof of concept, `Qwen2.5-72B-Instruct` connected fine
  and every tool was present in the request, but the model answered *"there is
  no gallery search function"* instead of calling `search_gallery_templates`.
  Naming the tool explicitly in the prompt made the same model call it
  correctly. The transport was never the problem.
- **Name the tool when it matters.** "Search the gallery with
  `search_gallery_templates`" is far more reliable than "find me an invoice
  template" on mid-tier models.
- **Watch for language drift.** The tool descriptions are written in Japanese.
  Some models start mixing languages in their replies as a result; the server's
  `instructions` explicitly tell the model to answer in the user's language, so
  a model that follows instructions well will not drift.

### Hugging Face SDK: use `MCPClient`, not `Agent`

With `huggingface_hub`, drive the loop through `MCPClient`. The higher-level
`Agent` class picked the right tool but failed to route the call, raising
`Error: No session found for tool: <name>` — a client-side tool-to-session
routing failure that never reaches this server. `MCPClient` works.

## Errors you will actually hit

| Symptom | Cause | Fix |
|---|---|---|
| `406` `Client must accept both application/json and text/event-stream` | `Accept` header too narrow | Send `Accept: application/json, text/event-stream` |
| `401` `invalid_token` on every `tools/call` | No `Authorization` header at all | Send `Authorization: Bearer <token>` |
| `401` `invalid_token` with a token sent | The token has expired or the upstream API rejected it | Refresh with the `refresh_token` grant, or re-run the OAuth flow |
| `200`, but the tool result reads *"再認証が必要です…"* (re-authentication required) | The upstream API refused the token during the call | Refresh with the `refresh_token` grant, or re-run the OAuth flow |
| `200`, but only the two gallery tools are listed, or a call returns `Tool <name> disabled` | The token carries no workspace or is not a Re:port Flow access token; the upstream API refused it with `403` or did not answer; or (for `disabled` on a write tool) your workspace role is read-only | Send an access token issued by the OAuth flow. If it already is one, retry later, or ask a workspace admin for an editor role |
| `invalid_target: resource parameter mismatch (RFC 8707)` | `resource` sent to `/authorize` but not to `/token` | Send the same `resource` to both |
| `405 Method not allowed` | `GET`/`DELETE` on `/mcp`, or a legacy SSE-only client | Use Streamable HTTP `POST` |
| `Illegal header value b'Bearer '` (httpx) | Building the header from an unset env var | Only set `Authorization` when a token is present |
| `No session found for tool: ...` | `huggingface_hub`'s `Agent` class | Use `MCPClient` directly |
| Tool error mentioning the plan or monthly limit | Workspace out of monthly pages | Relay the message, including any upgrade link |

## Client configuration

The endpoint to hand any client is:

```
https://mcp.re-port-flow.com/mcp
```

How you register it differs per client, and the config schema belongs to the
client rather than to this server:

- **claude.ai / Claude Desktop** — add it as a *custom connector* in settings
  and paste the URL. These clients run the OAuth flow themselves, so there is no
  token to paste.
- **Clients that take a JSON server map** — VS Code's `.vscode/mcp.json`,
  Cursor's `~/.cursor/mcp.json` and others of that shape declare a remote server
  by transport and URL:

  ```json
  {
    "mcpServers": {
      "reportflow": {
        "type": "http",
        "url": "https://mcp.re-port-flow.com/mcp"
      }
    }
  }
  ```

  Check your client's documentation for the exact keys — some spell the map
  `servers`, and the transport value is not spelled the same everywhere.
- **Clients with no OAuth support** need the token supplied as a header. Where
  custom headers are allowed:

  ```json
  "headers": { "Authorization": "Bearer <access token>" }
  ```

  Use whatever secret-reference syntax your client offers rather than pasting a
  literal token into a file you might commit.

The local stdio alternative — `npx reportflow-mcp`, which runs its own login and
stores tokens in the OS keychain — is in the [README](./README.md#setup).

## Hugging Face Hub discovery

The Hub catalog of MCP tools is **public Gradio Spaces that show an MCP
badge** ([Spaces as MCP servers](https://huggingface.co/docs/hub/spaces-mcp-servers)).
It does not list `https://mcp.re-port-flow.com/mcp`.

To add this project's Hub tools (read-only gallery):

1. Open [reportflow/README](https://huggingface.co/spaces/reportflow/README).
2. Click the grey **MCP** badge → **Add to MCP tools**.
3. Confirm. The Space is listed under **Hub MCP settings** → **Spaces Tools**
   (`https://huggingface.co/settings/mcp`). Calling those tools needs a
   Hugging Face token with **READ** permission.

Do not invent extra Hub settings fields. The official page names those
steps only.

PDF generate, `copy_gallery_template`, and workspace OAuth are **not** Hub
tools. They stay on the product MCP (and the App-tab PKCE accordion, which
is browser-only).

### Funnel (definition only — numbers are not measured in this repo)

```
Hub View → Try App / gallery search → register → product MCP generate
```

If a parent-repo telemetry query is missing, write **未取得**, not `0`.

## Links

- Runnable examples: [`examples/`](./examples/)
- Hugging Face organization: https://huggingface.co/reportflow
- Re:port Flow: https://re-port-flow.com
- Issues: https://github.com/re-port-flow/reportflow-mcp/issues
