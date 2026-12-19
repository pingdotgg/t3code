/**
 * Every way into the T3 server and its guard; entryPoints.test.ts fails for one not listed here.
 * WebSocket RPC (RPC_REQUIRED_SCOPES), MCP tools (McpToolAccess) and the typed HTTP API
 * (EnvironmentAuthenticatedAuth) are upstream's typed chokepoints; below are the rest.
 */

/** How an entry point decides who may use it. */
export type Guard =
  /** A signed-in session (cookie or bearer) holding the named scope. */
  | { readonly kind: "session"; readonly scope: string }
  /** A short-lived URL or token this server signed after a session check, bound to one thing. */
  | { readonly kind: "signed"; readonly issuedBy: string }
  /** A credential of another kind, named with where it comes from. */
  | { readonly kind: "credential"; readonly what: string }
  /** Anyone; the reason says why that is safe. */
  | { readonly kind: "public"; readonly reason: string };

export interface RawRoute {
  /** Source file under apps/server/src, method and path exactly as the route is added there. */
  readonly key: string;
  readonly guard: Guard;
}

export const RAW_ROUTES: ReadonlyArray<RawRoute> = [
  {
    key: 'ws.ts GET "/ws"',
    guard: { kind: "session", scope: "any; then RPC_REQUIRED_SCOPES per method" },
  },
  {
    key: "http.ts GET DESKTOP_READINESS_PROOF_PATH",
    guard: {
      kind: "public",
      reason:
        "answers an HMAC of the caller's challenge only when the desktop app launched this server with a readiness secret; reveals nothing else",
    },
  },
  {
    key: "http.ts POST OTLP_TRACES_PROXY_PATH",
    guard: { kind: "session", scope: "orchestration:operate" },
  },
  {
    key: "http.ts GET `${ASSET_ROUTE_PREFIX}/*`",
    guard: { kind: "signed", issuedBy: "assets.createUrl RPC (AssetAccess.issueAssetUrl)" },
  },
  {
    key: "http.ts POST `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`",
    guard: { kind: "signed", issuedBy: "attachments.createUploadUrl RPC (orchestration:operate)" },
  },
  {
    key: 'http.ts GET "*"',
    guard: {
      kind: "public",
      reason: "the web app's static files and dev proxy; no environment data",
    },
  },
  {
    key: "voice/VoiceProxy.ts * `${VOICE_ROUTE_PREFIX}/*`",
    guard: {
      kind: "signed",
      issuedBy:
        "voice.access RPC (orchestration:operate), 24 h, ends when the issuing session is revoked",
    },
  },
  {
    key: "device/DeviceHubProxy.ts * `${DeviceService.DEVICE_HUB_ROUTE_PREFIX}/*`",
    guard: { kind: "session", scope: "orchestration:read; orchestration:operate to control" },
  },
  {
    key: "preview/PreviewTunnel.ts GET PREVIEW_TUNNEL_ROUTE",
    guard: { kind: "session", scope: "terminal:operate" },
  },
  {
    key: "preview/ServerBrowserStream.ts GET `${PREVIEW_STREAM_ROUTE_PREFIX}/*`",
    guard: { kind: "session", scope: "orchestration:read; preview:operate to interact" },
  },
  {
    key: "preview/ServerBrowserStream.ts POST `${PREVIEW_STREAM_ROUTE_PREFIX}/upload`",
    guard: { kind: "session", scope: "preview:operate" },
  },
  {
    key: "speech/stream.ts GET SPEECH_STREAM_PATH",
    guard: { kind: "session", scope: "orchestration:operate" },
  },
  {
    key: "mcp/McpGatewayHttp.ts * `${McpGateway.MCP_GATEWAY_PATH_PREFIX}*`",
    guard: {
      kind: "credential",
      what: "a provider session's own MCP credential (McpGatewayRegistry); refuses any browser Origin",
    },
  },
  ...(
    [
      "PEER_LINK_THREAD_STREAM_ROUTE",
      "PEER_LINK_THREAD_HISTORY_ROUTE",
      "PEER_LINK_THREAD_ITEM_ROUTE",
    ] as const
  ).map((route): RawRoute => ({
    key: `peer/linkThreadHttp.ts GET ${route}`,
    guard: {
      kind: "credential",
      what: "an MCP client session of a linked environment or thread link (authenticateMcpClient)",
    },
  })),
  {
    key: "guest/http.ts POST `${GUEST_ROUTE_PREFIX}/redeem`",
    guard: {
      kind: "public",
      reason:
        "trades a guest share's random id and invite for a cookie scoped to that one share; unknown, expired and revoked shares fail alike",
    },
  },
  ...(
    [
      "POST `${GUEST_ROUTE_PREFIX}/messages`",
      "GET `${GUEST_ROUTE_PREFIX}/stream`",
      "GET `${GUEST_ROUTE_PREFIX}/session`",
      "GET GUEST_RENDER_ROUTE",
      "GET GUEST_ITEM_ROUTE",
      "GET GUEST_HISTORY_ROUTE",
      "GET GUEST_COMMAND_OUTPUT_ROUTE",
      "GET GUEST_ATTACHMENT_ROUTE",
      "GET GUEST_MEDIA_ROUTE",
    ] as const
  ).map((route): RawRoute => ({
    key: `guest/http.ts ${route}`,
    guard: {
      kind: "credential",
      what: "the guest cookie of one share (GuestShareService), checked per request against the share",
    },
  })),
  {
    key: 'cloud/CliTokenManager.ts GET "/callback"',
    guard: {
      kind: "public",
      reason:
        "OAuth callback of `t3 connect login` on its own 127.0.0.1 listener for one login; refuses any state but the one it sent",
    },
  },
];

/**
 * Typed HTTP endpoints (group.endpoint) that do not use the session middleware, with what guards
 * them instead. Everything else in EnvironmentHttpApi must carry `EnvironmentAuthenticatedAuth`.
 */
export const SELF_AUTHENTICATED_API_ENDPOINTS: Readonly<Record<string, Guard>> = {
  "metadata.descriptor": {
    kind: "public",
    reason: "the environment's id, name and version, so clients can pair",
  },
  "auth.session": {
    kind: "public",
    reason: "tells a client whether its own cookie or token is signed in",
  },
  "auth.browserSession": {
    kind: "credential",
    what: "a one-time pairing token (PairingGrantStore, 5 min) traded for a session",
  },
  "auth.token": {
    kind: "credential",
    what: "a pairing token or refresh token at the OAuth token endpoint",
  },
  "mcpOAuth.protectedResource": { kind: "public", reason: "OAuth discovery metadata" },
  "mcpOAuth.mcpProtectedResource": { kind: "public", reason: "OAuth discovery metadata" },
  "mcpOAuth.authorizationServer": { kind: "public", reason: "OAuth discovery metadata" },
  "mcpOAuth.register": {
    kind: "public",
    reason: "dynamic client registration; grants nothing until a signed-in owner approves",
  },
  "mcpOAuth.authorize": {
    kind: "public",
    reason: "shows the approval page; approving needs a signed-in session",
  },
  "mcpOAuth.approval": {
    kind: "session",
    scope: "access:write + orchestration:read (McpOAuth.approvingSession), with its CSRF token",
  },
  "mcpOAuth.decision": {
    kind: "session",
    scope: "access:write + orchestration:read (McpOAuth.approve), with its CSRF token",
  },
  "mcpOAuth.token": {
    kind: "credential",
    what: "an authorization code with PKCE, or a refresh token",
  },
  "mcpOAuth.revoke": { kind: "credential", what: "the token being revoked" },
  "connect.health": {
    kind: "credential",
    what: "a relay JWT signed with the T3 Connect mint key this environment stored at linking",
  },
  "connect.t3MintCredential": {
    kind: "credential",
    what: "a relay JWT signed with the T3 Connect mint key this environment stored at linking",
  },
  "peerLink.clientPairing": {
    kind: "credential",
    what: "the session of a peer link (linked environment) only",
  },
  ...Object.fromEntries(
    ["webhookPost", "webhookPut", "webhookPatch", "webhookGet"].map((name) => [
      `webhooks.${name}`,
      {
        kind: "credential",
        what: "the hook's random path token, plus its body signature when the hook has a secret",
      } satisfies Guard,
    ]),
  ),
};

/** Servers on their own socket, outside the main router. */
export const SIDE_LISTENERS: Readonly<Record<string, string>> = {
  "htmlRender/publicProxy.ts": "127.0.0.1 only; proxies a rendered HTML preview's public fetches",
  "cli/sshHelper.ts": "127.0.0.1 only; picks a free port for an SSH tunnel and closes",
  "provider/CodexChatGptAuth.ts": "127.0.0.1 only; OAuth callback of a Codex sign-in",
  "provider/CodexManagedTokenBroker.ts": "a socket only this user can open; hands Codex its token",
  "cloud/CliTokenManager.ts": "127.0.0.1 only; see its RAW_ROUTES entry",
  "device/sshDeviceScript.ts":
    "127.0.0.1 only, in the script it writes for a device host: binds port 0 to learn a free port, then closes",
};
