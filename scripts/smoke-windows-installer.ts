// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Installs the NSIS build on Windows, launches the installed app against a seeded isolated
// T3CODE_HOME, creates and runs a bot through the UI, then uninstalls and checks nothing is
// left behind. Refuses to run when a SimplyCode install already exists, and never touches
// the developer's real state in ~/.simplycode.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const BOT_NAME = "Smoke bot";
const BOT_PROMPT = "Reply with the single word OK.";
const STEP_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 300_000;
const UNINSTALL_TIMEOUT_MS = 180_000;

const { values } = NodeUtil.parseArgs({
  options: {
    installer: { type: "string" },
    "expect-version": { type: "string" },
    "artifacts-dir": { type: "string" },
    provider: { type: "string" },
  },
});
if (!values.installer || !values["expect-version"]) {
  throw new Error(
    "Usage: smoke-windows-installer.ts --installer <exe> --expect-version <v> [--artifacts-dir <dir>] [--provider <driver>]",
  );
}
const installerPath = NodePath.resolve(values.installer);
const expectVersion = values["expect-version"];
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "windows-installer-smoke");
const providerDriver = values.provider;

const installDir = NodePath.join(NodeOS.homedir(), "AppData/Local/Programs/SimplyCode");
const userDataDir = NodePath.join(NodeOS.homedir(), "AppData/Roaming/SimplyCode");
const startMenuDir = NodePath.join(
  NodeOS.homedir(),
  "AppData/Roaming/Microsoft/Windows/Start Menu/Programs",
);

const log = (message: string) => console.log(`[smoke] ${message}`);

function regQuery(key: string): string {
  try {
    return NodeChildProcess.execFileSync("reg.exe", ["query", key, "/s"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

function findUninstallEntries(): Array<{ key: string; displayName: string; version: string }> {
  const entries: Array<{ key: string; displayName: string; version: string }> = [];
  for (const root of [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ]) {
    const out = regQuery(root);
    // Split into per-key sections; each starts with the full key path on its own line.
    for (const section of out.split(/\r?\n(?=HKEY_)/)) {
      if (!/simplycode/i.test(section)) continue;
      const key = section.split(/\r?\n/, 1)[0]?.trim() ?? "";
      const name = /DisplayName\s+REG_SZ\s+(.+)/.exec(section)?.[1]?.trim() ?? "";
      const version = /DisplayVersion\s+REG_SZ\s+(.+)/.exec(section)?.[1]?.trim() ?? "";
      entries.push({ key, displayName: name, version });
    }
  }
  return entries;
}

function startMenuShortcuts(): Array<string> {
  const found: Array<string> = [];
  const walk = (dir: string) => {
    if (!NodeFS.existsSync(dir)) return;
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (/simplycode/i.test(entry.name)) found.push(full);
        walk(full);
      } else if (/simplycode.*\.lnk$/i.test(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(startMenuDir);
  return found;
}

function findConflictingInstances(): Array<string> {
  const script =
    "Get-CimInstance Win32_Process | " +
    "Where-Object { $_.Name -match '^SimplyCode' -and $_.ExecutablePath -notlike '" +
    installDir.replace(/'/g, "''") +
    "*' } | Select-Object -ExpandProperty Name";
  try {
    const out = NodeChildProcess.execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", script],
      {
        encoding: "utf8",
      },
    );
    return [
      ...new Set(
        out
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      ),
    ];
  } catch {
    return [];
  }
}

function killInstalledAppProcesses(): void {
  // Only processes running from the smoke install dir; anything else is the user's own.
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='SimplyCode.exe'\" | " +
    `Where-Object { $_.ExecutablePath -like '${installDir.replace(/'/g, "''")}*' } | ` +
    "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  try {
    NodeChildProcess.execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
      stdio: "ignore",
    });
  } catch {
    // best effort only
  }
}

function runProcess(
  exe: string,
  args: Array<string>,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(exe, args, { env, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code }));
  });
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (performance.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}.`);
    }
    await NodeTimersPromises.setTimeout(1_000);
  }
}

async function screenshot(page: Page, name: string): Promise<string> {
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  const target = NodePath.join(artifactsDir, name);
  await page.screenshot({ path: target, timeout: 10_000 }).catch(() => {});
  return target;
}

let step = "guarding against an existing install";
let app: ElectronApplication | undefined;
let installedByUs = false;
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-installer-smoke-"));
const t3Home = NodePath.join(home, "simplycode");
const userDataExistedBefore = NodeFS.existsSync(userDataDir);
const installExistedBefore = NodeFS.existsSync(installDir);

const uninstall = async (): Promise<void> => {
  const uninstaller = NodePath.join(installDir, "Uninstall SimplyCode.exe");
  if (!NodeFS.existsSync(uninstaller)) return;
  log("uninstalling silently");
  const env = { ...process.env, T3CODE_HOME: t3Home, T3CODE_DISABLE_AUTO_UPDATE: "true" };
  await runProcess(uninstaller, ["/S"], env);
  // NSIS uninstallers re-spawn themselves from a temp copy, so the first process exiting
  // means nothing. Files disappear before the final registry cleanup, so wait for the
  // whole thing: install dir gone and every uninstall entry removed.
  await waitFor(
    () => !NodeFS.existsSync(installDir) && findUninstallEntries().length === 0,
    UNINSTALL_TIMEOUT_MS,
    "the install directory and uninstall registry entry to be removed",
  );
};

// Scrub electron-hostile vars once so the installer's auto-launch inherits them clean too.
delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.ELECTRON_NO_ASAR;
delete process.env.NODE_OPTIONS;

try {
  if (!NodeFS.existsSync(installerPath)) {
    throw new Error(`Installer not found: ${installerPath}`);
  }
  const before = findUninstallEntries();
  if (before.length > 0 || installExistedBefore) {
    throw new Error(
      `SimplyCode is already installed (${before.map((entry) => entry.key).join(", ") || installDir}); refusing to touch it.`,
    );
  }
  log("no existing install; proceeding");

  step = "guarding against a conflicting running instance";
  // Another running SimplyCode holds the profile's single-instance mutex; launches would quit.
  const conflicting = findConflictingInstances();
  if (conflicting.length > 0) {
    throw new Error(
      `A running SimplyCode holds the single-instance lock: ${conflicting.join(", ")}. ` +
        "Close it before running this smoke; launching would quit immediately.",
    );
  }

  NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
  if (providerDriver) {
    // Make the requested provider available on the fresh profile: an explicit enabled
    // instance, plus the cheapest model as the default selection so the bot form validates
    // without picking anything. The CLI's own auth lives outside T3CODE_HOME (~/.claude),
    // so the isolated server still sees the authenticated provider.
    const cheapestModel = providerDriver === "claude" ? "claude-haiku-4-5" : undefined;
    NodeFS.writeFileSync(
      NodePath.join(t3Home, "userdata/settings.json"),
      `${JSON.stringify({
        providerInstances: {
          [providerDriver]: { driver: providerDriver, enabled: true },
        },
        ...(cheapestModel
          ? { defaultModelSelection: { instanceId: providerDriver, model: cheapestModel } }
          : {}),
      })}\n`,
    );
    log(`seeded settings.json with ${providerDriver} enabled`);
  }

  step = "installing silently";
  log(`running ${installerPath} /S`);
  const installEnv = {
    ...process.env,
    T3CODE_HOME: t3Home,
    T3CODE_DISABLE_AUTO_UPDATE: "true",
  };
  const installResult = await Promise.race([
    runProcess(installerPath, ["/S"], installEnv),
    NodeTimersPromises.setTimeout(INSTALL_TIMEOUT_MS, { code: null as number | null }),
  ]);
  if (installResult.code !== 0) {
    throw new Error(`Installer exited with code ${installResult.code ?? "timeout"}.`);
  }
  installedByUs = true;
  await waitFor(
    () =>
      NodeFS.existsSync(NodePath.join(installDir, "SimplyCode.exe")) &&
      NodeFS.existsSync(NodePath.join(installDir, "Uninstall SimplyCode.exe")),
    60_000,
    "the installed executable and uninstaller",
  );
  log("install finished; verifying payload");

  step = "checking the uninstall registry entry";
  const entries = findUninstallEntries();
  if (entries.length === 0) {
    throw new Error("No uninstall registry entry was written.");
  }
  const entry = entries[0]!;
  if (entry.version !== expectVersion) {
    throw new Error(
      `Uninstall entry DisplayVersion is '${entry.version}', expected '${expectVersion}'.`,
    );
  }
  log(`uninstall entry ok: ${entry.displayName} ${entry.version}`);

  step = "checking the update feed";
  const updateYaml = NodePath.join(installDir, "resources/app-update.yml");
  const updateConfig = NodeFS.readFileSync(updateYaml, "utf8");
  for (const expected of ["provider: github", "owner: kodji7202-code", "repo: simplycode"]) {
    if (!updateConfig.includes(expected)) {
      throw new Error(`resources/app-update.yml is missing '${expected}':\n${updateConfig}`);
    }
  }
  log("update feed points at kodji7202-code/simplycode on github");

  // The one-click installer auto-launches the app when it finishes; it inherited our isolated
  // T3CODE_HOME, but it holds the single-instance lock, so it has to go before the controlled
  // launch below.
  killInstalledAppProcesses();
  await NodeTimersPromises.setTimeout(2_000);

  step = "launching the installed app";
  log("launching the installed SimplyCode.exe with playwright");
  // ELECTRON_RUN_AS_NODE leaks into shells from tooling chains and makes the app start as a
  // plain Node interpreter; NODE_OPTIONS and ELECTRON_NO_ASAR likewise corrupt the launch.
  const launchEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) launchEnv[key] = value;
  }
  launchEnv.T3CODE_HOME = t3Home;
  launchEnv.T3CODE_DISABLE_AUTO_UPDATE = "true";
  app = await _electron.launch({
    executablePath: NodePath.join(installDir, "SimplyCode.exe"),
    args: ["--no-sandbox"],
    env: launchEnv,
    timeout: STEP_TIMEOUT_MS,
  });
  step = "waiting for the first window";
  const page = await app.firstWindow({ timeout: STEP_TIMEOUT_MS });

  const failWithScreenshot = async (error: unknown): Promise<never> => {
    await screenshot(page, `failure-${step}.png`);
    throw error;
  };

  try {
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    await page
      .locator("li[data-thread-item]", { hasText: THREAD_TITLE })
      .waitFor({ timeout: STEP_TIMEOUT_MS });
    log("seeded thread visible");

    step = "opening the Bots section";
    // A fresh isolated profile has no provider configured, so the app pushes the provider
    // onboarding modal over whatever is open. Dismiss it before driving the Bots UI.
    for (let dismiss = 0; dismiss < 3; dismiss++) {
      const providerModal = await page
        .getByText("Or choose from ACP Registry")
        .isVisible()
        .catch(() => false);
      if (!providerModal) break;
      await page.keyboard.press("Escape");
      await NodeTimersPromises.setTimeout(700);
    }
    const sectionSwitch = page.getByRole("group", { name: "App section" });
    await sectionSwitch.getByRole("button", { name: "Bots" }).click({ timeout: 15_000 });

    step = "checking the Bots section renders";
    await page.getByRole("button", { name: "New bot" }).first().waitFor({ timeout: 15_000 });
    log("bots page renders");
    if (!providerDriver) {
      log("bot steps skipped: no provider configured (pass --provider)");
    } else {
      step = "creating the bot";
      await page.getByRole("button", { name: "New bot" }).first().click({ timeout: 15_000 });
      await page.locator("#bot-name").fill(BOT_NAME, { timeout: 15_000 });
      const projectSelect = page.locator("#bot-project");
      const projectText = await projectSelect.innerText().catch(() => "(no project select)");
      log(`bot dialog project select shows: ${projectText.trim() || "(empty)"}`);
      // Diagnostic: dump the dialog surface so a validation failure shows what the form saw.
      await NodeTimersPromises.setTimeout(3_000);
      const dialogSurface = await page
        .locator("body")
        .innerText()
        .catch(() => "");
      log(
        `bot dialog surface: ${dialogSurface
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
          .slice(-30)
          .join(" | ")}`,
      );
      // The dialog validates against live provider instances, which the server probes
      // asynchronously after startup; on Windows the native CLI startup can take a minute.
      // The Thinking section only renders once a model selection resolves, so it is the
      // exact readiness signal. Until then a submit is rejected with "Bot is incomplete".
      await page
        .getByText("Thinking", { exact: true })
        .first()
        .waitFor({ timeout: 150_000 })
        .catch(() => log("model selection never resolved before submit; trying anyway"));
      log("model selection resolved; submitting");
      const createButton = page.getByRole("button", { name: "Create bot" });
      let submitted = false;
      for (let attempt = 0; attempt < 15 && !submitted; attempt++) {
        await createButton.click({ timeout: 15_000 });
        await NodeTimersPromises.setTimeout(4_000);
        submitted = !(await createButton.isVisible().catch(() => false));
        if (!submitted) log("bot submit rejected (providers not ready yet); retrying");
      }
      if (!submitted) {
        const surface = await page
          .locator("body")
          .innerText()
          .catch(() => "");
        const complaints = surface
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => /could not|incomplete|cannot|error|denied|permission/i.test(line));
        throw new Error(
          `Bot creation never succeeded; complaints: ${complaints.join(" | ") || "(none visible)"}`,
        );
      }
      step = "waiting for the bot to appear";
      await page.getByText(BOT_NAME).first().waitFor({ timeout: 20_000 });
      const botListShot = await screenshot(page, "bot-created.png");
      log(`bot created; screenshot at ${botListShot}`);

      step = "running the bot";
      const composer = page.locator("textarea").last();
      await composer.fill(BOT_PROMPT, { timeout: 15_000 });
      await page.getByRole("button", { name: "Send", exact: true }).click({ timeout: 15_000 });
      step = "waiting for the bot thread";
      const expectedTitle = `${BOT_NAME}: ${BOT_PROMPT}`;
      await page
        .getByText(expectedTitle, { exact: false })
        .first()
        .waitFor({ timeout: STEP_TIMEOUT_MS });
      log("bot thread appeared");
      step = "waiting for the assistant reply";
      // Wait for the assistant's reply: a markdown block whose content is just the word the
      // prompt asked for. Approval requests mean the approval mode is wrong: decline and fail.
      const replyDeadline = performance.now() + 120_000;
      let replySeen = false;
      while (performance.now() < replyDeadline && !replySeen) {
        const approvalButton = page.getByRole("button", { name: /decline|deny|reject/i }).first();
        if (await approvalButton.isVisible().catch(() => false)) {
          await approvalButton.click().catch(() => {});
          throw new Error(
            "An approval request appeared even though approval mode is 'ask' with no tools needed; declined it.",
          );
        }
        const copies = await page
          .locator("[data-markdown-copy]")
          .evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute("data-markdown-copy") ?? ""),
          );
        replySeen = copies.some((copy) => /^ok\b/i.test(copy.trim()) && copy.trim().length < 12);
        if (!replySeen) await NodeTimersPromises.setTimeout(2_000);
      }
      if (!replySeen) {
        const threadText = await page
          .locator("body")
          .innerText()
          .catch(() => "");
        const lines = threadText
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        log(`no assistant reply within 2 minutes; thread shows: ${lines.slice(-15).join(" | ")}`);
        throw new Error("The bot thread never showed an assistant reply within 2 minutes.");
      }
      log("assistant reply seen");
      await NodeTimersPromises.setTimeout(2_000);
      const threadShot = await screenshot(page, "bot-thread.png");
      log(`bot thread screenshot at ${threadShot}`);
    }
  } catch (error) {
    await failWithScreenshot(error);
  }
} catch (error) {
  console.error(`Installer smoke failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  const logs = NodePath.join(t3Home, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
    const serverLog = NodePath.join(logs, "server-child.log");
    if (NodeFS.existsSync(serverLog)) {
      console.error("\nLast backend output (server-child.log):");
      console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
    }
  }
  process.exitCode = 1;
} finally {
  if (app) {
    const child = app.process();
    const closed = app.close().catch(() => {});
    await Promise.race([closed, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    child.kill("SIGKILL");
  }
  killInstalledAppProcesses();
  if (installedByUs) {
    try {
      await uninstall();
      log("uninstall finished");
    } catch (error) {
      console.error(
        `Uninstall failed: ${error instanceof Error ? error.message : error}. Manual cleanup of ${installDir} is needed.`,
      );
      process.exitCode = 1;
    }
  }
  if (installedByUs) {
    // Verify nothing is left behind; leftovers are a failure either way.
    const leftovers: Array<string> = [];
    if (NodeFS.existsSync(installDir)) leftovers.push(`install dir ${installDir}`);
    if (findUninstallEntries().length > 0) leftovers.push("uninstall registry entry");
    const shortcuts = startMenuShortcuts();
    if (shortcuts.length > 0) leftovers.push(`start menu shortcuts: ${shortcuts.join(", ")}`);
    if (!userDataExistedBefore && NodeFS.existsSync(userDataDir)) {
      // The uninstaller deliberately keeps user data; the smoke removes it because it only
      // exists because of the smoke install.
      NodeFS.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 });
      if (NodeFS.existsSync(userDataDir)) leftovers.push(`user data ${userDataDir}`);
    }
    if (leftovers.length > 0) {
      console.error(`Leftovers after uninstall: ${leftovers.join("; ")}`);
      process.exitCode = 1;
    } else {
      log("no leftovers: install dir, registry entry, shortcuts and user data are gone");
    }
  }
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  if (process.exitCode !== 1) {
    log("installer smoke passed");
  }
}
