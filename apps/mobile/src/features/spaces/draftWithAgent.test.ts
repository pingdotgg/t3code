import { EnvironmentId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { SpaceAgentAskInput, SpacePageId } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  draftAskInput,
  draftProjectChoice,
  draftProjects,
  askModelPickerAvailable,
  draftWithAgentAvailable,
} from "./draftWithAgent";

const decodeAsk = Schema.decodeUnknownSync(SpaceAgentAskInput);
const environmentId = EnvironmentId.make("env");
const other = EnvironmentId.make("other");
const project = (
  id: string,
  extra: { archivedAt?: string; isScratch?: true; env?: EnvironmentId } = {},
) => ({
  id: ProjectId.make(id),
  environmentId: extra.env ?? environmentId,
  archivedAt: extra.archivedAt ?? null,
  ...(extra.isScratch ? { isScratch: extra.isScratch } : {}),
});

it("offers drafting only when the server advertises agentAsk", () => {
  expect(askModelPickerAvailable({ version: 2, features: { agentAsk: true } })).toBe(false);
  expect(
    askModelPickerAvailable({ version: 2, features: { agentAsk: true, agentAskModel: true } }),
  ).toBe(true);
  expect(draftWithAgentAvailable(undefined)).toBe(false);
  expect(draftWithAgentAvailable({ version: 2 })).toBe(false);
  expect(draftWithAgentAvailable({ version: 1, features: { agentAsk: true } })).toBe(false);
  expect(draftWithAgentAvailable({ version: 2, features: { agentAsk: true } })).toBe(true);
});

it("starts sessions only in this environment's live, non-scratch projects", () => {
  const projects = [
    project("a"),
    project("archived", { archivedAt: "2026-12-01" }),
    project("scratch", { isScratch: true }),
    project("foreign", { env: other }),
    project("b"),
  ];
  expect(draftProjects(projects, environmentId).map((entry) => entry.id)).toEqual(["a", "b"]);
});

it("preselects the remembered project while it exists, else the first", () => {
  const projects = [project("a"), project("b")];
  const remembered = { [environmentId]: { kind: "new" as const, projectId: ProjectId.make("b") } };
  expect(draftProjectChoice({ remembered, projects, environmentId })).toBe("b");
  expect(draftProjectChoice({ remembered: undefined, projects, environmentId })).toBe("a");
  expect(
    draftProjectChoice({
      remembered: { [environmentId]: { kind: "new", projectId: ProjectId.make("gone") } },
      projects,
      environmentId,
    }),
  ).toBe("a");
  expect(
    draftProjectChoice({
      remembered: { [environmentId]: { kind: "thread", threadId: ThreadId.make("thread") } },
      projects,
      environmentId,
    }),
  ).toBe("a");
  expect(draftProjectChoice({ remembered: undefined, projects: [], environmentId })).toBeNull();
});

it("builds a valid draft request, and none without a prompt or project", () => {
  const base = {
    environmentId,
    pageId: SpacePageId.make("page"),
    requestId: "request-1",
    prompt: "  A launch plan  ",
    projectId: ProjectId.make("a"),
  };
  const input = draftAskInput(base);
  expect(input).toMatchObject({
    action: "draft",
    mode: "edit",
    prompt: "A launch plan",
    requestId: "request-1",
    target: { kind: "new", projectId: "a" },
    creationSource: "mobile",
  });
  expect(input).not.toHaveProperty("blockId");
  expect(() => decodeAsk(input)).not.toThrow();
  expect(draftAskInput({ ...base, prompt: "   " })).toBeNull();
  expect(draftAskInput({ ...base, projectId: null })).toBeNull();
  expect(draftAskInput({ ...base, prompt: "x".repeat(2001) })).toBeNull();
  const chosen = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const picked = draftAskInput({ ...base, modelSelection: chosen });
  expect(picked).toMatchObject({ modelSelection: chosen });
  expect(() => decodeAsk(picked)).not.toThrow();
  expect(draftAskInput({ ...base, modelSelection: null })).not.toHaveProperty("modelSelection");
});
