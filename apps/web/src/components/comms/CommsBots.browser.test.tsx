import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayBot, type TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { CommsBots } from "./CommsBots";

const environmentId = EnvironmentId.make("laptop");

const bot = (overrides: Partial<TeamRelayBot>): TeamRelayBot => ({
  pubkey: "c".repeat(64),
  id: "b1",
  name: "Helper",
  kind: "team",
  ownerId: "p-owner",
  host: "d".repeat(64),
  registeredAt: "2026-12-09T00:00:00.000Z",
  approvedAt: "2026-12-09T00:00:00.000Z",
  approvedBy: "p-admin",
  disabledAt: null,
  disabledBy: null,
  ...overrides,
});

const status = (orgRole: "admin" | "member"): TeamRelayStatus => ({
  url: "wss://relay.test",
  pubkey: "a".repeat(64),
  state: "connected",
  identity: { personId: "p-me", email: "me@x.test", displayName: "Me", orgRole },
  detail: null,
  permissions: { confidentialMode: false, complianceOfficer: false, invites: "none" },
  googleNonces: null,
  complianceSession: null,
});

const state = vi.hoisted(() => ({
  bots: [] as TeamRelayBot[],
  admin: vi.fn(),
  chatAction: vi.fn(),
  navigate: vi.fn(),
}));
const allowed = Atom.make(true);

vi.mock("~/state/teamRelay", () => ({
  teamRelayEnvironment: {
    bots: () => "bots",
    people: () => "people",
    admin: { run: state.admin, permissionAtom: () => allowed },
    chatAction: { run: state.chatAction, permissionAtom: () => allowed },
  },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: string | null) => ({
    data:
      atom === "bots"
        ? state.bots
        : atom === "people"
          ? [{ id: "p-owner", displayName: "Olive" }]
          : null,
    error: null,
    isPending: false,
    refresh: () => {},
  }),
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { run: unknown }) => command.run,
}));
// "My bots" is BotsSettings' own section, covered by its own test.
vi.mock("../settings/BotsSettings", () => ({ BotsSection: () => null }));
vi.mock("./CommsRoutineImport", () => ({ RoutineImportSection: () => null }));
vi.mock("./CommsBotRoutines", () => ({ BotRoutinesSection: () => null }));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));

const success = (value: unknown) => ({ _tag: "Success", value });

function setup(bots: TeamRelayBot[]) {
  state.bots = bots;
  state.admin.mockReset().mockResolvedValue(success(undefined));
  state.chatAction.mockReset().mockResolvedValue(success({ groupId: "dm-abc" }));
  state.navigate.mockReset();
}

describe("CommsBots", () => {
  it("lets an Admin approve or reject a pending team bot, and re-enable a disabled one", async () => {
    setup([
      bot({ approvedAt: null, approvedBy: null }),
      bot({ pubkey: "e".repeat(64), id: "b2", name: "Old", disabledAt: "2026-12-09T01:00:00Z" }),
    ]);
    await using _ = await render(
      <CommsBots environmentId={environmentId} status={status("admin")} />,
    );
    await expect.element(page.getByRole("heading", { name: "Approvals" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Reject" }));
    expect(state.admin).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "disableBot", pubkey: "c".repeat(64) },
    });
    await userEvent.click(page.getByRole("button", { name: "Approve" }));
    expect(state.admin).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "approveBot", pubkey: "c".repeat(64) },
    });
    await userEvent.click(page.getByRole("button", { name: "Enable" }));
    expect(state.admin).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "enableBot", pubkey: "e".repeat(64) },
    });
  });

  it("shows a Member the directory without approvals, and Message opens a DM with a live team bot", async () => {
    setup([
      bot({}),
      bot({ pubkey: "f".repeat(64), id: "b3", name: "Mine", kind: "personal", ownerId: "p-me" }),
    ]);
    await using _ = await render(
      <CommsBots environmentId={environmentId} status={status("member")} />,
    );
    await expect.element(page.getByRole("heading", { name: "Directory" })).toBeVisible();
    await expect.element(page.getByText("Owner: You · runs on host dddddddd")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Approvals" })).not.toBeInTheDocument();
    expect(page.getByRole("button", { name: "Message" }).all()).toHaveLength(1);
    await userEvent.click(page.getByRole("button", { name: "Message" }));
    expect(state.chatAction).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "startDm", people: ["c".repeat(64)] },
    });
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/messaging/chat",
      search: { c: "g:dm-abc" },
    });
  });
});
