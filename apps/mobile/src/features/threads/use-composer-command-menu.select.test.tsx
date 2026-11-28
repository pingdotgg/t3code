import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: () => null,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { readFile: vi.fn() } }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: { label: "refresh-providers", run: () => Effect.succeed({ providers: [] }) },
  },
}));

import { useComposerCommandMenu } from "./use-composer-command-menu";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { projectEnvironment } from "../../state/projects";
import { getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { serverEnvironment } from "../../state/server";

it.each([":", "$"])("%s selects a skill as instructions or a native invocation", async (prefix) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const draftMessage = `Please check ${prefix}verify`;
  vi.mocked(serverEnvironment.providersValueAtom).mockReturnValue(Atom.make(null));
  vi.mocked(getComposerDraftSnapshot).mockReturnValue({ text: draftMessage, attachments: [] });
  vi.mocked(projectEnvironment.readFile).mockReturnValue(
    Atom.make(
      Effect.succeed({
        relativePath: "/skills/verify/SKILL.md",
        contents: "---\nname: verify\n---\nRun checks.",
        truncated: false,
        byteLength: 43,
      }),
    ),
  );
  const onChangeDraftMessage = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage,
      ownerKey: "draft",
      environmentId: EnvironmentId.make("env"),
      projectCwd: "/project",
      hasThread: true,
      hasCompactableConversation: false,
      selectedProviderStatus: {
        instanceId: "codex",
        driver: "codex",
        slashCommands: [],
        skills: [{ name: "verify", path: "/skills/verify/SKILL.md", enabled: true }],
      } as unknown as NonNullable<
        Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
      >,
      onChangeDraftMessage,
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const skill = menu?.items.find((item) => item.id === "skill:verify");
  if (!skill) throw new Error("Expected verify in the skill picker");
  await act(async () => {
    menu?.onSelect(skill);
    await vi.waitFor(() =>
      expect(onChangeDraftMessage).toHaveBeenCalledWith(
        prefix === ":" ? "Please check Run checks.\n" : "Please check $verify ",
      ),
    );
  });
  act(() => root.unmount());
});

it("/model clears only its trigger and opens the model picker", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onOpenModelPicker = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "fix this /mod",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const model = menu?.items.find((item) => item.id === "cmd:model");
  if (!model) throw new Error("Expected /model in the slash menu");
  await act(async () => menu?.onSelect(model));

  expect(onOpenModelPicker).toHaveBeenCalledOnce();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
  act(() => root.unmount());
});

it("/ ranks a skill whose name matches exactly above skills that only mention it", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const skill = (name: string, description: string) => ({
    name,
    description,
    path: `/skills/${name}/SKILL.md`,
    enabled: true,
  });
  const provider = {
    instanceId: "codex",
    driver: "codex",
    slashCommands: [],
    skills: [
      skill("lint", "Run lint before review"),
      skill("ship", "Open a pull request after review"),
      skill("review", "Review the current diff"),
    ],
  } as unknown as NonNullable<
    Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
  >;
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "/review",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: provider,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));

  expect(menu?.items[0]?.id).toBe("skill:review");
  act(() => root.unmount());
});
