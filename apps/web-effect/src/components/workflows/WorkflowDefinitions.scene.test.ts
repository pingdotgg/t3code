import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";

import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { makePlayApp } from "../../../testkit/PlayApp.ts";
import { defaultWorkflowsState } from "../../../testkit/fixtures/Workflows.ts";
import { RenderEditableFile } from "../files/editableFile.ts";
import {
  HoldUnload,
  LoadDefinitions,
  SaveDefinition,
  WorkflowDefinitions,
  WorkflowDefinitionsMessage,
} from "./WorkflowDefinitions.ts";

const NAME = "nightly-review.ts";

const app = makePlayApp({ primary: { workflows: { state: defaultWorkflowsState } } });

// TestHost runs no mounts: Pierre's editor is stood in for by the edits it reports.
const edited = (contents: string) => ({
  _tag: "Edited" as const,
  contents,
  lines: [],
  edits: [],
});

const open = (source?: string) =>
  Effect.gen(function* () {
    const api = yield* WorkflowsApi.WorkflowsApi;
    if (source !== undefined) yield* api.saveDefinition({ name: NAME, source });
    const files = yield* api.getDefinitions;
    const onDisk = files.files.find((file) => file.name === NAME)?.source ?? "";
    const s = yield* HtmlScene.make(WorkflowDefinitions, { file: NAME });
    s.resolve(LoadDefinitions, WorkflowDefinitionsMessage.SucceededLoadDefinitions({ files }));
    const editor = RenderEditableFile({
      fileName: NAME,
      contents: onDisk,
      theme: "dark",
      wrap: false,
      revealLine: 0,
      commentable: false,
      slots: [],
      drafting: null,
      editable: true,
      markers: [],
    });
    s.expectMount(editor);
    // Each edit the stand-in reports ends that run of the mount; the editor keeps going.
    const edit = (contents: string) =>
      s.mounted(RenderEditableFile, edited(contents)).expectMount(editor);
    const reload = () =>
      s
        .resolve(LoadDefinitions, WorkflowDefinitionsMessage.SucceededLoadDefinitions({ files }))
        .expectMount(editor);
    return { s, edit, reload };
  });

it.effect("the workflow editor saves what Pierre's editor reports, by Save and by Cmd+S", () =>
  Effect.gen(function* () {
    const { s, edit, reload } = yield* open();
    s.expect(Locator.text("Saved and running", { exact: false })).toExist();

    const changed = `// changed\nexport default workflow("nightly-review", async () => {});\n`;
    edit(changed).expectMount(HoldUnload({}));
    s.expect(Locator.text("Unsaved changes", { exact: false })).toExist();
    s.click(HtmlLocator.role("button", { name: "Save" }));
    const save = s.pending.find(({ command }) => command.name === SaveDefinition.key)?.command;
    assert.deepStrictEqual(save !== undefined && "args" in save ? save.args : null, {
      name: NAME,
      source: changed,
    });
    s.resolve(
      SaveDefinition,
      WorkflowDefinitionsMessage.SucceededSave({ name: NAME, changed: true, problems: [] }),
    );
    reload();
    s.expect(Locator.text("Saved and running", { exact: false })).toExist();

    // apps/web saves on Cmd+S, Ctrl+S off a Mac.
    const mac = isMacPlatform(navigator.platform);
    const source = HtmlLocator.label(`Source of ${NAME}`);
    edit(`// again\n${changed}`).expectMount(HoldUnload({}));
    // Another modifier makes it another shortcut, and a held key saves only once.
    s.keydown(source, "s", { ctrl: true, meta: true }).expectIgnored();
    s.keydown(source, "s", { ctrl: !mac, meta: mac, shift: true }).expectIgnored();
    s.keydown(source, "s", { ctrl: !mac, meta: mac, alt: true }).expectIgnored();
    s.keydown(source, "s", { ctrl: !mac, meta: mac, repeat: true });
    assert.isFalse(s.pending.some(({ command }) => command.name === SaveDefinition.key));
    // A non-Latin layout types another letter on the S key.
    s.keydown(source, "ы", { code: "KeyS", ctrl: !mac, meta: mac });
    s.resolve(
      SaveDefinition,
      WorkflowDefinitionsMessage.SucceededSave({ name: NAME, changed: true, problems: [] }),
    );
    reload();
    s.expect(Locator.text("Saved and running", { exact: false })).toExist();
  }).pipe(Effect.provide(app)),
);

it.effect("undoing the only edit to a CRLF workflow file leaves it clean (#46636)", () =>
  Effect.gen(function* () {
    const { s, edit } = yield* open("// Original notes\r\nexport default 1;\r\n");
    edit("~// Original notes\nexport default 1;\n").expectMount(HoldUnload({}));
    s.expect(Locator.text("Unsaved changes", { exact: false })).toExist();
    // The editor hands back the undone text with `\n` line breaks.
    edit("// Original notes\nexport default 1;\n");
    s.expect(Locator.text("Unsaved changes", { exact: false })).toBeAbsent();
    s.expect(HtmlLocator.role("button", { name: "Save" })).toBeDisabled();
  }).pipe(Effect.provide(app)),
);
