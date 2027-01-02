import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InstalledBrowser } from "@t3tools/contracts/browserImport";
import type { ExternalBrowserHostSummary } from "@t3tools/contracts/externalBrowser";
import { expect, it } from "vite-plus/test";

import {
  type BrowserEntry,
  groupBrowsers,
  planBrowserPairing,
  remoteInstallCommand,
} from "./externalBrowsers.ts";

const local = EnvironmentId.make("env-local");
const nucbox = EnvironmentId.make("env-nucbox");

const source = (id: InstalledBrowser["id"], name: string): InstalledBrowser => ({ id, name });

const host = (
  clientId: string,
  fields: Partial<ExternalBrowserHostSummary>,
): ExternalBrowserHostSummary => ({
  clientId,
  sessionId: `session-${clientId}`,
  label: "Firefox on macOS",
  browserName: "Firefox",
  os: "macOS",
  loopbackShared: false,
  connectedAt: "2026-12-14T00:00:00.000Z",
  tabs: [],
  pendingApprovals: [],
  ...fields,
});

it("tells browsers apart by their own id, and an installed one by its product", () => {
  const named = { browserName: "Work", label: "Work on macOS" };
  const rows = groupBrowsers(
    [source("chrome", "Chrome"), source("firefox", "Firefox")],
    [
      {
        environmentId: local,
        local: true,
        hosts: [
          host("work", {
            ...named,
            loopbackShared: true,
            productName: "Google Chrome",
            instanceId: "1",
          }),
        ],
      },
      {
        environmentId: nucbox,
        local: false,
        hosts: [
          host("work-there", { ...named, productName: "Chrome", instanceId: "1" }),
          // Other computers' browsers, which only look like the ones here.
          host("twin", { ...named, productName: "Chrome", instanceId: "2" }),
          host("firefox", { browserName: "Firefox", productName: "Firefox", instanceId: "3" }),
        ],
      },
    ],
  );
  expect(
    rows.map((row) => [
      row.name,
      row.detail,
      row.source?.id,
      row.connections.map(({ host }) => host.clientId),
    ]),
  ).toEqual([
    ["Chrome", "Work", "chrome", ["work", "work-there"]],
    ["Firefox", null, "firefox", []],
    ["Work", "Chrome · macOS", undefined, ["twin"]],
    ["Firefox", "macOS", undefined, ["firefox"]],
  ]);
});

it("gives a command to pipe into a shell only over an encrypted connection", () => {
  expect(remoteInstallCommand("https://nuc.example", "firefox")).toMatch(
    /^curl -fsSL https:\/\/nuc\.example\/\S+firefox\.sh \| sh$/,
  );
  expect(remoteInstallCommand("http://192.168.1.20:3773", "firefox")).toBeNull();
});

it("sets a browser up with every environment it may pair, and adds later ones only when picked", () => {
  const blocked = EnvironmentId.make("env-relay");
  const environments = [
    { environmentId: local, label: "Mac", local: true, blocked: null, canRevoke: true },
    { environmentId: nucbox, label: "Nucbox", local: false, blocked: null, canRevoke: true },
    { environmentId: blocked, label: "Relay", local: false, blocked: "relay", canRevoke: true },
  ] as const;
  const [fresh] = groupBrowsers([source("chrome", "Chrome")], []);
  const plan = (
    entry: BrowserEntry,
    picked: ReadonlyMap<EnvironmentId, boolean> = new Map(),
    launchable = true,
  ) => {
    const { rows, extra, canPair } = planBrowserPairing(entry, environments, {
      launchable,
      picked,
    });
    return [rows.map((row) => row.checked), extra.map(({ label }) => label), canPair];
  };
  expect(plan(fresh!)).toEqual([[true, true, false], ["Nucbox"], true]);
  expect(plan(fresh!, new Map([[nucbox, false]]))).toEqual([[true, false, false], [], true]);
  expect(plan(fresh!, new Map(), false)).toEqual([[false, false, false], [], false]);

  const paired = { ...fresh!, connections: [{ environmentId: local, host: host("chrome", {}) }] };
  expect(plan(paired)).toEqual([[false, false, false], [], false]);
  expect(plan(paired, new Map([[nucbox, true]]))).toEqual([[false, true, false], ["Nucbox"], true]);
});
