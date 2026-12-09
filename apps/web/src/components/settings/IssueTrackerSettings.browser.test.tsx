import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { IssueTrackerSettings } from "./IssueTrackerSettings";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  connections: null as unknown,
}));

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: () => null,
  usePrimaryEnvironmentId: () => null,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: state.connections,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../state/entities"), () => ({
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: () => true,
}));

const environmentId = "env-1" as never;

/** The credential input the row's "Personal API key" label points at. */
function linearCredentialInput() {
  const label = [...document.querySelectorAll("label")].find(
    (element) => element.textContent === "Personal API key",
  );
  const inputId = label?.getAttribute("for");
  return inputId === null || inputId === undefined ? null : document.getElementById(inputId);
}

describe("IssueTrackerSettings deep link", () => {
  it("expands the named tracker's row and focuses its credential field", async () => {
    using _setupState = setup("issue-tracker-linear");
    await using screen = await render(<IssueTrackerSettings environmentId={environmentId} />);
    // The expanded row mounts its credential input; the toggle button confirms it opened.
    await expect
      .element(screen.getByRole("button", { name: "Toggle Linear details" }))
      .toHaveAttribute("aria-expanded", "true");
    // The row's credential input mounts with the expand, so it is focused once it exists.
    await act(() => Promise.resolve());
    expect(document.activeElement).toBe(linearCredentialInput());
  });

  it("keeps a tracker that is not named collapsed", async () => {
    using _setupState = setup("issue-tracker-jira");
    await using screen = await render(<IssueTrackerSettings environmentId={environmentId} />);
    await expect
      .element(screen.getByRole("button", { name: "Toggle Linear details" }))
      .toHaveAttribute("aria-expanded", "false");
    // The collapsed row keeps its content mounted but hidden, so the credential is not focused.
    expect(document.activeElement).not.toBe(linearCredentialInput());
  });

  it("expands only the first account row for the kind-level deep link", async () => {
    using _setupState = setupWithAccount("issue-tracker-linear");
    await using _screen = await render(<IssueTrackerSettings environmentId={environmentId} />);
    // The primary and the account row each own one unique target id.
    expect(document.querySelectorAll("#issue-tracker-linear")).toHaveLength(1);
    expect(document.querySelectorAll("#issue-tracker-linear-acct-2")).toHaveLength(1);
    // The deep link expands and focuses only the primary row's credential.
    const primaryToggle = document.querySelector<HTMLButtonElement>(
      "#issue-tracker-linear button[aria-label^='Toggle Linear details']",
    );
    const accountToggle = document.querySelector<HTMLButtonElement>(
      "#issue-tracker-linear-acct-2 button[aria-label^='Toggle Linear details']",
    );
    expect(primaryToggle).not.toBeNull();
    expect(accountToggle).not.toBeNull();
    expect(primaryToggle).toHaveAttribute("aria-expanded", "true");
    expect(accountToggle).toHaveAttribute("aria-expanded", "false");
    // The deep link focuses the primary row's credential input, never the account row's.
    await vi.waitFor(() => {
      const focused = document.activeElement as HTMLInputElement | null;
      expect(focused?.id.startsWith("issue-tracker-linear-")).toBe(true);
      expect(focused?.id).not.toContain("acct-2");
    });
  });
});

function setup(searchTargetId: string | null) {
  state.searchTargetId = searchTargetId;
  state.connections = connectionsOf();
  return {
    [Symbol.dispose]: () => {
      state.searchTargetId = null;
      state.connections = null;
    },
  };
}

/** The deep link's target with a second account added, so two rows share one tracker kind. */
function setupWithAccount(searchTargetId: string | null) {
  const setupState = setup(searchTargetId);
  const connections = state.connections as ReturnType<typeof connectionsOf>;
  const first = connections.trackers[0]!;
  const account = {
    ...first,
    accountId: "acct-2",
    account: "other@example.com",
    workspace: "other",
  };
  connections.trackers = [first] as typeof connections.trackers;
  connections.accounts = [account] as typeof connections.accounts;
  return setupState;
}

function connectionsOf() {
  return {
    trackers: [
      {
        tracker: "linear",
        accountId: undefined,
        connected: true,
        account: "me@example.com",
        detail: null,
        workspace: "example",
        scopes: [{ key: "ENG", name: "Engineering" }],
        credential: { label: "Personal API key" },
        displayName: "Linear",
        scopeNoun: "team",
      },
    ],
    accounts: [],
    bindings: {},
    accountBindings: {},
  };
}
