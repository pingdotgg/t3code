import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { View } from "effect/ui";
import { Locator } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";

import { I18n } from "../i18n/I18n.ts";
import { DraftId } from "../routes.ts";
import * as ServerConfigFixtures from "../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { RightPanelStore, TerminalStore } from "./app/appCommands.ts";
import { emptyStore } from "./app/appState.ts";
import { MintDraftThread, NewThreadMessage, NewThreadViewNoDeps } from "./NewThreadView.ts";
import { SidebarClock } from "./sidebar/sidebarClock.ts";
import { ProjectFileCopies } from "./newThread/AddProjectToMachineDialog.ts";

const isDrawerProps = Schema.is(
  Schema.Struct({ threadId: ThreadId, environmentId: Schema.optional(EnvironmentId) }),
);

/** Every child and mounted element of a view, in document order. */
const nodesOf = (node: View.Node<unknown, unknown>): ReadonlyArray<View.Node<unknown, unknown>> =>
  node._tag === "Element" ? [node, ...node.children.flatMap(nodesOf)] : [node];

it.effect("a draft's terminal drawer runs on the draft's machine and thread, as apps/web", () =>
  Effect.gen(function* () {
    const remote = EnvironmentId.make("remote");
    const threadId = ThreadId.make("draft-thread");
    const s = yield* HtmlScene.make(NewThreadViewNoDeps, {
      projects: [
        {
          id: ProjectId.make("remote-app"),
          environmentId: remote,
          title: "remote-app",
          workspaceRoot: "/srv/app",
          defaultProvider: ProviderInstanceId.make("codex"),
          defaultModel: "gpt-5",
        },
      ],
      primaryEnvironmentId: memoryEnvironmentId,
      modelOptions: [],
      draftId: DraftId.make("never-saved"),
      initialProject: { environmentId: remote, projectId: ProjectId.make("remote-app") },
    });
    s.shared(I18n, { locale: "en" })
      .shared(SidebarClock, "2026-11-26T06:00:00.000Z")
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .shared(ProjectFileCopies, null)
      // The drawer apps/web left open for the draft's thread, on the draft's machine.
      .shared(TerminalStore, {
        state: {
          terminalUiStateByThreadKey: {
            [scopedThreadKey({ environmentId: remote, threadId })]: { terminalOpen: true },
          },
        },
        version: 4,
      })
      .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
      .loaded("config", ServerConfigFixtures.serverConfig({}))
      .loaded("catalog", {
        providers: [],
        freshContextSupported: true,
        fileAttachmentMaxBytes: 1,
        multipleModelsSupported: false,
        environmentId: remote,
        serverVersion: null,
      })
      .loaded("repositories", { choices: [], tracksGitRepositories: false })
      .keepPending("status")
      .expectExact(MintDraftThread)
      .resolve(MintDraftThread, NewThreadMessage.MintedDraftThread({ threadId }));

    const nodes = nodesOf(s.view);
    const drawers = nodes.flatMap((node) =>
      node._tag === "Child" && isDrawerProps(node.props) ? [node.props] : [],
    );
    assert.deepStrictEqual(
      drawers.map((props) => ({ threadId: props.threadId, environmentId: props.environmentId })),
      [{ threadId, environmentId: remote }],
    );
    // The page's measuring mounts run in the browser; this scene only checks what it renders.
    for (const node of nodes) {
      if (node._tag === "Element" && node.mount !== undefined) s.expectMount(node.mount);
    }
  }),
);

it.effect("a pull request typed into the branch search offers to check it out, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(NewThreadViewNoDeps, {
      projects: [
        {
          id: ProjectId.make("app"),
          environmentId: memoryEnvironmentId,
          title: "app",
          workspaceRoot: "/workspace/app",
          defaultProvider: ProviderInstanceId.make("codex"),
          defaultModel: "gpt-5",
        },
      ],
      primaryEnvironmentId: memoryEnvironmentId,
      modelOptions: [],
    });
    s.shared(I18n, { locale: "en" })
      .shared(SidebarClock, "2026-11-26T06:00:00.000Z")
      .shared(RightPanelStore, emptyStore("rightPanel"))
      .shared(TerminalStore, emptyStore("terminal"))
      .shared(ProjectFileCopies, null)
      .loaded("clientSettings", DEFAULT_CLIENT_SETTINGS)
      .loaded("config", ServerConfigFixtures.serverConfig({}))
      .loaded("catalog", {
        providers: [],
        freshContextSupported: true,
        fileAttachmentMaxBytes: 1,
        multipleModelsSupported: false,
        environmentId: memoryEnvironmentId,
        serverVersion: null,
      })
      .loaded("repositories", { choices: [], tracksGitRepositories: false })
      .keepPending("status");
    // The page's measuring mounts run in the browser; this scene only checks what it renders.
    const acknowledgeMounts = () => {
      for (const node of nodesOf(s.view)) {
        if (node._tag === "Element" && node.mount !== undefined) s.expectMount(node.mount);
      }
    };
    acknowledgeMounts();
    s.given((model) => ({ ...model, picker: "branch" as const }))
      .keepPending("status")
      .loaded("sourceControlWrite", [memoryEnvironmentId]);
    acknowledgeMounts();
    // Refs still loading are not reported as missing.
    s.expect(Locator.text("Loading refs...")).toExist();
    s.expect(Locator.text("No refs found.")).toBeAbsent();
    s.type(HtmlLocator.label("Search refs..."), "#42")
      .expect(HtmlLocator.role("button", { name: /Checkout pull request/ }))
      .toHaveText("Checkout pull request42");
    acknowledgeMounts();
  }),
);
