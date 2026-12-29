import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InstalledBrowser } from "@t3tools/contracts/browserImport";
import type { ExternalBrowserHostSummary } from "@t3tools/contracts/externalBrowser";
import { expect, it } from "vite-plus/test";

import { groupBrowsers, remoteInstallCommand } from "./externalBrowsers.logic";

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
    rows.map((row) => [row.name, row.source?.id, row.connections.map(({ host }) => host.clientId)]),
  ).toEqual([
    ["Chrome", "chrome", ["work", "work-there"]],
    ["Firefox", "firefox", []],
    ["Work", undefined, ["twin"]],
    ["Firefox", undefined, ["firefox"]],
  ]);
});

it("gives a command to pipe into a shell only over an encrypted connection", () => {
  expect(remoteInstallCommand("https://nuc.example", "firefox")).toMatch(
    /^curl -fsSL https:\/\/nuc\.example\/\S+firefox\.sh \| sh$/,
  );
  expect(remoteInstallCommand("http://192.168.1.20:3773", "firefox")).toBeNull();
});
