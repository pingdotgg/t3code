import {
  EnvironmentId,
  type LabServantEnabledSnapshot,
  type LabServantImportCandidate,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  command: null as unknown as (input: {
    readonly input: { readonly _tag: string; readonly paths?: ReadonlyArray<string> };
  }) => Promise<unknown>,
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => state.command) as never,
}));
vi.mock(import("../settings/useScopedSettings"), async (original) => ({
  ...(await original()),
  useUpdateScopedSettings: (() => vi.fn()) as never,
}));

import { LabServantImportCard } from "./LabServantImportCard";

const environmentId = EnvironmentId.make("laptop");
const DEFAULT = "/Users/someone/Library/Application Support/LS Manager Projects/state.json";
const CUSTOM = "/backups/ls-manager/state.json";

const candidate = (path: string, environments: number): LabServantImportCandidate => ({
  path,
  version: 4,
  modifiedAt: "2026-11-20T09:00:00.000Z",
  environments,
  inferredRoot: "/work/envs",
  inferredSource: "/work/envs/labservant",
  lockHeld: false,
});

const snapshot: LabServantEnabledSnapshot = {
  enabled: true,
  configured: { ok: true },
  capabilities: {
    platform: "darwin",
    herd: true,
    tablePlus: true,
    finder: true,
    mysqlClient: true,
    clone: "clonefile",
  },
  importNeeded: true,
  source: { path: "/work/envs/labservant", ready: true, siteUrl: null },
  environments: [],
  jobs: [],
  tasks: [],
};

const lookup = (candidates: ReadonlyArray<LabServantImportCandidate>) =>
  AsyncResult.success({ _tag: "importCandidates", candidates, defaultPath: DEFAULT });

describe("LabServantImportCard", () => {
  it("keeps a typed state file when the first lookup answers after it", async () => {
    let releaseFirst!: (value: unknown) => void;
    const first = new Promise((done) => {
      releaseFirst = done;
    });
    state.command = vi.fn(async ({ input }) => {
      if (input._tag !== "importCandidates") return AsyncResult.success({ _tag: "done" });
      return (input.paths ?? []).includes(CUSTOM)
        ? lookup([candidate(DEFAULT, 2), candidate(CUSTOM, 7)])
        : first;
    });
    await using _screen = await render(
      <LabServantImportCard environmentId={environmentId} snapshot={snapshot} />,
    );

    await userEvent.fill(
      page.getByRole("textbox", { name: "Another LS Manager state file" }),
      CUSTOM,
    );
    await userEvent.click(page.getByRole("button", { name: "Look" }));
    await expect
      .element(page.getByRole("combobox", { name: "LS Manager state file" }))
      .toHaveTextContent(CUSTOM);

    // act() flushes whatever the late first lookup would render.
    await act(async () => {
      releaseFirst(lookup([candidate(DEFAULT, 2)]));
      await first;
    });
    await expect
      .element(page.getByRole("combobox", { name: "LS Manager state file" }))
      .toHaveTextContent(CUSTOM);
    // The typed file's details stay, so a dry run can still use it.
    await expect.element(page.getByText("7", { exact: true })).toBeVisible();
  });
});
