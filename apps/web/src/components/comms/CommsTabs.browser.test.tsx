import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  TeamRelayError,
  type TeamRelayHold,
  type TeamRelayOrg,
  type TeamRelayPerson,
  type TeamRelayStatus,
} from "@t3tools/contracts/teamRelay";
import { type TeamRelayComplianceDirectory } from "@t3tools/contracts/teamRelayChat";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { CommsCompliance, CommsOrg, CommsPeople } from "./CommsTabs";

const environmentId = EnvironmentId.make("laptop");
const SESSION_ENDS = "2099-12-05T23:00:00Z";
const KEY = "a".repeat(64);

const state = vi.hoisted(() => ({
  googleClientId: "",
  sessionId: "client-mine" as string | null,
  status: null as TeamRelayStatus | null,
  people: [] as TeamRelayPerson[],
  org: null as TeamRelayOrg | null,
  holds: [] as TeamRelayHold[],
  directory: null as TeamRelayComplianceDirectory | null,
  overview: { people: [{ pubkey: "a".repeat(64), displayName: "Sam Writer" }] },
  run: vi.fn(
    async (_value: unknown): Promise<{ _tag: string; value?: unknown; cause?: unknown }> => ({
      _tag: "Success",
      value: undefined,
    }),
  ),
}));

vi.mock("~/state/teamRelay", () => ({
  teamRelayEnvironment: {
    status: () => "status",
    people: () => "people",
    org: () => "org",
    holds: () => "holds",
    complianceDirectory: () => "directory",
    chatOverview: () => "overview",
    admin: { permissionAtom: () => Atom.make(true) },
    compliance: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (
    atom: "status" | "people" | "org" | "holds" | "directory" | "overview" | null,
  ) => ({
    data: atom === null ? null : state[atom],
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));
// Google's script can't load in tests; its button hands back a token.
vi.mock("../settings/TeamRelayGoogleSignIn", () => ({
  googleSignInSupported: () => true,
  GoogleSignInButton: ({ nonce, onToken }: { nonce: string; onToken: (token: string) => void }) => (
    <button type="button" onClick={() => onToken(`token-for-${nonce}`)}>
      Google
    </button>
  ),
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentSessionId: () => state.sessionId,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({ teamRelayGoogleClientId: state.googleClientId })) as never,
}));

const person = (
  id: string,
  orgRole: TeamRelayPerson["orgRole"],
  name: string,
): TeamRelayPerson => ({
  id,
  email: `${id}@x.test`,
  displayName: name,
  orgRole,
  status: "active",
  guestExpiresAt: null,
  keys: [{ pubkey: KEY, addedAt: "2026-12-01T00:00:00Z", revokedAt: null }],
});

const connectedAs = (
  orgRole: TeamRelayPerson["orgRole"],
  permissions: Partial<NonNullable<TeamRelayStatus["permissions"]>> = {},
): TeamRelayStatus => ({
  url: "wss://r.test/",
  pubkey: KEY,
  state: "connected",
  identity: { personId: "me", email: "me@x.test", displayName: "Me", orgRole },
  detail: null,
  permissions: {
    confidentialMode: false,
    complianceOfficer: false,
    invites: orgRole === "member" ? "request" : "add",
    ...permissions,
  },
  googleNonces: { bind: "bind-nonce", stepUp: "step-up-nonce" },
  complianceSession: null,
});

const ORG: TeamRelayOrg = {
  settings: {
    membersCanCreateChannels: true,
    membersCanInvite: false,
    guestsEnabled: true,
    confidentialModeEnabled: true,
    threadShareCaps: {
      super_admin: "full",
      admin: "full",
      member: "full",
      multi_channel_guest: "view",
      single_channel_guest: "view",
    },
  },
  groups: [{ id: "g1", name: "Legal", createdAt: "2026-12-01T00:00:00Z", memberIds: ["bo"] }],
  grants: { confidential: [], compliance: [] },
  inviteRequests: [
    {
      id: "q1",
      requestedBy: "bo",
      email: "cy@x.test",
      displayName: "Cy",
      orgRole: "member",
      guestExpiresAt: null,
      createdAt: "2026-12-02T00:00:00Z",
    },
  ],
  retention: [],
  fullAccessShares: [
    {
      thread: "t3-abc",
      ownerId: "p-bob",
      subjectType: "person",
      subjectId: "p-ann",
      grantedBy: "p-bob",
      grantedAt: "2026-12-04T00:00:00Z",
    },
  ],
};

const HOLD: TeamRelayHold = {
  id: "h1",
  version: 1,
  caseId: "C-7",
  name: "",
  custodians: ["bo"],
  channels: [],
  query: null,
  from: null,
  to: null,
  status: "active",
  createdBy: "me",
  createdAt: "2026-12-03T00:00:00Z",
};

const setup = (status: TeamRelayStatus, extra: Partial<typeof state> = {}) => {
  Object.assign(state, {
    googleClientId: "client.apps.googleusercontent.com",
    status,
    people: [],
    org: null,
    holds: [],
    directory: null,
    ...extra,
  });
  state.run.mockReset();
  state.run.mockImplementation(async () => ({ _tag: "Success", value: undefined }));
};
describe("Comms tabs", () => {
  it("offers a Member whose invites are by request a request, not Add", async () => {
    setup(connectedAs("member"));
    await using _ = await render(
      <CommsPeople environmentId={environmentId} status={state.status} />,
    );
    expect(page.getByRole("button", { name: "Add", exact: true }).elements()).toHaveLength(0);
    await userEvent.fill(page.getByRole("textbox", { name: "Email" }), "new@x.test");
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New");
    await userEvent.click(page.getByRole("button", { name: "Request invite" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "requestInvite", email: "new@x.test", displayName: "New", orgRole: "member" },
    });
    await expect.element(page.getByText("Request sent.", { exact: false })).toBeVisible();
  });

  it("shows an Admin org settings read-only and lets them decide invite requests", async () => {
    setup(connectedAs("admin"), {
      people: [person("me", "admin", "Me"), person("bo", "member", "Bo")],
      org: ORG,
    });
    await using _ = await render(
      <>
        <CommsPeople environmentId={environmentId} status={state.status} />
        <CommsOrg environmentId={environmentId} status={state.status} />
      </>,
    );
    await expect.element(page.getByText("Only Super Admins can change these.")).toBeVisible();
    await expect.element(page.getByRole("switch", { name: "Guests" })).toBeDisabled();
    await expect.element(page.getByText("cy@x.test · Member · asked by Bo")).toBeVisible();
    expect(page.getByText("Compliance Officers").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Approve" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "decideInvite", requestId: "q1", decision: "approve" },
    });
    await userEvent.click(page.getByRole("button", { name: "Remove Bo" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "removeGroupMember", groupId: "g1", personId: "bo" },
    });
  });

  it("lets a Super Admin change org settings and see Compliance Officers", async () => {
    setup(connectedAs("super_admin"), { people: [person("me", "super_admin", "Me")], org: ORG });
    await using _ = await render(<CommsOrg environmentId={environmentId} status={state.status} />);
    await expect.element(page.getByText("Compliance Officers")).toBeVisible();
    await userEvent.click(page.getByRole("switch", { name: "Guests" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "setOrgSettings", patch: { guestsEnabled: false } },
    });
  });

  it("keeps messages forever and only offers a way back from a policy that deletes", async () => {
    setup(connectedAs("super_admin"), {
      people: [person("me", "super_admin", "Me")],
      org: {
        ...ORG,
        retention: [
          {
            scope: "channel_kind",
            target: "dm",
            keepDays: 30,
            setBy: "me",
            setAt: "2026-12-01T00:00:00Z",
          },
        ],
      },
    });
    await using _ = await render(<CommsOrg environmentId={environmentId} status={state.status} />);
    await expect
      .element(page.getByText("Deletes messages after 30 days", { exact: false }))
      .toBeVisible();
    expect(page.getByRole("textbox", { name: "Days to keep" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Keep forever" }));
    expect(state.run).not.toHaveBeenCalled();
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Keep forever" }),
    );
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "setRetention", scope: "channel_kind", target: "dm", keepDays: null },
    });
  });

  it("starts a compliance session with the step-up nonce", async () => {
    setup(connectedAs("member", { complianceOfficer: true, invites: "none" }));
    await using _ = await render(
      <CommsCompliance environmentId={environmentId} status={state.status} />,
    );
    await expect.element(page.getByText("Start a compliance session")).toBeVisible();
    expect(page.getByText("Legal holds").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Google" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "startComplianceSession", idToken: "token-for-step-up-nonce" },
    });
  });

  it("in a session, releases holds, searches, and explains a refused export", async () => {
    setup(
      {
        ...connectedAs("member", { complianceOfficer: true, invites: "none" }),
        complianceSession: { expiresAt: SESSION_ENDS },
      },
      { holds: [HOLD] },
    );
    await using _ = await render(
      <CommsCompliance environmentId={environmentId} status={state.status} />,
    );
    await expect.element(page.getByText("Version 1 · bo")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Release" }));
    expect(state.run).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Release" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "releaseHold", holdId: "h1" },
    });

    state.run.mockImplementation(async () => ({
      _tag: "Success",
      value: {
        _tag: "search",
        events: [
          {
            event: {
              id: "e1",
              pubkey: KEY,
              created_at: 1,
              kind: 9,
              tags: [],
              content: "the memo",
              sig: "s",
            },
            receivedAt: "2026-12-04T00:00:00Z",
            hiddenAt: "2026-12-04T01:00:00Z",
            supersededBy: null,
            channel: null,
          },
        ],
      },
    }));
    await userEvent.fill(page.getByRole("textbox", { name: "Text", exact: true }), "memo");
    await userEvent.click(page.getByRole("button", { name: "Search" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "search", filters: { text: "memo" } },
    });
    await expect.element(page.getByText("the memo")).toBeVisible();
    await expect.element(page.getByText("Deleted")).toBeVisible();
    // Senders and kinds read as names, never hex keys or kind numbers.
    const result = page.getByRole("listitem").filter({ hasText: "the memo" });
    await expect.element(result.getByText("Sam Writer")).toBeVisible();
    await expect.element(result.getByText("Messages and replies")).toBeVisible();
    expect(page.getByText(KEY.slice(0, 12)).elements()).toHaveLength(0);

    // A narrower scope than the relay's own search goes through the server, and can't be exported.
    await userEvent.click(page.getByRole("checkbox", { name: "Direct messages" }));
    await userEvent.click(page.getByRole("button", { name: "Search" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "searchScope",
        scope: {
          filters: { text: "memo" },
          conversationTypes: ["public", "private", "t3_thread", "confidential_dm"],
          includeVersions: true,
        },
      },
    });
    await userEvent.fill(page.getByRole("textbox", { name: "Export case ID" }), "C-7");
    await expect.element(page.getByRole("button", { name: "Export" })).toBeDisabled();
    await userEvent.click(page.getByRole("checkbox", { name: "Direct messages" }));

    state.run.mockImplementation(async () => ({
      _tag: "Failure",
      cause: Cause.fail(
        new TeamRelayError({
          reason: "refused",
          status: 403,
          detail: "exports are off (EDISCOVERY_EXPORT)",
        }),
      ),
    }));
    await userEvent.fill(page.getByRole("textbox", { name: "Export case ID" }), "C-7");
    await userEvent.click(page.getByRole("button", { name: "Export" }));
    await expect.element(page.getByText("Export refused")).toBeVisible();
  });

  it("keeps holds and search on the device that stepped up, and ends a session left elsewhere", async () => {
    setup(
      {
        ...connectedAs("member", { complianceOfficer: true, invites: "none" }),
        complianceSession: { expiresAt: SESSION_ENDS, clientSessionId: "client-other" },
      },
      { holds: [HOLD] },
    );
    await using _ = await render(
      <CommsCompliance environmentId={environmentId} status={state.status} />,
    );
    await expect.element(page.getByText("Open on another device")).toBeVisible();
    expect(page.getByText("Legal holds").elements()).toHaveLength(0);
    expect(page.getByText("C-7").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "End session" }));
    expect(state.run).not.toHaveBeenCalled();
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "End session" }),
    );
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "endComplianceSession" },
    });
  });

  it("edits a hold from the version shown, and shows a newer one instead of overwriting it", async () => {
    setup(
      {
        ...connectedAs("member", { complianceOfficer: true, invites: "none" }),
        complianceSession: { expiresAt: SESSION_ENDS, clientSessionId: "client-mine" },
      },
      { holds: [HOLD] },
    );
    const newer = { ...HOLD, version: 2, custodians: ["bo", "cy"] };
    state.run.mockImplementation(async () => ({
      _tag: "Success",
      value: { _tag: "holdConflict", latestHold: newer },
    }));
    await using _ = await render(
      <CommsCompliance environmentId={environmentId} status={state.status} />,
    );
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    const dialog = page.getByRole("dialog");
    await userEvent.fill(dialog.getByRole("textbox", { name: "Hold name" }), "Audit");
    await userEvent.click(dialog.getByRole("button", { name: "Save new version" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "updateHold",
        holdId: "h1",
        expectedVersion: 1,
        hold: { caseId: "C-7", name: "Audit", custodians: ["bo"] },
      },
    });
    await expect
      .element(dialog.getByText("Someone saved version 2 while you were editing"))
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Start from their version" }));
    state.run.mockImplementation(async () => ({
      _tag: "Success",
      value: { _tag: "holdUpdated", hold: { ...newer, version: 3 } },
    }));
    await userEvent.click(dialog.getByRole("button", { name: "Save new version" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "updateHold",
        holdId: "h1",
        expectedVersion: 2,
        hold: { caseId: "C-7", custodians: ["bo", "cy"] },
      },
    });
  });

  it("lets an officer pick custodians and channels from the directory instead of typing IDs", async () => {
    setup(
      {
        ...connectedAs("member"),
        permissions: { confidentialMode: false, complianceOfficer: true, invites: "none" },
        complianceSession: { expiresAt: SESSION_ENDS },
      },
      {
        directory: {
          people: [
            {
              id: "p-ann",
              email: "ann@x.test",
              displayName: "Ann",
              orgRole: "member",
              status: "active",
            },
          ],
          channels: [
            { id: "c-gen", groupId: "general", name: "general", kind: "public", archivedAt: null },
          ],
        },
      },
    );
    await using _ = await render(
      <CommsCompliance environmentId={environmentId} status={state.status} />,
    );
    expect(page.getByRole("textbox", { name: "Channel ID" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("combobox", { name: "Add custodian" }).first());
    await userEvent.click(page.getByRole("option", { name: "Ann" }));
    await userEvent.click(page.getByRole("combobox", { name: "Add channel" }).first());
    await userEvent.click(page.getByRole("option", { name: "#general" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Case ID" }), "C-9");
    await userEvent.click(page.getByRole("button", { name: "Place hold" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "createHold",
        hold: { caseId: "C-9", custodians: ["p-ann"], channels: ["c-gen"] },
      },
    });
  });

  it("lists full-access thread shares for an Admin", async () => {
    setup(connectedAs("admin"), {
      people: [
        person("me", "admin", "Me"),
        person("p-bob", "member", "Bob"),
        person("p-ann", "member", "Ann"),
      ],
      org: ORG,
    });
    await using _ = await render(<CommsOrg environmentId={environmentId} status={state.status} />);
    await expect.element(page.getByText("Full-access thread shares")).toBeVisible();
    await expect
      .element(page.getByText("Bob's thread · shared by Bob", { exact: false }))
      .toBeVisible();
  });

  it("lets an Admin manage Members but not other Admins or themselves", async () => {
    setup(connectedAs("admin"), {
      people: [
        person("me", "admin", "Me"),
        person("ann", "admin", "Ann"),
        person("bo", "member", "Bo"),
      ],
      org: { ...ORG, groups: [], inviteRequests: [] },
    });
    await using _ = await render(
      <CommsPeople environmentId={environmentId} status={state.status} />,
    );
    await expect.element(page.getByText("People")).toBeVisible();
    const deactivate = page.getByRole("button", { name: "Deactivate" });
    await expect.element(deactivate.nth(0)).toBeDisabled();
    await expect.element(deactivate.nth(1)).toBeDisabled();
    await expect.element(deactivate.nth(2)).toBeEnabled();
    await expect.element(page.getByText("bo@x.test · 1 active key")).toBeVisible();
    await userEvent.click(deactivate.nth(2));
    expect(state.run).not.toHaveBeenCalled();
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Deactivate" }),
    );
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "deactivate", personId: "bo" },
    });
  });

  it("adds a person once the email and name are filled in", async () => {
    setup(connectedAs("super_admin"), {
      people: [person("me", "super_admin", "Me")],
      org: { ...ORG, groups: [], inviteRequests: [] },
    });
    await using _ = await render(
      <CommsPeople environmentId={environmentId} status={state.status} />,
    );
    const add = page.getByRole("button", { name: "Add", exact: true });
    await expect.element(add).toBeDisabled();
    await userEvent.fill(page.getByRole("textbox", { name: "Email" }), "new@x.test");
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New");
    await userEvent.click(add);
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "addPerson", email: "new@x.test", displayName: "New", orgRole: "member" },
    });
  });
});
