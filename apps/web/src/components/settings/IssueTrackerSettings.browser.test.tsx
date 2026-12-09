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
