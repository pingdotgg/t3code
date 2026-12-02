// @effect-diagnostics globalFetch:off -- Runs fetch inside the browser, outside the Effect runtime.
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { parseTeamJoinLink } from "@t3tools/contracts";
import { startDirectTeamWebOrigin, startTeamTopology } from "./topology.ts";
import { openTeamInviteForm } from "./ui-helpers.ts";

test("web-only member joins over a same-origin tunnel and reconnects to the same identity", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    members: [{ pseudo: "alice", role: "owner" }],
  });
  const alice = topology.member("alice");
  await topology.teamServer.project("team-app");
  await alice.pairWithRemoteServer({
    host: topology.teamServer.origin,
    pairingToken: topology.teamServer.pairingToken,
  });
  await alice.open("/settings/teams");
  await alice.page.getByTestId("team-server-select").click();
  await alice.page.getByRole("option", { name: /Team Server/ }).click();
  await alice.page.getByTestId("team-init-name").fill("SSH Team");
  await alice.page.getByTestId("team-init-pseudo").fill("alice");
  await alice.page.getByTestId("team-init-submit").click();
  await alice.page.getByTestId("team-member-alice").waitFor({ state: "visible" });
  await openTeamInviteForm(alice.page);
  await alice.page.getByTestId("team-invite-create").click();
  await alice.page.getByTestId("team-invite-generated").waitFor({ state: "visible" });
  const deepLink = await alice.page.getByTestId("team-invite-deeplink").inputValue();
  const invite = parseTeamJoinLink(deepLink)!;
  expect(invite).not.toBeNull();
  expect(parseTeamJoinLink(deepLink.replace("t3code-team:", "t3code:"))).toBeNull();
  await using tunnel = await startDirectTeamWebOrigin(
    app.baseUrl ?? "",
    topology.teamServer.origin,
  );
  const browser = alice.context.browser()!;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(tunnel.origin);
    await page.getByRole("heading", { name: "Join SSH Team" }).waitFor({ state: "visible" });
    expect(new URL(page.url()).pathname).toBe("/pair");
    expect(await page.evaluate(() => !("desktopBridge" in window))).toBe(true);
    await page.locator("#team-join-token").fill(deepLink);
    await page.getByTestId("team-join-pseudo-input").fill("bob");
    await page.getByTestId("team-join-submit").click();
    await page
      .getByTestId("team-github-onboarding")
      .waitFor({ state: "visible" })
      .catch(async (error) => {
        throw new Error(
          `${String(error)}\nURL: ${page.url()}\n${await page.locator("body").innerText()}`,
        );
      });
    await page.getByTestId("team-github-skip").click();
    expect(
      (await context.cookies()).some((cookie) => cookie.httpOnly && cookie.sameSite === "Lax"),
    ).toBe(true);
    expect(await page.getByTestId("team-usage-mode-gate").count()).toBe(0);
    expect(await page.getByTestId("workspace-personal").count()).toBe(0);
    expect(new URL(page.url()).pathname).not.toBe("/welcome");
    await page.getByRole("button", { name: "New thread" }).first().click();
    const composer = page.locator('[contenteditable="true"]').first();
    await composer.fill("Tunnel teammate task");
    await composer.press("Enter");
    await expect
      .poll(async () => await page.locator("aside, [data-sidebar='sidebar']").first().textContent())
      .toContain("bob: Tunnel teammate task");
    const threadPath = new URL(page.url()).pathname;
    const readMemberId = () =>
      page.evaluate(`(async () => {
      const { readTeamEnvironmentStateFromRegistry } = await import("/src/state/team.ts");
      const { appAtomRegistry } = await import("/src/rpc/atomRegistry.ts");
      return readTeamEnvironmentStateFromRegistry(appAtomRegistry, ${JSON.stringify(topology.teamServer.environmentId)})?.currentMember?.id ?? null;
    })()`);
    await page.goto(`${tunnel.origin}/settings/teams`);
    await page.getByTestId("team-member-bob").waitFor({ state: "visible" });
    await expect.poll(readMemberId).not.toBeNull();
    const memberId = await readMemberId();
    await context.clearCookies();
    await page.goto(tunnel.origin);
    await page.getByRole("heading", { name: "Join SSH Team" }).waitFor({ state: "visible" });
    const row = alice.page.getByTestId("team-member-bob");
    await row.getByRole("button", { name: "Sign-in link", exact: true }).click();
    const reconnect = new URL(
      await row.getByRole("textbox", { name: "Web sign-in link" }).inputValue(),
    ).searchParams.get("reconnect")!;
    await page.goto(`${tunnel.origin}/team/join?reconnect=${reconnect}`);
    await page.getByRole("button", { name: "Sign in as bob" }).click();
    await page.getByTestId("team-github-onboarding").waitFor({ state: "visible" });
    await page.getByTestId("team-github-skip").click();
    await page.goto(`${tunnel.origin}/settings/teams`);
    await page.getByTestId("team-member-bob").waitFor({ state: "visible" });
    await expect.poll(readMemberId).toBe(memberId);
    expect(await page.getByRole("button", { name: "Sign-in link", exact: true }).count()).toBe(0);
    await page.goto(`${tunnel.origin}${threadPath}`);
    await expect
      .poll(async () => await page.locator("aside, [data-sidebar='sidebar']").first().textContent())
      .toContain("bob: Tunnel teammate task");
    const reused = await page.evaluate(
      async (token) =>
        (
          await fetch("/api/team/reconnect/redeem", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token, establishBrowserSession: true }),
          })
        ).status,
      reconnect,
    );
    expect(reused).toBe(400);
  } finally {
    await context.close();
  }
});
