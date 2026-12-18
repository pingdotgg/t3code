// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- standalone launch harness controls the packaged app and Playwright with plain deadlines
// Launches a packaged desktop app against a seeded T3 home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import * as NodeChildProcess from "node:child_process";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import { chromium, type Browser, type Response as BrowserResponse } from "playwright-core";

import { serveThreadContextArtifacts } from "../examples/plugin-thread-context/scripts/artifacts.ts";
import { featurePluginSmokeSelection } from "./feature-plugin-smoke-selection.ts";

import {
  serveFixtureArtifacts,
  stageFixtureDistribution,
} from "../examples/provider-fixture/scripts/artifacts.ts";
import { packagedProviderSelection } from "./provider-plugin-smoke-selection.ts";

import { smokeCodeIntelligenceProcess } from "./lib/code-intelligence-smoke.ts";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const STEP_TIMEOUT_MS = 60_000;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "server-entry": { type: "string" },
    "artifacts-dir": { type: "string" },
    "federated-grok": { type: "boolean", default: false },
    "grok-server-unavailable": { type: "boolean", default: false },
    "installed-provider-fixture": { type: "boolean", default: false },
    "remote-provider-fixture": { type: "boolean", default: false },
    "federated-provider-fixture": { type: "boolean", default: false },
    "provider-release-mismatch": { type: "boolean", default: false },
    "composer-plugins": { type: "boolean", default: false },
    "feature-plugins": { type: "boolean", default: false },
    "feature-server-unavailable": { type: "boolean", default: false },
    "feature-release-mismatch": { type: "boolean", default: false },
  },
});
const executable = values.executable;
if (!executable)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--server-entry <packaged bin.mjs>] [--artifacts-dir <dir>] [--federated-grok [--grok-server-unavailable] | --federated-provider-fixture [--provider-release-mismatch] | --installed-provider-fixture | --remote-provider-fixture] [--composer-plugins] [--feature-plugins [--feature-server-unavailable | --feature-release-mismatch]]",
  );
const installedFixture = values["installed-provider-fixture"];
const remoteFixture = values["remote-provider-fixture"];
const stockFixture = installedFixture || remoteFixture;
const checksFixture = stockFixture || values["federated-provider-fixture"];
const checksFederation = values["federated-grok"] || checksFixture;
const checksComposer = values["composer-plugins"];
const checksFeature = values["feature-plugins"];
if (checksFeature && !checksFederation) {
  throw new Error("--feature-plugins requires a packaged provider scenario.");
}
if (
  (values["feature-server-unavailable"] || values["feature-release-mismatch"]) &&
  !checksFeature
) {
  throw new Error("Feature compatibility scenarios require --feature-plugins.");
}
if (checksComposer && !checksFederation) {
  throw new Error("--composer-plugins requires a packaged provider scenario.");
}
if (checksFederation && values.app) {
  throw new Error("The federation check requires a packaged executable without --app.");
}
if (values["grok-server-unavailable"] && !values["federated-grok"]) {
  throw new Error("--grok-server-unavailable requires --federated-grok.");
}
if (values["provider-release-mismatch"] && !values["federated-provider-fixture"]) {
  throw new Error("--provider-release-mismatch requires --federated-provider-fixture.");
}
if (
  [
    values["federated-grok"],
    values["federated-provider-fixture"],
    installedFixture,
    remoteFixture,
  ].filter(Boolean).length > 1
) {
  throw new Error("Select one provider scenario per packaged launch.");
}
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-launch-"));
const t3Home = NodePath.join(home, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
const seededAccounts = {
  cursor: {
    driver: "cursor",
    displayName: "Grok Build work",
    enabled: false,
    config: { customModels: [] },
  },
  federation_fixture_work: {
    driver: "federationFixture",
    displayName: "Fixture work",
    enabled: true,
    config: {
      endpoint: "fixture://saved-endpoint",
      model: "saved-model",
      note: "Keep this account across plugin restarts.",
    },
  },
};
if (checksFederation) {
  NodeFS.writeFileSync(
    NodePath.join(t3Home, "userdata/settings.json"),
    JSON.stringify({ providerInstances: seededAccounts }),
  );
}

// Packaged builds turn off Electron's Node inspector fuse, so Playwright's `_electron.launch`
// (which attaches through `--inspect`) never connects. Chromium's DevTools port still works.
const waitForDevToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    const onData = (chunk: Buffer) => {
      process.stderr.write(chunk);
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`));
    };
    const onError = (error: Error) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      reject(error);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });

let step = "launching the app";
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
let fixtureArtifacts: Awaited<ReturnType<typeof serveFixtureArtifacts>> | undefined;
let featureArtifacts: Awaited<ReturnType<typeof serveThreadContextArtifacts>> | undefined;
const rendererErrors: string[] = [];
const isolatedHome = stockFixture
  ? { args: ["--use-mock-keychain"], env: { HOME: home, CFFIXED_USER_HOME: home } }
  : { args: [], env: {} };
try {
  if (checksFeature) featureArtifacts = await serveThreadContextArtifacts(3103);
  let installedEntry: string | undefined;
  if (stockFixture) {
    let args: string[];
    if (remoteFixture) {
      fixtureArtifacts = await serveFixtureArtifacts();
      args = ["add", fixtureArtifacts.providerUrl];
      installedEntry = new URL("web/mf-manifest.json", fixtureArtifacts.providerUrl).href;
    } else {
      const distribution = await stageFixtureDistribution(
        NodePath.join(home, "store"),
        "fixture-v2",
      );
      args = ["install", distribution.store, "--lock-sha256", distribution.lockSha256];
      installedEntry = distribution.release.artifacts.web.entry;
    }
    step = "registering the fixture with the packaged CLI";
    const executableDir = NodePath.dirname(NodePath.resolve(executable));
    const serverEntry =
      values["server-entry"] ??
      NodePath.join(
        executableDir,
        NodePath.basename(executableDir) === "MacOS" ? "../Resources" : "resources",
        "app.asar/apps/server/dist/bin.mjs",
      );
    await NodeUtil.promisify(NodeChildProcess.execFile)(
      NodePath.resolve(executable),
      [NodePath.resolve(serverEntry), "plugins", ...args, "--base-dir", t3Home],
      {
        cwd: home,
        timeout: STEP_TIMEOUT_MS,
        env: {
          ...process.env,
          ...isolatedHome.env,
          ELECTRON_RUN_AS_NODE: "1",
          T3CODE_HOME: t3Home,
          T3CODE_PROVIDER_PLUGINS: undefined,
          T3CODE_TELEMETRY_ENABLED: "false",
        },
      },
    );
  } else if (checksFederation) {
    fixtureArtifacts = await serveFixtureArtifacts(3102);
  }
  if (values["server-entry"]) {
    step = "building and querying the packaged code index";
    await Effect.runPromise(
      smokeCodeIntelligenceProcess(executable, [
        "--no-global-search-paths",
        "--liftoff-only",
        NodePath.resolve(values["server-entry"]),
      ]),
    );
    console.log(
      "Packaged code index check passed: a fresh generation returned its expected caller.",
    );
  }
  step = "launching the app";
  child = NodeChildProcess.spawn(
    executable,
    [
      ...(values.app ? [NodePath.resolve(values.app)] : []),
      // Linux CI runners do not allow the Chromium sandbox's user namespaces.
      "--no-sandbox",
      ...isolatedHome.args,
      "--remote-debugging-port=0",
    ],
    {
      stdio: ["ignore", "inherit", "pipe"],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: undefined,
        ...isolatedHome.env,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        T3CODE_HOME: t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
        T3CODE_FEATURE_PLUGINS: checksFeature
          ? JSON.stringify(
              featurePluginSmokeSelection(
                values["feature-server-unavailable"]
                  ? "http://127.0.0.1:3103/missing.json"
                  : featureArtifacts?.entry,
                { mismatch: values["feature-release-mismatch"] },
              ),
            )
          : undefined,
        ...(stockFixture
          ? { T3CODE_PROVIDER_PLUGINS: undefined }
          : checksFederation
            ? {
                T3CODE_PROVIDER_PLUGINS: JSON.stringify(
                  packagedProviderSelection({
                    grokUnavailable: values["grok-server-unavailable"],
                    fixtureMismatch: values["provider-release-mismatch"],
                  }),
                ),
              }
            : {}),
      },
    },
  );
  const endpoint = await waitForDevToolsEndpoint(child);
  browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  // A backend that never starts leaves no window, or only the "could not start" window, so the
  // thread wait below fails either way and its screenshot shows the startup error.
  step = "waiting for the first window";
  const context = browser.contexts()[0];
  if (!context) throw new Error("The app exposed no browser context over DevTools.");
  const page =
    context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  if (checksFederation) {
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    page.on("pageerror", (error) => rendererErrors.push(error.stack ?? error.message));
    page.on("console", (message) => {
      if (message.type() === "error") rendererErrors.push(message.text());
    });
  }
  try {
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
    await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "opening the thread";
    await thread.click();
    await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });

    if (checksFederation) {
      const providerName = checksFixture ? "fixture" : "grok";
      const providerLabel = checksFixture ? "Federation fixture" : "Grok Build";
      const accountName = checksFixture ? "Fixture work" : "Grok Build work";
      const accountId = checksFixture ? "federation_fixture_work" : "cursor";
      const expectedAvailable = checksFixture
        ? !values["provider-release-mismatch"]
        : !values["grok-server-unavailable"];
      // The mismatch case deliberately runs valid server v2 while the browser has valid v1.
      const expectedServerAvailable = checksFixture || !values["grok-server-unavailable"];
      const manifestUrl = new URL(
        installedEntry ?? `/federation/${providerName}/mf-manifest.json`,
        "t3code://app/",
      ).href;
      const artifactBase = new URL(".", manifestUrl).href;
      const isFederationAsset = (url: string) =>
        url.startsWith(artifactBase) || url.startsWith("t3code://app/federation/");
      const responses = new Map<string, BrowserResponse>();
      const failedRequests: string[] = [];
      // Attach before a fresh document starts; the initial window may load before CDP connects.
      page.on("response", (response) => {
        if (isFederationAsset(response.url())) responses.set(response.url(), response);
      });
      page.on("requestfailed", (request) => {
        if (isFederationAsset(request.url())) {
          failedRequests.push(`${request.url()}: ${request.failure()?.errorText}`);
        }
      });
      step = "reloading the packaged renderer through t3code://app";
      const documentResponse = await page.reload({
        waitUntil: "domcontentloaded",
        timeout: STEP_TIMEOUT_MS,
      });
      await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
      if (!page.url().startsWith("t3code://app/")) {
        throw new Error(`Expected the production desktop protocol, received ${page.url()}.`);
      }
      const policy = documentResponse?.headers()["content-security-policy"] ?? "";
      const scriptPolicy = policy
        .split(";")
        .map((directive) => directive.trim())
        .find((directive) => directive.startsWith("script-src "));
      if (!scriptPolicy?.includes("'self'") || scriptPolicy.includes("'unsafe-eval'")) {
        throw new Error("The packaged document did not retain the desktop script policy.");
      }
      if (remoteFixture) {
        const sources = scriptPolicy.split(/\s+/).slice(1);
        const publisher = new URL(manifestUrl).origin;
        const httpSources = sources.filter((source) => source.startsWith("http://"));
        if (
          httpSources.length !== 1 ||
          httpSources[0] !== publisher ||
          sources.some((source) => ["*", "http:", "https:"].includes(source))
        ) {
          throw new Error(`The script policy does not allow exactly ${publisher}: ${scriptPolicy}`);
        }
      }
      const requireResponse = async (url: string) => {
        const response = responses.get(url);
        if (!response) throw new Error(`The packaged renderer did not request ${url}.`);
        const failure = await response.finished();
        if (failure || !response.ok()) {
          throw new Error(`Packaged federation asset failed: ${url} (${response.status()}).`, {
            cause: failure,
          });
        }
        return response;
      };
      step = "verifying the packaged manifest, remote entry, and exposed chunks";
      const manifest = (await (await requireResponse(manifestUrl)).json()) as {
        metaData: { remoteEntry: { path: string; name: string } };
        exposes: Array<{ path: string; assets: { js: { sync: string[] } } }>;
      };
      const expose = installedFixture ? "./provider-v2" : checksFixture ? "./provider" : "./plugin";
      const provider = manifest.exposes.find((item) => item.path === expose);
      if (!provider?.assets.js.sync.length) {
        throw new Error(`The packaged ${providerName} manifest has no exposed plugin chunks.`);
      }
      const assets = [
        manifest.metaData.remoteEntry.path + manifest.metaData.remoteEntry.name,
        ...provider.assets.js.sync,
      ].map((asset) => new URL(asset, manifestUrl).href);
      for (const asset of assets) {
        if (!asset.startsWith(artifactBase)) {
          throw new Error(`The plugin artifact escaped ${artifactBase}: ${asset}.`);
        }
        await requireResponse(asset);
      }

      if (checksComposer) {
        step = "verifying the independent composer UI artifacts and CSS";
        const uiAssets: string[] = [];
        for (const name of ["composer-layout", "draft-action"]) {
          const uiManifestUrl = `t3code://app/federation/${name}/mf-manifest.json`;
          const uiManifest = (await (await requireResponse(uiManifestUrl)).json()) as {
            metaData: { remoteEntry: { path: string; name: string } };
            exposes: Array<{
              path: string;
              assets: { js: { sync: string[] }; css: { sync: string[] } };
            }>;
          };
          const ui = uiManifest.exposes.find((entry) => entry.path === "./ui");
          NodeAssert.ok(ui?.assets.js.sync.length, `${name} must expose real UI chunks.`);
          if (name === "composer-layout")
            NodeAssert.ok(ui.assets.css.sync.length, "The layout must deliver its own CSS.");
          const emitted = [
            uiManifest.metaData.remoteEntry.path + uiManifest.metaData.remoteEntry.name,
            ...ui.assets.js.sync,
            ...ui.assets.css.sync,
          ].map((asset) => new URL(asset, uiManifestUrl).href);
          for (const asset of emitted) {
            NodeAssert.ok(asset.startsWith(`t3code://app/federation/${name}/`));
            await requireResponse(asset);
          }
          uiAssets.push(uiManifestUrl, ...emitted);
        }
        const editor = page.getByTestId("composer-editor");
        const layout = page.getByTestId("federated-composer-layout");
        const compact = page.getByTestId("federated-composer-compact");
        const action = page.getByRole("button", { name: "Insert fixture draft", exact: true });
        const submit = page.getByRole("button", { name: "Submit message", exact: true });
        await layout.waitFor({ state: "visible" });
        await compact.waitFor({ state: "visible" });
        NodeAssert.equal(
          await layout.evaluate((element) =>
            getComputedStyle(element).getPropertyValue("--t3-composer-layout-loaded").trim(),
          ),
          "1",
        );
        NodeFS.mkdirSync(artifactsDir, { recursive: true });
        await page.screenshot({ path: NodePath.join(artifactsDir, "composer-before.png") });
        step = "editing the real host draft through the federated action";
        await action.click();
        await page
          .getByTestId("federated-composer-summary")
          .filter({ hasText: "22 characters" })
          .waitFor();
        NodeAssert.ok((await editor.textContent())?.includes("Federated draft action"));

        step = "retaining an attachment and rejecting a plugin validation marker";
        await editor.click();
        await editor.evaluate((element) => {
          const bytes = Uint8Array.from(
            atob(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
            ),
            (char) => char.charCodeAt(0),
          );
          const clipboardData = new DataTransfer();
          clipboardData.items.add(new File([bytes], "retained.png", { type: "image/png" }));
          element.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
          );
        });
        const image = page.getByRole("img", { name: "retained.png", exact: true });
        await image.waitFor({ state: "visible" });
        await editor.press("End");
        await page.keyboard.insertText(" [fixture-block]");
        await submit.click();
        const rejection = page.getByText(
          "Remove [fixture-block] before sending this fixture draft.",
          { exact: true },
        );
        await rejection.waitFor({ state: "visible" });
        await editor.press("End");
        await page.keyboard.insertText(" keyboard");
        await rejection.waitFor({ state: "hidden" });
        await editor.press("Enter");
        await rejection.waitFor({ state: "visible" });
        NodeAssert.ok((await editor.textContent())?.includes("[fixture-block]"));
        await page.screenshot({ path: NodePath.join(artifactsDir, "composer-composed.png") });

        step = "recovering a failed remote view without losing the draft or attachment";
        const retainedDraft = await editor.textContent();
        await editor.press("End");
        await page.keyboard.insertText(" [fixture-crash]");
        await layout.waitFor({ state: "detached" });
        await compact.waitFor({ state: "visible" });
        await image.waitFor({ state: "visible" });
        await action.waitFor({ state: "visible" });
        NodeAssert.ok((await editor.textContent())?.includes(retainedDraft ?? ""));
        await submit.click();
        await rejection.waitFor({ state: "visible" });
        await page.screenshot({ path: NodePath.join(artifactsDir, "composer-recovered.png") });
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "composer-plugins.json"),
          JSON.stringify(
            {
              assets: uiAssets,
              scriptPolicy,
              independentRemotes: 2,
              sharedHostDraft: true,
              typedValidation: ["button", "keyboard", "after-view-failure"],
              retainedAttachment: "retained.png",
              retainedDraft,
              primaryControlsRetained: await submit.isVisible(),
              expectedOutcome: true,
            },
            null,
            2,
          ),
        );
        console.log(
          "Packaged composer UI check passed: independent layout/action artifacts, CSS, validation, and retained draft/attachment verified.",
        );
      }

      if (checksFeature) {
        step = "verifying the paired feature artifact and authenticated thread query";
        const featureManifestUrl = "t3code://app/federation/thread-context/mf-manifest.json";
        const manifest = (await (await requireResponse(featureManifestUrl)).json()) as {
          metaData: { remoteEntry: { path: string; name: string } };
          exposes: Array<{
            path: string;
            assets: { js: { sync: string[] }; css: { sync: string[] } };
          }>;
        };
        const featureUi = manifest.exposes.find((entry) => entry.path === "./ui");
        NodeAssert.ok(
          featureUi?.assets.js.sync.length,
          "The feature must load its emitted UI chunks.",
        );
        NodeAssert.ok(featureUi.assets.css.sync.length, "The feature must load its emitted CSS.");
        const featureAssets = [
          manifest.metaData.remoteEntry.path + manifest.metaData.remoteEntry.name,
          ...featureUi.assets.js.sync,
          ...featureUi.assets.css.sync,
        ].map((asset) => new URL(asset, featureManifestUrl).href);
        for (const asset of featureAssets) {
          NodeAssert.ok(asset.startsWith("t3code://app/federation/thread-context/"));
          await requireResponse(asset);
        }
        const action = page.getByTestId("federated-thread-context");
        const editor = page.getByTestId("composer-editor");
        await action.waitFor({ state: "visible" });
        const expectedAvailable =
          !values["feature-server-unavailable"] && !values["feature-release-mismatch"];
        const before = await editor.textContent();
        NodeFS.mkdirSync(artifactsDir, { recursive: true });
        await page.screenshot({ path: NodePath.join(artifactsDir, "feature-before.png") });
        if (expectedAvailable) {
          NodeAssert.equal(await action.isEnabled(), true);
          await action.click();
          await page
            .getByTestId("federated-thread-context-status")
            .filter({ hasText: "Thread context inserted." })
            .waitFor();
          NodeAssert.ok((await editor.textContent())?.includes(`Thread: ${THREAD_TITLE}`));
          NodeAssert.ok((await editor.textContent())?.includes("Project: "));
          if (before) NodeAssert.ok((await editor.textContent())?.includes(before));
        } else {
          NodeAssert.equal(await action.isDisabled(), true);
          // Incompatible is advertised only after the server admits a live generation;
          // a broken v2 artifact must not pass by merely disabling the feature.
          const expectedStatus = values["feature-server-unavailable"]
            ? "Thread context is unavailable for this environment."
            : "Thread context needs a matching plugin release on this environment.";
          const status = page.getByTestId("federated-thread-context-status");
          await status.filter({ hasText: expectedStatus }).waitFor();
          NodeAssert.equal(await status.textContent(), expectedStatus);
          NodeAssert.equal(await editor.textContent(), before);
        }
        const layout = await page.waitForFunction(() => {
          const footer = document.querySelector('[data-chat-composer-footer="true"]');
          const item = document.querySelector('[data-testid="federated-thread-context-item"]');
          if (!(footer instanceof HTMLElement) || !(item instanceof HTMLElement)) return false;
          const elements = [
            ...Array.from(footer.querySelectorAll("button")).filter(
              (button) =>
                !item.contains(button) &&
                button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
            ),
            item,
          ];
          const bounds = elements.map((element) => {
            const rect = element.getBoundingClientRect();
            return {
              label: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            };
          });
          const overlaps = bounds.some((left, index) =>
            bounds
              .slice(index + 1)
              .some(
                (right) =>
                  Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x) >
                    1 &&
                  Math.min(left.y + left.height, right.y + right.height) -
                    Math.max(left.y, right.y) >
                    1,
              ),
          );
          const footerBounds = footer.getBoundingClientRect();
          const itemBounds = item.getBoundingClientRect();
          return !overlaps &&
            itemBounds.left >= footerBounds.left - 1 &&
            itemBounds.right <= footerBounds.right + 1
            ? { bounds, controlsDoNotOverlap: true }
            : false;
        });
        const layoutEvidence = await layout.jsonValue();
        await layout.dispose();
        await page.screenshot({ path: NodePath.join(artifactsDir, "feature-after.png") });
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-operation.json"),
          JSON.stringify(
            {
              assets: [featureManifestUrl, ...featureAssets],
              expectedAvailable,
              server: values["feature-server-unavailable"]
                ? "unavailable"
                : values["feature-release-mismatch"]
                  ? "release-mismatch"
                  : "matching",
              canonicalThreadTitle: THREAD_TITLE,
              authenticatedReadReachedServer: expectedAvailable,
              primaryControlsRetained: await page
                .getByRole("button", { name: "Submit message", exact: true })
                .isVisible(),
              existingDraftRetained: true,
              layout: layoutEvidence,
            },
            null,
            2,
          ),
        );
        console.log(
          `Packaged feature check passed: ${expectedAvailable ? "federated UI invoked the scoped Node query" : "incompatible server remained unavailable"}.`,
        );
      }

      step = "opening the saved provider account through desktop hash history";
      await page.goto("t3code://app/#/settings/providers", { timeout: STEP_TIMEOUT_MS });
      const settings = page.getByRole("dialog", { name: "Settings", exact: true });
      await settings.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      if (remoteFixture && fixtureArtifacts) {
        step = "managing the live provider in Settings";
        await settings.getByRole("button", { name: "Plugins", exact: true }).click();
        const plugins = page.getByRole("dialog", { name: "Provider plugins", exact: true });
        const fixture = plugins.getByRole("listitem").filter({ hasText: "t3/reference-provider" });
        await fixture.getByText("Reference Provider", { exact: true }).waitFor();
        await fixture.getByText("Example federated provider", { exact: false }).waitFor();
        await plugins.getByRole("button", { name: "Disable all" }).click();
        await fixture.getByText("Disabled", { exact: true }).waitFor();
        await plugins.getByRole("button", { name: "Roll back" }).click();
        await fixture.getByText("Enabled", { exact: true }).waitFor();
        const url = plugins.getByLabel("Plugin URL");
        await url.fill(fixtureArtifacts.providerUrl);
        await plugins.getByRole("button", { name: "Add plugin" }).click();
        await url.and(plugins.locator(":placeholder-shown")).waitFor();
        NodeFS.mkdirSync(artifactsDir, { recursive: true });
        await page.screenshot({ path: NodePath.join(artifactsDir, "provider-plugins.png") });
        await plugins.getByRole("button", { name: "Done" }).click();
        await plugins.waitFor({ state: "hidden" });
      }
      await settings.getByRole("button", { name: `Select ${accountName}`, exact: true }).click();
      const fieldNames = checksFixture ? ["Endpoint", "Model", "Account note"] : [];
      if (expectedAvailable) {
        const expectedValues = checksFixture
          ? ["fixture://saved-endpoint", "saved-model", "Keep this account across plugin restarts."]
          : [];
        for (const [index, name] of fieldNames.entries()) {
          const field = settings.getByRole("textbox", { name, exact: true });
          await field.waitFor({ state: "visible" });
          NodeAssert.equal(await field.inputValue(), expectedValues[index]);
          await field.scrollIntoViewIfNeeded();
        }
      } else {
        const reason = checksFixture
          ? "The client and device need the same provider plugin release."
          : "This provider's plugin is unavailable on this device.";
        await settings.getByText(reason).first().waitFor({ state: "visible" });
        await settings.getByText(reason).last().scrollIntoViewIfNeeded();
        for (const name of fieldNames) {
          NodeAssert.equal(await settings.getByRole("textbox", { name, exact: true }).count(), 0);
        }
        NodeAssert.equal(
          await settings
            .getByRole("switch", { name: `Enable ${accountName}`, exact: true })
            .isEnabled(),
          false,
        );
      }
      const savedSettings = JSON.parse(
        NodeFS.readFileSync(NodePath.join(t3Home, "userdata/settings.json"), "utf8"),
      ) as { providerInstances: typeof seededAccounts };
      NodeAssert.deepStrictEqual(
        savedSettings.providerInstances[accountId],
        seededAccounts[accountId],
      );
      NodeFS.mkdirSync(artifactsDir, { recursive: true });
      const evidenceName = `federated-${providerName}`;
      await page.screenshot({ path: NodePath.join(artifactsDir, `${evidenceName}-account.png`) });

      step = "checking provider discovery in the existing add-provider dialog";
      await settings.getByRole("button", { name: "Add provider", exact: true }).first().click();
      const dialog = page.getByRole("dialog", { name: "Add provider", exact: true });
      await dialog.waitFor({ state: "visible" });
      const option = dialog.getByRole("radio", { name: providerLabel, exact: true });
      const showMore = dialog.getByRole("button", { name: "Show more", exact: true });
      if (!(await option.isVisible()) && (await showMore.isVisible())) await showMore.click();
      if (expectedAvailable) {
        await option.click();
        await dialog.getByRole("button", { name: "Next", exact: true }).click();
        await dialog.getByRole("button", { name: "Next", exact: true }).click();
        await (
          checksFixture
            ? dialog.getByRole("textbox", { name: fieldNames[0]!, exact: true })
            : dialog.getByText(
                "This driver has no required configuration. You can add the instance now.",
              )
        ).waitFor({ state: "visible" });
        await page.screenshot({ path: NodePath.join(artifactsDir, `${evidenceName}-add.png`) });
      } else {
        NodeAssert.equal(
          await option.count(),
          0,
          "Unavailable plugins must not offer new accounts.",
        );
      }
      if (
        failedRequests.length > 0 ||
        rendererErrors.some(
          (error) => error.includes("Provider plugin '") && error.includes("is unavailable"),
        )
      ) {
        throw new Error(`The browser artifact failed to load. ${failedRequests.join("\n")}`);
      }

      step = "verifying the packaged server selected the expected plugin releases";
      const serverSpans = NodeFS.readFileSync(
        NodePath.join(t3Home, "userdata/logs/server.trace.ndjson"),
        "utf8",
      )
        .split("\n")
        // The server can be appending its next record while this read takes place.
        .slice(0, -1)
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly type: string;
              readonly name: string;
              readonly exit: { readonly _tag: string; readonly cause?: string };
            },
        )
        .filter((record) => record.type === "effect-span");
      if (checksFeature) {
        const featureCalls = serverSpans.filter((span) => span.name === "FeatureRuntime.invoke");
        const featureReads = serverSpans.filter(
          (span) => span.name === "ThreadContextFeature.read",
        );
        const expectedAvailable =
          !values["feature-server-unavailable"] && !values["feature-release-mismatch"];
        if (expectedAvailable) {
          NodeAssert.ok(featureCalls.some((span) => span.exit._tag === "Success"));
          NodeAssert.ok(featureReads.some((span) => span.exit._tag === "Success"));
        } else {
          NodeAssert.equal(
            featureCalls.length,
            0,
            "Unavailable features must not send an invocation.",
          );
          NodeAssert.equal(
            featureReads.length,
            0,
            "Unavailable features must not enter the handler.",
          );
        }
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-server-trace.json"),
          JSON.stringify({ expectedAvailable, calls: featureCalls, reads: featureReads }, null, 2),
        );
      }
      const releaseLoads = serverSpans.filter(
        (span) => span.name === "ProviderPlugins.loadRelease",
      );
      const targetCreation = checksFixture ? "FixtureDriver.create" : "CursorDriver.create";
      const otherCreation = checksFixture ? "CursorDriver.create" : "FixtureDriver.create";
      const creations = serverSpans.filter((span) => span.name === targetCreation);
      const otherCreations = serverSpans.filter((span) => span.name === otherCreation);
      const remoteDefects = serverSpans.filter(
        ({ exit }) =>
          exit._tag === "Failure" &&
          /\b(?:TypeError|ReferenceError):/.test(exit.cause ?? "") &&
          /remoteEntry\.js|__federation_expose_/.test(exit.cause ?? ""),
      );
      const successfulLoads = releaseLoads.filter((span) => span.exit._tag === "Success").length;
      const failedLoads = releaseLoads.filter((span) => span.exit._tag === "Failure").length;
      const expectedLoads = stockFixture ? 1 : 2;
      const expectedOutcome =
        releaseLoads.length === expectedLoads &&
        successfulLoads === (expectedServerAvailable ? expectedLoads : 1) &&
        failedLoads === (expectedServerAvailable ? 0 : 1) &&
        (expectedServerAvailable
          ? creations.length > 0 && creations.every((span) => span.exit._tag === "Success")
          : creations.length === 0) &&
        (stockFixture ||
          (otherCreations.length > 0 &&
            otherCreations.every((span) => span.exit._tag === "Success")));
      const serverTrace = [...releaseLoads, ...creations, ...otherCreations, ...remoteDefects].map(
        ({ name, exit }) => ({ name, exit }),
      );
      NodeFS.writeFileSync(
        NodePath.join(artifactsDir, `${evidenceName}.json`),
        JSON.stringify(
          {
            manifest: manifestUrl,
            assets,
            scriptPolicy,
            settingsFields: fieldNames,
            accountId,
            retainedAccount: savedSettings.providerInstances[accountId],
            serverAvailable: expectedServerAvailable,
            clientCompatible: expectedAvailable,
            server: expectedAvailable
              ? "available"
              : checksFixture
                ? "release-mismatch"
                : "unavailable",
            expectedOutcome,
            serverTrace,
          },
          null,
          2,
        ),
      );
      if (remoteDefects.length > 0 || !expectedOutcome) {
        throw new Error(
          `The packaged server did not report the expected plugin outcome; see ${evidenceName}.json.`,
        );
      }
      console.log(
        `Packaged ${providerName} check passed: real browser artifacts and saved account verified; ${expectedAvailable ? "matching release usable in Settings" : "unavailable release safely retained"}.`,
      );
    }
  } catch (error) {
    console.error(`Renderer URL: ${page.url()}`);
    try {
      NodeFS.mkdirSync(artifactsDir, { recursive: true });
      await page.screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 });
    } catch (artifactError) {
      console.error("Could not save the smoke check screenshot.", artifactError);
    }
    throw error;
  }
  console.log("Desktop launch check passed: the app opened and showed the seeded thread.");
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  try {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    if (rendererErrors.length > 0) {
      NodeFS.writeFileSync(
        NodePath.join(artifactsDir, "renderer-errors.log"),
        rendererErrors.join("\n"),
      );
      console.error(rendererErrors.join("\n"));
    }
    const logs = NodePath.join(t3Home, "userdata/logs");
    if (NodeFS.existsSync(logs)) {
      NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
      const serverLog = NodePath.join(logs, "server-child.log");
      if (NodeFS.existsSync(serverLog)) {
        console.error("\nLast backend output (server-child.log):");
        console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
      }
    }
  } catch (artifactError) {
    console.error("Could not save smoke check artifacts.", artifactError);
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    // Let the app quit cleanly, but a hung app never does; kill it so the job does not wait.
    const exited = new Promise((resolve) => child?.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    child.kill("SIGKILL");
  }
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  await fixtureArtifacts?.close();
  await featureArtifacts?.close();
}
