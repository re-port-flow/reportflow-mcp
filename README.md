# Re:port Flow MCP

[![npm version](https://img.shields.io/npm/v/reportflow-mcp.svg)](https://www.npmjs.com/package/reportflow-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Official display name: **Re:port Flow MCP**. Package and implementation identifier: **`reportflow-mcp`**. Legacy search aliases: **ReportFlow MCP Server** and **ReportFlow**.

## Overview

An MCP (Model Context Protocol) server that turns your [Re:port Flow](https://re-port-flow.com) templates into PDF reports — invoices, contracts, statements, anything you've designed — straight from Claude or any other MCP-compatible AI agent.

## Features

- Generate PDFs from natural-language requests like *"create an invoice for Acme Corp totalling $300"*
- Expose your Re:port Flow designs and their parameter schemas directly to the AI as MCP **Resources**
- Bulk-generate many PDFs and download them as a single ZIP
- Save outputs to whichever workspace folder the user is currently in (Claude Desktop / Claude Code / Cursor / VS Code all supported)

## Agent Skill

Agents that should **follow a procedure** (not just read the protocol) use
[`skills/re-port-flow/SKILL.md`](./skills/re-port-flow/SKILL.md). Copy that
directory into Claude Code / Codex `.agents/skills` or a Cursor project skill
folder. PDF generation always goes to `https://mcp.re-port-flow.com/mcp`.
The Hugging Face Space MCP ([org card](https://huggingface.co/reportflow))
is gallery-only — add it from the Space **MCP** badge → **Add to MCP tools**,
not as a substitute for the product endpoint.

## Setup

Re:port Flow MCP runs in two ways — pick whichever matches your client.

### Remote server (claude.ai / web clients) — Streamable HTTP

Add Re:port Flow as a **custom connector** pointing at the hosted endpoint:

```
https://mcp.re-port-flow.com/mcp
```

In Claude (claude.ai) go to **Settings → Connectors → Add custom connector**
and paste the URL above. Authentication is handled in-app via OAuth (see
[Authentication](#authentication)) — nothing to install locally.

ChatGPT's existing plugin cannot change that URL. On the fixed URL, editor
widgets are also published when the API has accepted the bearer and the
token was issued to ChatGPT: its `client_id` is `chatgpt-app`, or its
`client_platform` claim is `chatgpt` (the API sets it only for clients whose
registered redirect URIs are all ChatGPT connector callbacks, which covers
the existing plugin's dynamically registered client). `?widgets=1` still
publishes them. Other clients, a missing `client_id`, and a bearer the API
rejects do not. These claims only select the catalog: workspace role, plan, and the apply-time
guards stay as they are. stdio does not publish these widgets.

### Local server (Claude Desktop / Claude Code / Cursor) — stdio via npx

Add the following to your config file (`.mcp.json`, `claude_desktop_config.json`, `~/.cursor/mcp.json`, etc.):

```json
{
  "mcpServers": {
    "reportflow": {
      "command": "npx",
      "args": ["-y", "reportflow-mcp"]
    }
  }
}
```

That's the whole setup. No env vars, no API keys, no secrets to manage.

#### VS Code (MCP-enabled builds)

Same JSON in `.vscode/mcp.json`.

### Requirements

- **Remote**: an MCP client that supports custom HTTP connectors (e.g. claude.ai). No local install.
- **Local (stdio)**: Node.js 22.23.5 or later in the 22.x line (`engines: ^22.23.5`) and a browser available during the first login. Install a patched Node.js separately; `npx` downloads the MCP package. The minimum patch requirement includes the 2026-11-11 Node.js security fixes.
- A [Re:port Flow](https://re-port-flow.com) account (either way).

### Supported protocol revisions

Both transports (stdio / Streamable HTTP) serve two MCP protocol generations from a single endpoint:

- **`2026-07-28`** (current) — stateless per-request protocol. Modern clients discover it via `server/discover`; no session header, requests carry their protocol version in `_meta`.
- **2025-era revisions** (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`) — classic `initialize` handshake, kept for backwards compatibility with existing clients (Claude Desktop, claude.ai custom connectors, Cursor, ChatGPT, n8n, …).

Version selection is automatic on both transports: modern clients probe with `server/discover`, legacy clients keep sending `initialize` — no configuration is required on either side, and existing connections keep working unchanged.

Either handshake also returns MCP `instructions`: a short brief telling the connected AI what Re:port Flow does and how to reach a first PDF (gallery search → copy → parameters → generate), so it can offer to create a document right after you connect instead of waiting to be asked. How closely a client follows those instructions is up to that client.

### A2A (Agent2Agent)

The remote server also speaks [A2A](https://a2a-protocol.org) **v1.0** over the JSON-RPC binding:

- Agent Card: `https://mcp.re-port-flow.com/.well-known/agent-card.json`
- Endpoint: `POST https://mcp.re-port-flow.com/a2a` (`SendMessage`)

Each A2A skill is one of the MCP tools above (the skill id is the tool name). Send a message with a data part `{"skill": "<tool name>", "arguments": {...}}`; the arguments follow that tool's input schema, and the call runs through the same authorization and workspace permissions as MCP. Authorize with the same OAuth flow (the MCP access token works as-is). Streaming, push notifications and task retrieval are not supported: every `SendMessage` returns a finished task.

## Authentication

### Remote (claude.ai)

When you add the connector, Claude runs the OAuth flow for you: **Sign in →
pick a workspace → consent**. Tokens are held by the client — there's no local
keychain or browser step to manage.

### Local (stdio)

After reloading the MCP client, ask the AI:

> Authenticate with Re:port Flow

A browser window opens. **Sign in → pick a workspace → consent**, and you're
done. Tokens are stored in your OS keychain (macOS Keychain / Windows
Credential Manager / Linux libsecret), with a `chmod-0600` file fallback, and
are refreshed automatically.

## Usage examples

Each example below is a prompt you can paste as-is; the AI picks the right tools.

### 1. Generate a single PDF (list → schema → generate)

> Using the invoice template, create a PDF for Acme Corp totalling $330.

The AI lists designs with `list_templates`, fetches the parameter schema with
`get_design_parameters`, fills in the values, and calls `generate_pdf_sync`.
- **Remote**: returns `fileUrl` — the output-history page of the Re:port Flow
  web app (sign-in required). It is not a direct file download link.
- Synchronous generation times out after 60 seconds (the API returns `504`);
  use `generate_pdfs_async` for anything that may take longer.
- **Local**: also saves the file and returns its absolute path.

### 2. Batch-generate many PDFs

> From the statement template, generate one PDF per customer
> (Acme $100, Globex $250, Initech $80) and give them to me together.

- **Local (stdio)**: `generate_pdfs_sync` writes a single ZIP to your workspace.
- **Remote**: `generate_pdfs_async` runs the batch and returns a request id plus
  the output-history page URL (`url`). `get_generation_status` tells you when
  the batch has finished or failed.

### 3. Async generate, then download (local)

> Kick off the contract PDF in the background, then download it once it's ready.

The AI calls `generate_pdf_async` (returns a `requestId` immediately), checks
progress with `get_generation_status`, then calls `download_file` to save the
finished PDF. The batch equivalent is `generate_pdfs_async` → `download_zip`.
If a download is attempted while the file is still being generated, the tool
reports `FILE_NOT_READY` with the number of seconds to wait instead of failing.
These download tools are stdio-only; on the remote server the sync/async tools
return the output-history page URL instead.

`requestId`, `fileId` and `designId` are short alphanumeric strings (for
example `0eUDdgAjNXrrItA2`), not UUIDs.

> **Tip — natural-language params:** on a Sampling-capable client you can ask
> *"draft the params for a $1,000 invoice to A社"* and the AI will call
> `suggest_params` to turn the brief into a valid `params` object before
> generating.

### 4. Start from zero templates (gallery → copy → generate)

> I don't have any templates yet — create an invoice PDF for Acme Corp.

When `list_templates` is empty, the AI searches the public template gallery
with `search_gallery_templates`, copies a template into your workspace with
`copy_gallery_template`, and then proceeds with the normal flow
(`get_design_parameters` → `generate_pdf_sync`). When exactly one result fits
your request, the AI copies it without asking you to pick; when several fit
about equally, it shows you the candidates and copies your pick. Each copy
creates one template in your workspace. The copy always lands in the workspace
you selected on the OAuth consent screen — the AI cannot target any other
workspace.

If no template matches every word of a multi-word search (for example
*technical report*), the result returns the templates that matched only some of
the words as `partialMatches`, labelled as partial matches, and the AI tells you
they are partial matches before suggesting one.

If the search finds nothing, the result lists the public templates it scanned
(`availableTemplates`), and the AI suggests the closest one and copies it only
after you agree. It also carries a `templateSite` link to the
[template gallery site](https://templates.re-port-flow.com/templates), where you
can browse the designs. Share the page URL of the one you like
(`/templates/{slug}`) and the AI copies it by that slug.

### Slash commands

| Command | Purpose |
|---|---|
| `/generate_pdf` | Step-by-step recipe for a single PDF |
| `/generate_pdfs` | Recipe for batch PDF generation |
| `/reportflow_help` | Quick feature tour |

### Where files are saved (local mode)

Output location is resolved in this order:

1. Explicit instruction from the user (e.g. *"save to my Desktop"*)
2. The currently-open workspace root (Claude Code / Cursor / VS Code)
3. The OS temp directory as fallback

## Build your own agent

The setup above assumes an MCP client that manages its own connection and login.
If you are writing the agent yourself — Hugging Face Agents, a custom tool loop,
or raw HTTP — the hosted endpoint is open to you directly:

```
https://mcp.re-port-flow.com/mcp
```

- **[agents.md](./agents.md)** — the agent-facing guide: transport details, the
  ten HTTP tools, the OAuth flow, model selection, and the rules an agent has to
  follow (never invent business data; `copy_gallery_template` is not idempotent;
  `passthrough` values end up in the PDF's metadata).
- **[examples/](./examples/)** — runnable Python, JavaScript and curl clients,
  plus a script that walks the OAuth flow and prints an access token.

`initialize` and `tools/list` work without credentials, so you can discover the
toolset before wiring up authentication. Every `tools/call` needs a Bearer token.

### Hugging Face

Re:port Flow is on the Hub at
**[huggingface.co/reportflow](https://huggingface.co/reportflow)**. The Hugging
Face SDKs have no MCP OAuth flow of their own, so fetch a token once with
[`examples/oauth/get-token.sh`](./examples/oauth/get-token.sh) and inject it as
an `Authorization` header — see
[`examples/python/hf_mcp_client.py`](./examples/python/hf_mcp_client.py) and
[`examples/javascript/hf-mcp-client.mjs`](./examples/javascript/hf-mcp-client.mjs).

## Reference

### Tools (called by the AI)

| Tool | Purpose |
|---|---|
| `authenticate` | First-time / re-authentication |
| `list_templates` | List available designs |
| `get_design_parameters` | Fetch the parameter schema for a design |
| `generate_pdf_sync` / `_async` | Generate one PDF (sync returns path; async returns request ID) |
| `generate_pdfs_sync` / `_async` | Generate many PDFs (returns a ZIP) |
| `get_generation_status` | Check an async request (`requestId`): `processing` / `completed` / `failed`, with the failure `code` and `message` |
| `download_file` / `download_zip` | Download artifacts produced by async tools (stdio only). Returns `FILE_NOT_READY` + seconds to wait while the file is still being generated |
| `suggest_params` | Translate a natural-language brief into a `params` JSON via MCP Sampling (requires a Sampling-capable client) |
| `search` / `fetch` | ChatGPT connector convention tools (single string argument), **closed-world** (`openWorldHint: false`) — they only read your own workspace's internal template catalog, never the web. `search` resolves templates by name; `fetch` returns a template's parameter schema by id. Thin wrappers over `list_templates` / `get_design_parameters` so ChatGPT (incl. Plus/Pro without Developer Mode) can discover and inspect templates. |
| `search_gallery_templates` | Search the **public template gallery** (no auth needed) by keyword/category. Returns candidate templates that are *not yet* in your workspace — their `slug` cannot be used for PDF generation until copied. The query is split on spaces and each word is matched (case-insensitively) against the title, description, tags and category (the slug is only matched against the whole query); templates matching **every** word are returned in `items` (generic words such as `pdf` or `template` do not have to match). A few English words also match templates listed under another word (`quotation` → Estimate / 見積もり, `resume` → 職務経歴書). When no template matches every word, templates matching only some of the words are returned separately in `partialMatches` (with `matchType: "partial"` and each candidate's `matchedTerms`); they are not counted in `matchedCount`. |
| `get_gallery_template` | Fetch full details of one public gallery template by `slug` (no auth needed) |
| `copy_gallery_template` | **Write tool.** Copy a gallery template into the workspace you authorized (the target workspace is fixed by your access token and cannot be passed as an argument). Returns `designId` + `version` ready for `get_design_parameters` / `generate_pdf_sync`. Each call creates a new design — it never reuses a previous copy. |
| `open_design_editor` | **ChatGPT App only** (remote HTTP with `?widgets=1`, or a token issued to ChatGPT — OAuth client `chatgpt-app` or `client_platform: chatgpt` — on the fixed URL after the API accepts the token), **paid plans only** (not shown to Free workspaces). Opens a template in an in-chat editor widget: preview image, editable text, and an "Open in ReportFlow" link. Read-only. Returns page / object IDs and the `revision` used to plan changes. |
| `create_blank_design` | **Write tool. ChatGPT App only, paid plans only, editor role or above.** Creates one blank template (name, optional paper size A3 / A4 / A5 / A6 / B3 / B4 / B5 / B6 and orientation; default A4 portrait) in the workspace you authorized, then opens it in the same editor widget as `open_design_editor` so the model can continue with `preview_design_changes`. Use it only when the user explicitly asks for a new template from scratch; no gallery template or existing `designId` is needed. Calls carrying the same `requestId` never create a second template (the tool returns the `requestId` when the outcome is unknown, so a retry reuses it). If only opening the editor fails, the created `designId` is returned to resume with `open_design_editor` instead of creating again. |
| `preview_design_changes` | **ChatGPT App only, paid plans only.** Renders a proposed batch of design operations *without saving it*, and returns the `baseRevision` it was computed from plus a `proposalToken` that `apply_design_changes` requires. Nothing is written until the user presses "Apply" in the widget. |
| `apply_design_changes` | **ChatGPT App only, paid plans only, called from the widget's "Apply" button** (hidden from the model via `_meta.ui.visibility: ["app"]`). Writes the previewed batch only: it requires the `proposalToken` returned by `preview_design_changes` (a signature over the design, version, base revision and batch, keyed from the request's access token), so a batch that was not previewed is rejected before the API is called. Requires editor role or above. Rejected with a conflict if the template changed after the preview (`expectedRevision`); retrying with the same `executionId` never applies twice. |

### Resources (attachable as AI context)

| URI | Contents |
|---|---|
| `reportflow://designs` | List of available designs |
| `reportflow://designs/{designId}/parameters` | Parameter schema for one design |
| `reportflow://errors` | Catalog of error messages from the Content Service |
| `reportflow://server-info` | Server feature overview |

### Prompts (slash-command recipe cards)

`/generate_pdf`, `/generate_pdfs`, `/reportflow_help` — pass arguments and the AI follows the prepared workflow.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Error containing `re-authentication required` | Ask the AI: *"re-authenticate with Re:port Flow"* |
| `npx` cannot find the package | `npm cache clean --force` then retry |
| No keychain available on Linux | Falls back automatically to a chmod-0600 file under `$XDG_STATE_HOME/reportflow-mcp/` |
| Browser cannot open over SSH / remote shell | Authenticate **once on a local machine**; afterwards the cached token works on remote hosts |

## Privacy

Re:port Flow MCP is a thin client: it forwards your requests to your own
Re:port Flow account and returns the generated PDFs. It does not sell or share
your data with third parties. Authentication tokens are stored locally (OS
keychain, or a `chmod-0600` file fallback) and are sent only to Re:port Flow's
own services — during the OAuth login, and as a `Bearer` credential on each
authenticated API call (listing templates, generating or downloading PDFs).
They are never shared with any third party.

For the full privacy policy — what is collected, how long it is retained, and
how it is handled — see: **[lp.re-port-flow.com](https://lp.re-port-flow.com)**

## Security

The hosted endpoint validates the `Host` header (DNS-rebinding protection) and
rejects structurally invalid `Origin` headers with `403 Forbidden`, per the MCP
Streamable HTTP specification's Security requirements. Authentication is
Bearer-token only — no cookies, and CORS never allows credentials. The full
policy and its threat model are documented in
[docs/security.md](./docs/security.md) (Japanese).

## Support

Need help, found a bug, or have a directory-review question?

- Re:port Flow (privacy & support): https://lp.re-port-flow.com
- GitHub Issues: https://github.com/re-port-flow/reportflow-mcp/issues

## License

MIT — see [LICENSE](./LICENSE).

## Links

- Re:port Flow: https://re-port-flow.com
- Privacy & Support: https://lp.re-port-flow.com
- npm: https://www.npmjs.com/package/reportflow-mcp
- Hugging Face: https://huggingface.co/reportflow
- Agent guide: [agents.md](./agents.md)
- Examples: [examples/](./examples/)
- Issues: https://github.com/re-port-flow/reportflow-mcp/issues
