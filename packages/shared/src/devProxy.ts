/** Vite's proxy and the server's dev 404 handler must share prefixes to avoid index.html responses or redirect loops. */
export const DEV_PROXIED_PATH_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp"] as const;

export const DESKTOP_FRONTEND_HEADER = "x-t3code-desktop-frontend";
export const DESKTOP_FRONTEND_KEY = "x-t3code-frontend-key";
export const DESKTOP_FRONTEND_PROOF = "x-t3code-frontend-proof";
export const DESKTOP_FRONTEND_WATCH_PATH = "/@t3code/desktop-frontend";
// Desktop treats a silent watch connection as gone after three missed heartbeats.
export const DESKTOP_FRONTEND_HEARTBEAT_MS = 15_000;
// Signed responses are buffered whole on both sides, so cap them.
export const DESKTOP_FRONTEND_MAX_BYTES = 64 * 1024 * 1024;

export function isDevProxiedPath(pathname: string): boolean {
  return DEV_PROXIED_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export const DESKTOP_FRONTEND_KEY_TYPE = "ml-dsa-44";

/** Takes the hex SHA-256 of the encoded public key; ML-DSA keys are too long to compare by eye. */
export function frontendFingerprint(publicKeyDigest: string) {
  return publicKeyDigest.slice(0, 24).replace(/.{4}(?=.)/g, "$& ");
}

// Vite derives HMR from import.meta.url (t3code://app on desktop) and otherwise
// falls back to the dev machine's loopback address, which may be a different host.
export function desktopViteClient(code: string, target: URL) {
  const client = code
    .replaceAll("import.meta.url", JSON.stringify(target.origin + target.pathname))
    .replace(/const directSocketHost = .*?;/, "const directSocketHost = socketHost;");

  // Desktop watches the signed instance for restarts. Vite's independent HMR
  // socket should resume live edits after a network drop without reloading too.
  const connect = "transport.connect(createHMRHandler(handleMessage))";
  const socket = "let wsTransport = createWebSocketModuleRunnerTransport(";
  const open = "async connect(handlers) {";
  const reload = /await waitForSuccessfulPing\(url\.href\);\s*location\.reload\(\);/;
  if (
    !client.includes(connect) ||
    !client.includes(socket) ||
    !client.includes(open) ||
    !client.includes("let willUnload = false;") ||
    !client.includes("let pingIntervalId;") ||
    !client.includes("onDisconnection();") ||
    !reload.test(client)
  )
    return client;
  // Retry inside a single transport.connect. Vite caches a rejected connect
  // promise, and its direct-socket fallback can swallow a failed handshake.
  // Only a successful signed probe lets us reuse the old socket token.
  const retry = `
    if (!firstConnect) {
      while (!willUnload) {
        try {
          const probe = await fetch(${JSON.stringify(target.pathname)});
          if (probe.ok && !willUnload) return await wsTransport.connect(handlers);
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      return;
    }
    firstConnect = false;`;
  return client
    .replace(socket, `let firstConnect = true; ${socket}`)
    .replace(open, open + retry)
    .replace("onDisconnection();", "clearInterval(pingIntervalId); onDisconnection();")
    .replace(reload, `await waitForSuccessfulPing(url.href); await ${connect};`);
}

export function frontendProof(
  challenge: string,
  instance: string,
  url?: string,
  status?: number,
  type?: string,
  digest?: string,
) {
  return new TextEncoder().encode(
    JSON.stringify(["t3code-frontend-v1", challenge, instance, url, status, type, digest]),
  );
}
