import { EnvironmentId } from "@t3tools/contracts";
import {
  buildCreateConfigRepoUrl,
  buildGitHubAppInstallUrl,
  discoverInstalledConfigRepos,
  exchangeGitHubTokenForRemotePairing,
  listPublishedEnvironmentsInRepo,
  pollGitHubDeviceFlow,
  refreshGitHubDeviceTokens,
  sortPublishedEndpoints,
  startGitHubDeviceFlow,
  upsertProfileAndEnvironmentInRepo,
} from "@t3tools/shared/mtalk/githubApp";
import { describe, expect, it } from "@effect/vitest";

import {
  buildSingleLevelTunnelHostname,
  normalizeTunnelHostname,
  parseCloudflaredOriginCert,
  provisionCloudflareTunnelApi,
  suggestMachineSlug,
} from "./CloudflareTunnelService.ts";
import { parseSha256Sums } from "./MtalkUpdateService.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("mTalk Remote Environments", () => {
  describe("Cloudflare Tunnel helpers", () => {
    it("builds a free-SSL single-level subdomain", () => {
      expect(buildSingleLevelTunnelHostname("example.com", "studio")).toBe(
        "mtalk-studio.example.com",
      );
      expect(buildSingleLevelTunnelHostname("https://Example.COM/", "mtalk-Mini Mac")).toBe(
        "mtalk-mini-mac.example.com",
      );
      expect(() => buildSingleLevelTunnelHostname("localhost", "mac")).toThrow();
      expect(() => buildSingleLevelTunnelHostname("example.com", "!!!")).toThrow();
    });

    it("normalizes manual hostnames", () => {
      expect(normalizeTunnelHostname("https://mtalk-box.example.com/")).toBe(
        "mtalk-box.example.com",
      );
      expect(() => normalizeTunnelHostname("not a host")).toThrow();
    });

    it("suggests clean machine slugs from hostnames", () => {
      expect(suggestMachineSlug("workstation-mbp.local")).toBe("workstation-mbp");
      expect(suggestMachineSlug("mtalk-Studio Mac.LOCAL")).toBe("studio-mac");
      expect(suggestMachineSlug("!!!")).toBe("mac");
    });

    it("parses SHA256SUMS entries for macOS update verification", () => {
      const sha = "a".repeat(64);
      const sums = `${sha}  mTalk-darwin-arm64.tar.gz\n${"b".repeat(64)}  mTalk-darwin-arm64.zip\n`;
      expect(parseSha256Sums(sums, "mTalk-darwin-arm64.tar.gz")).toBe(sha);
      expect(parseSha256Sums(sums, "missing.tar.gz")).toBeNull();
    });

    it("parses ~/.cloudflared/cert.pem origin cert tokens", () => {
      const b64 = Buffer.from(
        JSON.stringify({ zoneID: "z1", accountID: "a1", apiToken: "tok123" }),
        "utf8",
      ).toString("base64");
      const pem = `-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----\n-----BEGIN ARGO TUNNEL TOKEN-----\n${b64}\n-----END ARGO TUNNEL TOKEN-----\n`;
      expect(parseCloudflaredOriginCert(pem)).toEqual({
        zoneID: "z1",
        accountID: "a1",
        apiToken: "tok123",
      });
      expect(parseCloudflaredOriginCert("not a cert")).toBeNull();
    });

    it("provisions a Cloudflare tunnel, ingress rule, and proxied CNAME via API", async () => {
      const calls: Array<{ url: string; method: string; body?: string }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ url, method, ...(body ? { body } : {}) });

        if (url.includes("/zones?name=example.com")) {
          return jsonResponse({
            success: true,
            result: [{ id: "zone-1", name: "example.com", account: { id: "acct-1" } }],
          });
        }
        if (url.includes("/accounts/acct-1/cfd_tunnel?name=mtalk-node")) {
          return jsonResponse({ success: true, result: [] });
        }
        if (url.endsWith("/accounts/acct-1/cfd_tunnel") && method === "POST") {
          return jsonResponse({
            success: true,
            result: { id: "tun-123", token: "cf-secret-token" },
          });
        }
        if (
          url.endsWith("/accounts/acct-1/cfd_tunnel/tun-123/configurations") &&
          method === "PUT"
        ) {
          return jsonResponse({ success: true, result: {} });
        }
        if (url.includes("/zones/zone-1/dns_records?type=CNAME")) {
          return jsonResponse({ success: true, result: [] });
        }
        if (url.endsWith("/zones/zone-1/dns_records") && method === "POST") {
          return jsonResponse({ success: true, result: { id: "dns-1" } });
        }
        return jsonResponse({ success: false }, 404);
      };

      const res = await provisionCloudflareTunnelApi(
        {
          apiToken: "cf-api-tok",
          domain: "example.com",
          slug: "node",
          localPort: 4773,
        },
        mockFetch,
      );

      expect(res).toEqual({
        hostname: "mtalk-node.example.com",
        tunnelId: "tun-123",
        tunnelName: "mtalk-node",
        tunnelToken: "cf-secret-token",
      });
      const ingressCall = calls.find((c) => c.url.endsWith("/configurations"));
      expect(ingressCall?.body).toContain("http://127.0.0.1:4773");
      const dnsCall = calls.find((c) => c.url.endsWith("/dns_records") && c.method === "POST");
      expect(dnsCall?.body).toContain("tun-123.cfargotunnel.com");
      expect(dnsCall?.body).toContain('"proxied":true');
    });
  });

  describe("GitHub App Device Flow & Private Config Repo", () => {
    it("generates guided setup links", () => {
      expect(buildCreateConfigRepoUrl()).toContain("name=mtalk-config");
      expect(buildCreateConfigRepoUrl()).toContain("visibility=private");
      expect(buildGitHubAppInstallUrl("mtalk-app")).toBe(
        "https://github.com/apps/mtalk-app/installations/new",
      );
    });

    it("starts, polls, and silently refreshes GitHub App Device Flow tokens without client_secret", async () => {
      const seenBodies: string[] = [];
      let pollCount = 0;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? init.body : "";
        seenBodies.push(body);
        if (url.endsWith("/login/device/code")) {
          return jsonResponse({
            device_code: "dev-code-1",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
          });
        }
        if (body.includes("grant_type=refresh_token")) {
          return jsonResponse({
            access_token: "ghu_refreshed",
            refresh_token: "ghr_rotated",
            expires_in: 28800,
            refresh_token_expires_in: 15897600,
          });
        }
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({ error: "authorization_pending" });
        }
        return jsonResponse({
          access_token: "ghu_initial",
          refresh_token: "ghr_initial",
          expires_in: 28800,
          refresh_token_expires_in: 15897600,
        });
      };

      const started = await startGitHubDeviceFlow("Iv23test", mockFetch);
      expect(started.userCode).toBe("ABCD-1234");

      const first = await pollGitHubDeviceFlow(
        { clientId: "Iv23test", deviceCode: started.deviceCode },
        mockFetch,
      );
      expect(first.status).toBe("pending");

      const second = await pollGitHubDeviceFlow(
        { clientId: "Iv23test", deviceCode: started.deviceCode },
        mockFetch,
      );
      expect(second.status).toBe("authorized");
      if (second.status !== "authorized") throw new Error("expected authorized");
      expect(second.tokens.accessToken).toBe("ghu_initial");

      const refreshed = await refreshGitHubDeviceTokens(
        { clientId: "Iv23test", refreshToken: second.tokens.refreshToken! },
        mockFetch,
      );
      expect(refreshed.accessToken).toBe("ghu_refreshed");
      expect(refreshed.refreshToken).toBe("ghr_rotated");
      // Confirm no client_secret is sent for public Device Flow refresh.
      expect(seenBodies.at(-1)).not.toContain("client_secret");
    });

    it("auto-discovers mtalk-config from GitHub App installations and syncs per-machine JSON without noisy duplicate commits", async () => {
      const files = new Map<string, { sha: string; content: string }>();
      let writeCount = 0;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (url.includes("/user/installations?")) {
          return jsonResponse({ installations: [{ id: 42 }] });
        }
        if (url.includes("/user/installations/42/repositories")) {
          return jsonResponse({
            repositories: [
              {
                name: "other-repo",
                full_name: "alice/other-repo",
                html_url: "https://github.com/alice/other-repo",
                private: true,
                owner: { login: "alice" },
              },
              {
                name: "mtalk-config",
                full_name: "alice/mtalk-config",
                html_url: "https://github.com/alice/mtalk-config",
                private: true,
                owner: { login: "alice" },
              },
            ],
          });
        }
        if (url.endsWith("/repos/alice/mtalk-config/contents/environments") && method === "GET") {
          const entries = [...files.keys()]
            .filter((k) => k.startsWith("environments/"))
            .map((path) => ({
              type: "file",
              name: path.slice("environments/".length),
              path,
            }));
          return jsonResponse(entries);
        }
        const match = /\/repos\/alice\/mtalk-config\/contents\/(.+)$/.exec(url);
        if (match) {
          const filePath = decodeURIComponent(match[1]!);
          if (method === "GET") {
            const existing = files.get(filePath);
            if (!existing) return jsonResponse({ message: "Not Found" }, 404);
            return jsonResponse({
              type: "file",
              sha: existing.sha,
              encoding: "base64",
              content: Buffer.from(existing.content, "utf8").toString("base64"),
            });
          }
          if (method === "PUT") {
            writeCount += 1;
            const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
            const sha = `sha-${writeCount}`;
            files.set(filePath, {
              sha,
              content: Buffer.from(body.content, "base64").toString("utf8"),
            });
            return jsonResponse({ content: { sha } });
          }
        }
        return jsonResponse({ message: "Unhandled" }, 404);
      };

      const repos = await discoverInstalledConfigRepos("ghu_test", mockFetch);
      expect(repos[0]?.fullName).toBe("alice/mtalk-config");

      const envId = EnvironmentId.make("env-mac-a");
      const syncPayload = {
        accessToken: "ghu_test",
        owner: "alice",
        repo: "mtalk-config",
        profileDoc: {
          version: 1 as const,
          ownerGithubId: 777,
          ownerLogin: "alice",
          updatedAt: "2026-12-03T19:00:00Z",
        },
        environmentDoc: {
          version: 1 as const,
          environmentId: envId,
          label: "Mac A",
          platform: "darwin",
          endpoints: [
            { kind: "cloudflare" as const, url: "https://mtalk-maca.example.com" },
            { kind: "lan" as const, url: "http://192.168.1.50:4773" },
          ],
          updatedAt: "2026-12-03T19:00:00Z",
        },
      };

      await upsertProfileAndEnvironmentInRepo(syncPayload, mockFetch);
      expect(writeCount).toBe(2);

      // Re-running with identical endpoints & profile skips redundant GitHub commits.
      await upsertProfileAndEnvironmentInRepo(
        {
          ...syncPayload,
          environmentDoc: { ...syncPayload.environmentDoc, updatedAt: "2026-12-03T19:05:00Z" },
        },
        mockFetch,
      );
      expect(writeCount).toBe(2);

      const discovered = await listPublishedEnvironmentsInRepo(
        { accessToken: "ghu_test", owner: "alice", repo: "mtalk-config" },
        mockFetch,
      );
      expect(discovered).toHaveLength(1);
      expect(discovered[0]?.environmentId).toBe(envId);

      // Multi-route ordering prefers LAN -> Tailscale -> Cloudflare HTTPS.
      const ordered = sortPublishedEndpoints(discovered[0]!.endpoints);
      expect(ordered.map((e) => e.kind)).toEqual(["lan", "cloudflare"]);
    });

    it("exchanges a GitHub token for a one-time remote pairing code", async () => {
      const mockFetch: typeof fetch = async (input, init) => {
        expect(String(input)).toBe("https://mtalk-maca.example.com/api/mtalk/fleet-auth/exchange");
        expect(init?.method).toBe("POST");
        return jsonResponse({
          environmentId: "env-mac-a",
          label: "Mac A",
          pairingCode: "PAIR-999",
          expiresAt: "2026-12-03T19:02:00Z",
        });
      };

      const res = await exchangeGitHubTokenForRemotePairing(
        {
          targetBaseUrl: "https://mtalk-maca.example.com",
          githubAccessToken: "ghu_owner",
          clientLabel: "mTalk Mobile",
        },
        mockFetch,
      );
      expect(res.pairingCode).toBe("PAIR-999");
      expect(res.environmentId).toBe("env-mac-a");
    });
  });
});
