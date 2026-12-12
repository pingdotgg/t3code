# Simple connector onboarding

## Problem

Connecting Snowflake or Dynamics needs a one-time setup by the club's IT team. That's the vendors' rule:

- **Snowflake:** an admin creates an MCP server object and an OAuth security integration. Snowflake has no dynamic client registration.
- **Dynamics:** an Entra admin registers an app with Dataverse permissions and grants consent.

Today the business user also has to do things themselves:

- They type URLs and client IDs into the connector presets in Settings → Tools.
- They finish sign-in by pasting back the address of a dead page. `McpClientOAuth` redirects to `http://127.0.0.1:<random port>/callback`, and nothing listens there.
- Snowflake checks the redirect address against the one registered in the integration, so the random port breaks its sign-in. Confirmed on 2026-12-11: "There is a mismatch in the given redirect uri with the one in the registered OAuth client integration." Jump's existing integration, `CLAUDE_CODE_CLI`, is registered for Claude Code's fixed callback on port 8080.

## Goal

The user opens the app and sees Snowflake and Dynamics already listed. They click **Sign in**, approve with Microsoft or Snowflake, and they're done. They never see a URL or a client ID.

## What we'd build

0. **Show Tools by default.** Settings → Tools, including Connectors, only appears once Labs → MCP gateway is on. A business build should turn the gateway on by default.
1. **Club config, set by IT once.** The values IT supplies:
   - Snowflake: the account, the MCP server path and the client ID.
   - Dynamics: the org, the tenant ID and the client ID.

   Ship them through managed policy, which can already push and lock `mcpServers`. Client IDs aren't secrets, so they fit within policy rules.

2. **One-click sign-in.** Redirect to a fixed callback on the app's own server and finish the exchange there. This removes the random port and the paste-back step. It also gives IT one stable redirect address to register. Check that it still works over remote, relay and tunnel connections. As a stopgap, let a server's config set a fixed callback port, as Claude Code's `oauth.callbackPort` does.
3. **IT setup sheet.** One page with the Snowflake SQL and the Entra steps, with the redirect address filled in. The target is about 15 minutes for IT.

## Open questions

- The callback address when the server is reached remotely or through a tunnel.
- Whether Claude Code and Codex sign in through their own OAuth or through ours, and how the fixed callback applies to each.
- The Dataverse scopes. The client only requests scopes the server advertises.
