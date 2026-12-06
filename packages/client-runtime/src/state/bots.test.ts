import { type Bot, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botChatSubtitle,
  buildBotTree,
  collectEnvironmentBots,
  environmentBotKey,
  groupMemberCandidates,
  withoutBots,
  resolveBotChats,
  resolveGroupMembers,
  type EnvironmentBot,
} from "./bots.ts";

const environmentId = EnvironmentId.make("env-1");
const otherEnvironmentId = EnvironmentId.make("env-2");

function makeBot(id: string, overrides: Partial<Bot> = {}): EnvironmentBot {
  return {
    key: environmentBotKey(environmentId, id),
    environmentId,
    bot: { id, name: id, role: "", ...overrides },
    projectId: null,
  };
}

function makeChat(
  id: string,
  botId: string | null,
  updatedAt: string,
  overrides: { environmentId?: EnvironmentId; archivedAt?: string | null; subagent?: boolean } = {},
) {
  const threadId = ThreadId.make(id);
  return {
    id,
    environmentId: overrides.environmentId ?? environmentId,
    botId,
    updatedAt,
    archivedAt: overrides.archivedAt ?? null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: overrides.subagent ? ThreadId.make("parent") : null,
      relationshipToParent: overrides.subagent ? ("subagent" as const) : null,
    },
  };
}

describe("resolveBotChats", () => {
  it("picks each bot's most recently updated listed chat on its own environment", () => {
    const older = makeChat("older", "ada", "2026-01-01T00:00:00.000Z");
    const latest = makeChat("latest", "ada", "2026-01-02T00:00:00.000Z");
    const elsewhere = makeChat("elsewhere", "ada", "2026-01-03T00:00:00.000Z", {
      environmentId: otherEnvironmentId,
    });
    const chats = resolveBotChats([
      older,
      latest,
      elsewhere,
      makeChat("plain", null, "2026-01-04T00:00:00.000Z"),
      makeChat("archived", "ada", "2026-01-05T00:00:00.000Z", {
        archivedAt: "2026-01-05T00:00:00.000Z",
      }),
      makeChat("subagent", "ada", "2026-01-06T00:00:00.000Z", { subagent: true }),
    ]);

    expect([...chats.keys()]).toEqual([
      environmentBotKey(environmentId, "ada"),
      environmentBotKey(otherEnvironmentId, "ada"),
    ]);
    expect(chats.get(environmentBotKey(environmentId, "ada"))).toBe(latest);
    expect(chats.get(environmentBotKey(otherEnvironmentId, "ada"))).toBe(elsewhere);
  });
});

describe("buildBotTree", () => {
  it("files bots under their folders by project, and keeps the rest unfiled", () => {
    const site = ProjectId.make("site");
    const app = ProjectId.make("app");
    const { bots, folders } = collectEnvironmentBots(environmentId, {
      botFolders: [
        { id: "build", projectId: site, name: "Build" },
        { id: "empty", projectId: site, name: "Empty" },
        { id: "mobile", projectId: app, name: "Mobile" },
      ],
      bots: [
        { id: "forge", name: "Forge", role: "", folderId: "build" },
        { id: "lin", name: "Lin", role: "", folderId: "mobile" },
        { id: "stray", name: "Stray", role: "", folderId: "deleted" },
        { id: "ada", name: "Ada", role: "" },
      ],
    });
    const tree = buildBotTree(folders, bots);

    expect(bots.map((bot) => bot.projectId)).toEqual([site, app, null, null]);
    expect(
      tree.foldersByProject
        .get(`${environmentId}:${site}`)
        ?.map(({ folder, bots }) => [folder.folder.name, bots.map((bot) => bot.bot.id)]),
    ).toEqual([
      ["Build", ["forge"]],
      ["Empty", []],
    ]);
    expect(tree.unfiled.map((bot) => bot.bot.id)).toEqual(["stray", "ada"]);
  });
});

describe("groupMemberCandidates", () => {
  it("offers single bots from the group's own project", () => {
    const site = ProjectId.make("site");
    const forge = { ...makeBot("forge"), projectId: site };
    const atlas = { ...makeBot("atlas"), projectId: site };
    const other = makeBot("other");
    const crew = { ...makeBot("crew", { members: ["forge"] }), projectId: site };

    expect(groupMemberCandidates([forge, atlas, other, crew], crew)).toEqual([forge, atlas]);
  });
});

describe("resolveGroupMembers", () => {
  it("keeps members that are still bots on the group's environment", () => {
    const ada = makeBot("ada");
    const lin = makeBot("lin");
    const remote = { ...makeBot("bo"), environmentId: otherEnvironmentId };
    const group = makeBot("team", { members: ["lin", "gone", "bo", "ada"] });

    expect(resolveGroupMembers([ada, lin, remote, group], group)).toEqual([lin.bot, ada.bot]);
  });
});

describe("botChatSubtitle", () => {
  it("shows a bot's role and a group's members, lead first", () => {
    const forge = makeBot("forge", { name: "Forge", role: " Builder " });
    const atlas = makeBot("atlas", { name: "Atlas", role: "Researcher" });
    const crew = makeBot("crew", {
      name: "Launch crew",
      role: "Friday launch",
      members: ["forge", "gone", "atlas"],
    });

    expect(botChatSubtitle([forge, atlas, crew], forge)).toBe("Builder");
    expect(botChatSubtitle([forge, atlas, crew], crew)).toBe("Forge, Atlas");
  });
});

describe("withoutBots", () => {
  it("drops removed bots from groups, and groups left empty", () => {
    const bots: Bot[] = [
      { id: "forge", name: "Forge", role: "" },
      { id: "atlas", name: "Atlas", role: "" },
      { id: "crew", name: "Crew", role: "", members: ["forge", "atlas"] },
      { id: "solo-crew", name: "Solo", role: "", members: ["forge"] },
    ];

    expect(withoutBots(bots, new Set(["forge"]))).toEqual([
      { id: "atlas", name: "Atlas", role: "" },
      { id: "crew", name: "Crew", role: "", members: ["atlas"] },
    ]);
  });
});
