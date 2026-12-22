#!/usr/bin/env node
/**
 * Connect to the hosted Re:port Flow MCP server with the official MCP SDK.
 *
 *   npm install
 *   export RF_ACCESS_TOKEN=...        # see ../oauth/get-token.sh
 *   node mcp-sdk-client.mjs
 *
 * This is the transport-level path: no LLM involved, so it is the fastest way
 * to prove your token and network path work before debugging an agent loop.
 *
 * The SDK handles the parts a hand-rolled client gets wrong — the
 * `Accept: application/json, text/event-stream` header and the SSE framing of
 * responses. See ../curl/mcp-calls.sh for the raw HTTP equivalent.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const MCP_URL = 'https://mcp.re-port-flow.com/mcp';
const token = process.env.RF_ACCESS_TOKEN;

// Only send the header when a token exists: some HTTP stacks reject an empty
// `Bearer ` value outright.
const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
  requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} },
});

const client = new Client({ name: 'reportflow-mcp-example', version: '1.0.0' });
try {
  await client.connect(transport);
} catch (error) {
  // With a token, the server resolves it on every POST, initialize included:
  // an expired or rejected token fails here with HTTP 401.
  console.error('connect failed:', error.message);
  if (token) console.error('The token may be expired or rejected. Get a new one with examples/oauth/get-token.sh.');
  process.exit(1);
}

const info = client.getServerVersion();
console.log(`connected: ${info?.name} ${info?.version}`);

// tools/list needs no token; every tools/call does.
const { tools } = await client.listTools();
console.log(`${tools.length} tools:`, tools.map((t) => t.name).join(', '));

if (token) {
  // list_templates is read-only and workspace-scoped, which makes it the right
  // smoke test: the gallery tools would answer a bogus token with real data
  // (their REST API takes no credentials), so they prove nothing about it.
  // Not copy_gallery_template either — that creates a design on every call.
  // An expired or rejected token already failed at connect() above. A token
  // without a workspace gets a JSON-RPC error here (raised as an exception), and
  // some upstream failures come back inside the result with isError set. Check
  // both before believing the token works.
  try {
    const result = await client.callTool({ name: 'list_templates', arguments: {} });
    console.log('list_templates:', result.isError ? 'ERROR (token rejected?)' : 'ok');
    for (const part of result.content ?? []) {
      if (part.type === 'text') console.log(part.text);
    }
  } catch (error) {
    console.log('list_templates: ERROR (token rejected?):', error.message);
  }
} else {
  console.log('\nRF_ACCESS_TOKEN is not set — tool calls would fail with 401.');
}

await client.close();
