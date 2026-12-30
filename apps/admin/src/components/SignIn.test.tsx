import { fakeCloud, settle } from "../testkit/admin";
import { ORIGIN, tab } from "../testkit/window";

import { QueryClientProvider } from "@tanstack/react-query";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { makeQueryClient } from "../lib/queries";
import { finishSso, forgetSsoProblem, ssoProblem, startSso } from "../lib/sso";
import { SignIn, TwoFactorStep } from "./SignIn";

const CLOUD = "https://cloud.example.test";
const PROVIDERS = "GET /v1/auth/sso-providers";
const EXCHANGE = "POST /api/auth/admin-sso/exchange";

beforeEach(() => {
  tab.href = `${ORIGIN}/`;
  forgetSsoProblem();
});

const signInPage = () => {
  const queryClient = makeQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false, retryOnMount: false } });
  return settle(queryClient, () =>
    renderToString(
      <QueryClientProvider client={queryClient}>
        <SignIn />
      </QueryClientProvider>,
    ).replaceAll("<!-- -->", ""),
  );
};

describe("the sign-in page", () => {
  it("offers each provider above the password", async () => {
    fakeCloud({
      [PROVIDERS]: () =>
        Response.json({
          providers: [{ providerId: "acme", displayName: "Acme SSO", kind: "oidc" }],
          authOrigin: CLOUD,
        }),
    });
    const html = await signInPage();
    expect(html.indexOf("Continue with Acme SSO")).toBeGreaterThan(-1);
    expect(html.indexOf("Continue with Acme SSO")).toBeLessThan(html.indexOf('type="password"'));
    expect(html).toContain("only superadmins can use a password here");
  });

  it.each([
    ["there is no provider", () => Response.json({ providers: [], authOrigin: CLOUD })],
    ["the providers cannot be read", () => new Response(null, { status: 503 })],
  ])("still takes a password when %s", async (_, answer) => {
    fakeCloud({ [PROVIDERS]: answer });
    const html = await signInPage();
    expect(html).toContain('type="password"');
    expect(html).not.toContain("single sign-on");
  });
});

it("asks for a code after the password, with a way back", () => {
  const html = renderToString(<TwoFactorStep challengeToken="once" onCancel={() => {}} />);
  expect(html).toContain("Two-factor verification");
  expect(html).toContain('autoComplete="one-time-code"');
  expect(html).toContain("Use a backup code");
  expect(html).toContain("Start over");
});

describe("a sign-in through a provider", () => {
  it("runs on the cloud's origin and ends on the page it began on", async () => {
    tab.href = `${ORIGIN}/audit-logs?org=org_acme`;
    await startSso(CLOUD, { providerId: "acme" });
    const left = tab.left!;
    expect(left.origin + left.pathname).toBe(`${CLOUD}/api/auth/admin-sso/start`);
    const { codeChallenge, ...sent } = Object.fromEntries(left.searchParams);
    expect(sent).toEqual({ providerId: "acme", returnOrigin: ORIGIN });

    const cloud = fakeCloud({ [EXCHANGE]: () => Response.json({ success: true }) });
    tab.href = `${ORIGIN}/?sso_code=once`;
    await finishSso();
    expect(tab.href).toBe(`${ORIGIN}/audit-logs?org=org_acme`);
    expect(ssoProblem()).toBeUndefined();
    const { code, codeVerifier } = cloud.to(EXCHANGE)[0]!.body as Record<string, string>;
    expect(code).toBe("once");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
    expect(Buffer.from(digest).toString("base64url")).toBe(codeChallenge);

    // The verifier is spent, so a link that someone else made signs nobody in.
    tab.href = `${ORIGIN}/?sso_code=theirs`;
    await finishSso();
    expect(cloud.to(EXCHANGE)).toHaveLength(1);
    expect(tab.href).toBe(`${ORIGIN}/`);
    expect(ssoProblem()).toContain("not started in this tab");
  });

  it("opens a SAML provider where the cloud does the same exchange", async () => {
    await startSso(CLOUD, { providerId: "acme-okta", protocol: "saml" });
    const left = tab.left!;
    expect(left.origin + left.pathname).toBe(`${CLOUD}/v1/auth/saml/acme-okta/login`);
    expect(left.searchParams.get("adminReturnOrigin")).toBe(ORIGIN);
    expect(left.searchParams.get("codeChallenge")).toMatch(/^[\w-]{43}$/u);
  });

  it("says why it failed in its own words, never the address's", async () => {
    fakeCloud({ [PROVIDERS]: () => Response.json({ providers: [], authOrigin: CLOUD }) });
    const land = async (error: string) => {
      tab.href = `${ORIGIN}/?sso_error=sign_in_failed&${new URLSearchParams({
        error,
        error_description: "Call 555-0100",
      })}`;
      await finishSso();
      expect(tab.href).toBe(`${ORIGIN}/`);
      return signInPage();
    };
    expect(await land("access_denied")).toContain("Sign-in was canceled at the provider.");
    for (const error of ["Your account was hacked", "constructor"]) {
      const html = await land(error);
      expect(html).toContain('role="alert"');
      expect(html).toContain("sign-in did not work");
      expect(html).not.toContain(error);
      expect(html).not.toContain("555-0100");
    }
  });

  it("shows the server's refusal of a code", async () => {
    await startSso(CLOUD, { providerId: "acme" });
    const message = "This sign-in is no longer valid. Start it again.";
    fakeCloud({ [EXCHANGE]: () => Response.json({ message }, { status: 401 }) });
    tab.href = `${ORIGIN}/?sso_code=late`;
    await finishSso();
    expect(ssoProblem()).toBe(message);
  });
});
