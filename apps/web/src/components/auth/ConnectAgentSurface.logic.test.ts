import { expect, it } from "vite-plus/test";
import { AuthMcpClientAccess, RuntimeMode } from "@t3tools/contracts";

import {
  agentRedirectUrl,
  resolveApprovalDecision,
  resolveMcpAccess,
} from "./ConnectAgentSurface.logic";

it.each(RuntimeMode.literals)("keeps MCP access within the %s policy ceiling", (maxRuntimeMode) => {
  const ceiling = { organization: "Example", maxRuntimeMode };
  expect(resolveMcpAccess("auto", ceiling, false)).toBe(
    maxRuntimeMode === "full-access" ? "auto" : maxRuntimeMode,
  );
  expect(resolveMcpAccess("read-only", ceiling, false)).toBe("read-only");
  expect(resolveMcpAccess("approval-required", ceiling, false)).toBe("approval-required");
});

it("checks a typed code even in a signed-in browser, and approves without one at Read only", () => {
  const signedOut = {
    clientName: "Poke",
    redirectHost: "poke.com",
    environmentHost: "prod-a1.t3coderelay.com",
  };
  const details = { ...signedOut, csrfToken: "csrf", oneClickAccess: AuthMcpClientAccess.literals };
  const access = resolveMcpAccess(null, undefined, false);

  // A typed code starts at Auto, and an expired one must fail rather than fall back to this session.
  expect(
    resolveApprovalDecision({
      code: " 7K2P9QXR4MZT ",
      access: resolveMcpAccess(null, undefined, true),
      details,
    }),
  ).toEqual({ _tag: "pairing-code", access: "auto", code: "7K2P9QXR4MZT" });
  expect(resolveApprovalDecision({ code: "auto-q8rz3nwd5ktc", access, details })).toEqual({
    _tag: "pairing-code",
    access: "auto",
    code: "auto-q8rz3nwd5ktc",
  });
  expect(resolveApprovalDecision({ code: "", access, details })).toEqual({
    _tag: "browser-session",
    access: "read-only",
    csrfToken: "csrf",
  });
  expect(resolveApprovalDecision({ code: "", access, details: signedOut })).toBeNull();
});

it("follows only https or loopback http redirects to an agent", () => {
  for (const url of [
    "https://www.cursor.com/cb?code=x",
    "http://localhost:51234/callback?code=x",
    "http://127.0.0.1:51234/callback?code=x",
    "http://[::1]:51234/callback?code=x",
  ]) {
    expect(agentRedirectUrl(url), url).toBe(url);
  }
  for (const url of [
    "javascript:alert(document.domain)",
    "data:text/html,hi",
    "http://evil.example/cb",
    "http://0.0.0.0:51234/callback?code=x",
    "https://user:pass@www.cursor.com/cb?code=x",
    "https://user@www.cursor.com/cb?code=x",
    "https://:pass@www.cursor.com/cb?code=x",
    "http://user:pass@127.0.0.1:51234/callback?code=x",
    "http://user@localhost:51234/callback?code=x",
    "not a url",
  ]) {
    expect(agentRedirectUrl(url), url).toBeNull();
  }
});
