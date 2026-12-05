// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Tests exercise the real native loopback listener without an OpenAI account.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { codexAuthDeliveryUrl, readCodexAuthDelivery } from "@t3tools/shared/codexAuthHandoff";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import {
  receiveCodexAuthCallback,
  cancelProviderAuthCallback,
  receiveProviderAuthCallback,
} from "@t3tools/shared/providerAuthCallback";

// Holds every probe socket until all ports are read, so one call never returns the same port twice.
async function freePorts(count: number) {
  const servers = Array.from({ length: count }, () => NodeHttp.createServer());
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))),
  );
  const ports = servers.map((server) => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("address");
    return address.port;
  });
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  return ports;
}
async function freePort() {
  const [port] = await freePorts(1);
  return port!;
}
function request(port: number, state = "a".repeat(43)) {
  const url = new URL("https://auth.openai.com/api/accounts/authorize");
  url.search = new URLSearchParams({
    client_id: "dynamic_agent_client",
    response_type: "code",
    redirect_uri: `http://127.0.0.1:${port}/auth/callback`,
    state,
    code_challenge_method: "S256",
    code_challenge: "b".repeat(43),
  }).toString();
  return url.toString();
}
function callback(authorizationUrl: string) {
  const request = new URL(authorizationUrl);
  const url = new URL(request.searchParams.get("redirect_uri")!);
  url.search = new URLSearchParams({
    state: request.searchParams.get("state")!,
    code: "test-code",
    client_id: "oaiapp_test",
  }).toString();
  return url.toString();
}

describe("desktop Codex callback helper", () => {
  it("binds before opening sign-in, ignores a foreign response, and returns only the code callback", async ({
    onTestFinished,
  }) => {
    const authorizationUrl = request(await freePort());
    const expected = callback(authorizationUrl);
    const opening = Promise.withResolvers<boolean>();
    onTestFinished(() => opening.resolve(true));
    const checkResponse = async () => {
      const invalid = new URL(expected);
      invalid.searchParams.set("state", "foreign");
      expect((await fetch(invalid)).status).toBe(400);
      const response = await fetch(expected);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).not.toContain("test-code");
    };
    let responseChecked!: Promise<void>;
    const received = await receiveCodexAuthCallback(authorizationUrl, () => {
      responseChecked = checkResponse();
      return responseChecked.then(() => opening.promise);
    });
    await responseChecked;
    expect(received).toBe(expected);
  });
  it("returns hosted web to the exact instance and environment without putting the code in its query", async () => {
    const authorizationUrl = request(await freePort());
    const expected = callback(authorizationUrl);
    const input = {
      authorizationUrl,
      returnUrl: "https://app.t3.codes/settings/providers?environmentId=remote-one&instanceId=work",
      environmentId: EnvironmentId.make("remote-one"),
      instanceId: ProviderInstanceId.make("work"),
      flowId: "flow-one",
    };
    const openBrowser = async () => {
      const response = await fetch(expected, { redirect: "manual" });
      expect(response.status).toBe(303);
      const delivery = response.headers.get("location")!;
      expect(new URL(delivery).searchParams.has("code")).toBe(false);
      expect(readCodexAuthDelivery(delivery)?.callbackUrl).toBe(expected);
      expect(readCodexAuthDelivery(delivery)?.returnUrl).toBe(input.returnUrl);
      return true;
    };
    let opening!: Promise<boolean>;
    await receiveCodexAuthCallback(
      authorizationUrl,
      () => (opening = openBrowser()),
      (url) => codexAuthDeliveryUrl(input, url),
    );
    await opening;
  });
  it("cancels and releases its listener so exact-port reauthorization can run again", async ({
    onTestFinished,
    signal,
  }) => {
    for (const external of [false, true]) {
      const authorizationUrl = request(await freePort());
      const abort = new AbortController();
      const opening = Promise.withResolvers<boolean>();
      onTestFinished(() => opening.resolve(true));
      await expect(
        receiveCodexAuthCallback(
          authorizationUrl,
          async () => {
            if (external) abort.abort();
            else cancelProviderAuthCallback(authorizationUrl);
            return opening.promise;
          },
          undefined,
          abort.signal,
        ),
      ).rejects.toThrow("cancelled");
      if (signal.aborted) return;
      expect(
        await receiveCodexAuthCallback(authorizationUrl, async () => {
          await fetch(callback(authorizationUrl));
          return true;
        }),
      ).toBe(callback(authorizationUrl));
    }
  });
  it("allows two accounts to complete independently", async () => {
    const [portA, portB] = await freePorts(2);
    const a = request(portA!, "a".repeat(43));
    const b = request(portB!, "c".repeat(43));
    const openedA = Promise.withResolvers<void>();
    const openedB = Promise.withResolvers<void>();
    const receiveA = receiveCodexAuthCallback(a, async () => {
      openedA.resolve();
      await openedB.promise;
      await fetch(callback(a));
      return true;
    });
    const receiveB = receiveCodexAuthCallback(b, async () => {
      openedB.resolve();
      await openedA.promise;
      await fetch(callback(b));
      return true;
    });
    expect(await Promise.all([receiveA, receiveB])).toEqual([callback(a), callback(b)]);
  });
});

describe("desktop Antigravity callback", () => {
  it("receives the exact Google loopback callback without opening a port for hosted sign-in", async () => {
    const authorizationUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authorizationUrl.search = new URLSearchParams({
      response_type: "code",
      redirect_uri: `http://127.0.0.1:${await freePort()}/`,
      state: "google-state",
    }).toString();
    const expected = callback(authorizationUrl.toString());
    const googleCallback = new URL(expected);
    googleCallback.searchParams.delete("client_id");
    googleCallback.searchParams.set("iss", "https://accounts.google.com");
    let responseChecked: Promise<boolean> | undefined;
    const received = await receiveProviderAuthCallback(authorizationUrl.toString(), () => {
      responseChecked = (async () => {
        const foreign = new URL(googleCallback);
        foreign.searchParams.append("state", "google-state");
        expect((await fetch(foreign)).status).toBe(400);
        const response = await fetch(googleCallback);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).not.toContain("test-code");
        return true;
      })();
      return responseChecked;
    });
    await responseChecked;
    expect(received).toBe(googleCallback.toString());

    authorizationUrl.searchParams.set("redirect_uri", "https://antigravity.google/oauth-callback");
    await expect(
      receiveProviderAuthCallback(authorizationUrl.toString(), async () => {
        throw new Error("Browser should not open for a hosted callback");
      }),
    ).rejects.toThrow("invalid Google sign-in URL");
  });

  it("cancels a Codex listener by OAuth state even when authorization parameters are reordered", async ({
    onTestFinished,
  }) => {
    const authorizationUrl = request(await freePort(), "r".repeat(43));
    const reordered = new URL(authorizationUrl);
    reordered.search = new URLSearchParams(
      [...reordered.searchParams.entries()].reverse(),
    ).toString();
    const opening = Promise.withResolvers<boolean>();
    onTestFinished(() => opening.resolve(true));
    await expect(
      receiveCodexAuthCallback(authorizationUrl, async () => {
        cancelProviderAuthCallback(reordered.toString());
        return opening.promise;
      }),
    ).rejects.toThrow("cancelled");
  });

  it("rejects loopback callbacks whose Host header does not match redirect_uri", async () => {
    const port = await freePort();
    const authorizationUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authorizationUrl.search = new URLSearchParams({
      response_type: "code",
      redirect_uri: `http://127.0.0.1:${port}/`,
      state: "host-check-state",
    }).toString();
    const expected = callback(authorizationUrl.toString());
    const googleCallback = new URL(expected);
    googleCallback.searchParams.delete("client_id");
    googleCallback.searchParams.set("iss", "https://accounts.google.com");

    const received = await receiveProviderAuthCallback(authorizationUrl.toString(), async () => {
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            hostname: "127.0.0.1",
            port,
            path: `${googleCallback.pathname}${googleCallback.search}`,
            method: "GET",
            headers: { host: `evil.example:${port}` },
          },
          (res) => {
            res.resume();
            res.once("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.once("error", reject);
        req.end();
      });
      expect(badHostStatus).toBe(400);
      expect((await fetch(googleCallback)).status).toBe(200);
      return true;
    });
    expect(received).toBe(googleCallback.toString());
  });
});
