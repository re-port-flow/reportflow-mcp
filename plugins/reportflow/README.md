# Re:port Flow plugin for Claude

[Re:port Flow](https://re-port-flow.com) turns reusable templates into PDFs: invoices, quotations, delivery notes, receipts and other business documents. This plugin lets Claude find a template in your Re:port Flow workspace, read which values it needs, and generate the PDF from the values you give.

## What the plugin contains

- **Remote MCP server** `reportflow` at `https://mcp.re-port-flow.com/mcp` (Streamable HTTP), declared in `.mcp.json`. The plugin starts no local process and installs no package.
- **Skill** `create-pdf`: the shortest path from a request to a PDF (`list_templates` → `get_design_parameters` → `generate_pdf_sync`, with the public template gallery as a fallback) and the rule never to invent business data.

## Sign-in

You need a Re:port Flow account. Every tool call needs sign-in, so the first call opens the Re:port Flow sign-in page (OAuth 2.0 with PKCE). In Claude Code you can also start it from `/mcp`. You choose a workspace and approve the scopes `openid`, `profile`, `designs:write` and `pdf:generate`. The plugin stores no credentials in its files; your client keeps the issued token.

## What is sent and fetched

All traffic goes to one host, `mcp.re-port-flow.com`, operated by 株式会社マネプラ (Monepla Inc.), the publisher of Re:port Flow.

- **Sent:** the tool arguments Claude passes, such as a template ID, the values you supply for the document (names, addresses, amounts, dates and similar fields), and gallery search keywords; plus the OAuth access token.
- **Fetched:** your workspace's template list and template parameters, public gallery templates, and, after generation, a link to the PDF in the Re:port Flow web app's output history. The link is not a direct download: opening it needs sign-in to Re:port Flow. The PDF file itself is not sent to Claude.
- **Created in your workspace:** generated PDF files, and a new template each time `copy_gallery_template` copies a gallery template. None of the tools deletes a template.
- **Public forms:** when you give Claude a public form URL and ask for a PDF, the values you enter and the PDF are stored in the form publisher's workspace, where the publisher can see them, and the publisher's monthly output pages are used. The tool returns a direct download link that works for one hour for anyone who has it.
- **Usage events:** the server records, for each tool call, which tool was called, how long it took, whether it succeeded, the kind of MCP client (such as Claude Code), and for successful calls the workspace ID. For a failed call it adds the error class and the upstream failure status, and for a call refused by workspace permissions it records the tool, the permission it needed, your workspace role and the reason, plus the workspace ID when your workspace could be identified. For gallery searches it records the keywords, the category and the number of matches; for gallery copies, the copied gallery template's ID. The values you enter into a document are not part of these events. See the privacy policy below for how data is kept.

Generating PDFs from your own templates uses your Re:port Flow plan's monthly output pages.

## Install in Claude Code

From a local copy of this folder:

```bash
claude --plugin-dir ./plugins/reportflow
```

Then ask, for example, "Create an invoice with Re:port Flow".

## Links

- Documentation: https://doc.re-port-flow.com/en/docs/integrations/mcp
- Privacy policy: https://lp.re-port-flow.com/en/privacypolicy/
- Terms of service: https://lp.re-port-flow.com/en/terms/
- Source of the MCP server: https://github.com/re-port-flow/reportflow-mcp

## License

MIT. See `LICENSE`.
