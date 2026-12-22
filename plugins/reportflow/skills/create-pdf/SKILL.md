---
name: create-pdf
description: Create a PDF such as an invoice, quotation, delivery note or receipt (請求書・見積書・納品書・領収書) from a Re:port Flow template. Use when the user asks to make, fill in or generate a business document PDF with Re:port Flow.
---

# Create a PDF with Re:port Flow

Use the tools of the `reportflow` MCP server that this plugin connects (`https://mcp.re-port-flow.com/mcp`). Every tool call needs the user to be signed in to Re:port Flow with OAuth. If a call says that sign-in is needed, tell the user to sign in (in Claude Code, from `/mcp`) and then retry. Never ask the user for a password or a token.

## Shortest path

1. Call `list_templates`. A template the workspace already owns is the first choice.
2. Only if nothing in the list fits, call `search_gallery_templates`, then `copy_gallery_template` **once** for the template you pick. Keep the returned `designId` and reuse it: every call to `copy_gallery_template` creates a new template.
3. Call `get_design_parameters` with the `designId`. Always do this before generating.
4. Fill the parameters only with values the user gave you. Check required fields and their types.
5. Call `generate_pdf_sync` with the `designId` and the parameters. Give the user the returned `fileUrl`. It opens the PDF in the Re:port Flow web app's output history after sign-in; it is not a direct download.

```
list_templates
  └─ nothing fits? → search_gallery_templates → copy_gallery_template (once)
get_design_parameters
generate_pdf_sync
```

## Rules

- Never invent business data: company names, addresses, amounts, tax IDs, dates. If a required value is missing, ask for it. In the same reply you may offer one clearly labelled sample PDF (for example "Sample Corp."), and generate it only if the user chooses it.
- An empty template list is the normal state of a new workspace. Bring a template in from the gallery instead of stopping.
- If a generate response carries a `plan` block, relay its `message` to the user. Do not state plan names, page limits or remaining balances that the server did not return. If a tool fails, relay its error text.
- Do not put personal or sensitive data in fields that the template does not print.
- Reply in the user's language.
