// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Tests exercise the real native loopback listener without an OpenAI account.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { codexAuthDeliveryUrl, readCodexAuthDelivery } from "@t3tools/shared/codexAuthHandoff";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { receiveCodexAuthCallback, cancelCodexAuthCallback } from "./CodexAuthCallback.ts";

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
            else cancelCodexAuthCallback(authorizationUrl);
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
  it("receives and cancels Codex CLI /oauth/authorize callbacks without client_id", async () => {
    const port = await freePort();
    const state = "d".repeat(43);
    const cliAuthUrl = new URL("https://auth.openai.com/oauth/authorize");
    cliAuthUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      redirect_uri: `http://localhost:${port}/auth/callback`,
      code_challenge: "b".repeat(43),
      code_challenge_method: "S256",
      state,
    }).toString();
    const cliCallbackUrl = `http://localhost:${port}/auth/callback?state=${state}&code=cli-code`;
    const authorizationUrl = cliAuthUrl.toString();

    const opening = Promise.withResolvers<boolean>();
    await expect(
      receiveCodexAuthCallback(authorizationUrl, async () => {
        cancelCodexAuthCallback(authorizationUrl);
        return opening.promise;
      }),
    ).rejects.toThrow("cancelled");
    opening.resolve(true);

    const received = await receiveCodexAuthCallback(authorizationUrl, async () => {
      const response = await fetch(
        `http://127.0.0.1:${port}/auth/callback?state=${state}&code=cli-code`,
        {
          headers: { host: `localhost:${port}` },
        },
      );
      expect(response.status).toBe(200);
      return true;
    });
    expect(received).toBe(cliCallbackUrl);
  });
});
