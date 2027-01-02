import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { RevealSettingsTarget } from "../src/components/SettingsView.ts";
import { AppRoute } from "../src/routes.ts";
import { DEFAULT_CAPABILITIES, makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const STUDIO = EnvironmentId.make("studio");
const OLD_BOX = EnvironmentId.make("old-box");
const PHONE_ALERT_CAPABILITIES = {
  ...DEFAULT_CAPABILITIES,
  agentActivityPublishing: true,
  phoneAlertHold: true,
};

const settingsApp = (url: string) => Layer.mergeAll(makePlayApp({ url }), TestGlobalEvents.layer);

it.effect(
  "settings search opens a setting on another page, keeps its query, and the setting saves and resets",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const field = HtmlLocator.role("combobox", { name: "Search settings" });
      yield* play.type(field, "send shortcut");
      yield* play.expect(Locator.text("Send shortcut", { exact: false })).toExist();
      yield* play.keydown(field, "Enter");
      assert.match(router.location().url, /^\/settings\/chat/);
      yield* play.expect(field).toHaveValue("send shortcut");

      yield* play.click(HtmlLocator.label("Send shortcut"));
      yield* play.click(Locator.text("+ Enter always", { exact: false }));
      const reset = HtmlLocator.label("Reset send shortcut to default");
      yield* play.expect(reset).toExist();
      yield* play.click(reset);
      yield* play.expect(reset).toBeAbsent();

      yield* play.keydown(HtmlLocator.role("button", { name: "Clear settings search" }), "Escape");
      yield* play.expect(field).toHaveValue("");
    }).pipe(Effect.provide(settingsApp("/settings/general"))),
);

it.effect(
  "Labs warns in a dismissible notice, then its switches save server settings and the rail and search follow them [#52992, #55310, #63120]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const settings = (yield* PlayServers).primary.settings;
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      // The notice sits over switches that already work.
      const unstable = Locator.text("These are EXPERIMENTAL features.", { exact: false });
      yield* play.expect(unstable).toExist();
      yield* play.click(HtmlLocator.label("Delete old tool calls"));
      assert.deepInclude(
        settings.settingsWrites.map((write) => write.patch),
        { deleteOldToolCalls: true },
      );
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
      yield* play.expect(unstable).toBeAbsent();

      yield* play.expect(HtmlLocator.label("MCP gateway")).toBeAbsent();
      yield* play.click(HtmlLocator.label("Background compaction"));
      assert.deepInclude(
        settings.settingsWrites.map((write) => write.patch),
        { backgroundCompactionEnabled: true },
      );
      yield* play.type(search, "mcp servers");
      yield* play.expect(Locator.text("MCP servers", { exact: false })).toExist();
      // T3 Connect rows need a cloud sign-in the browser build doesn't have.
      yield* play.type(search, "managed tunnel");
      yield* play.expect(Locator.text("No settings found", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/labs",
            primary: { capabilities: { ...DEFAULT_CAPABILITIES, deleteOldToolCalls: true } },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a search phrase opens Labs' hidden section, which hides again unless a setting in it is on",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      const fold = HtmlLocator.label("Fold background updates");
      const hideAgain = HtmlLocator.role("button", { name: "Hide again" });
      yield* play.type(search, "fold background updates");
      yield* play.expect(Locator.text("No settings found", { exact: false })).toExist();

      yield* play.type(search, "I love slop");
      yield* play.expect(fold).toExist();
      assert.match(router.location().url, /^\/settings\/labs/);
      yield* play.expect(search).toHaveValue("");
      yield* play.click(hideAgain);
      yield* play.expect(fold).toBeAbsent();

      // While its setting is on, the section stays so there is a way to turn it off.
      yield* play.type(search, "i love slop");
      yield* play.click(fold);
      yield* play.expect(hideAgain).toBeAbsent();
      yield* play.type(search, "fold background updates");
      yield* play
        .expect(HtmlLocator.role("option", { name: /^Fold background updates/ }))
        .toExist();
    }).pipe(Effect.provide(settingsApp("/settings/general"))),
);

it.effect(
  "the boring sidebar is in General and fast worktree checkout in Worktrees, where they save",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const settings = (yield* PlayServers).primary.settings;
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      yield* play.type(search, "boring sidebar");
      yield* play.keydown(search, "Enter");
      assert.match(router.location().url, /^\/settings\/general/);
      const multiline = HtmlLocator.label("Two-line folder rows");
      yield* play.expect(multiline).toBeAbsent();
      yield* play.click(HtmlLocator.label("Boring sidebar (group by project)"));
      yield* play.expect(multiline).toExist();

      yield* play.type(search, "fast worktree checkout");
      yield* play.keydown(search, "Enter");
      assert.match(router.location().url, /^\/settings\/worktrees/);
      // It belongs to one environment, which the notice picks.
      yield* play.click(
        Locator.inside(Locator.attr("data-slot", "settings-group"), Locator.text("Local")),
      );
      yield* play.click(HtmlLocator.label("Fast worktree checkout"));
      assert.deepInclude(
        settings.settingsWrites.map((write) => write.patch),
        { fastWorktreeCheckout: true },
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/labs",
            primary: { capabilities: { ...DEFAULT_CAPABILITIES, fastWorktreeCheckout: true } },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "keybindings record a shortcut with a when clause and save it, read-only while a project is picked (#59776)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.type(HtmlLocator.label("Search keybindings"), "Terminal: Toggle");
      yield* play.click(HtmlLocator.label("Edit shortcut for Terminal: Toggle", { exact: false }));
      yield* play.keydown(HtmlLocator.label("Keybinding for Terminal: Toggle"), "k", {
        meta: true,
      });
      yield* play.expect(HtmlLocator.label("Conflicts with ", { exact: false })).toExist();
      yield* play.click(HtmlLocator.label("Edit when clause for Terminal: Toggle"));
      yield* play.type(HtmlLocator.label("When expression"), "terminalFocus");
      yield* play.click(HtmlLocator.label("Negate terminalFocus"));
      yield* play.expect(Locator.text("!terminalFocus", { exact: false })).toExist();
      yield* play.click(Locator.text("Save", { exact: false }));
      yield* play.expect(Locator.text("Custom", { exact: false })).toExist();

      yield* router.push(
        AppRoute.SettingsSection({
          params: { section: "keybindings" },
          search: { project: "github.com/acme/app" },
        }),
      );
      yield* play
        .expect(
          Locator.text("Environment-wide setting. Select All projects to change it.", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Add keybinding" })).toBeDisabled();
    }).pipe(Effect.provide(settingsApp("/settings/keybindings"))),
);

it.effect(
  "Keybindings lists the entries the server ignored and removes one, as apps/web (#69216)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const settings = (yield* PlayServers).primary.settings;
      const section = HtmlLocator.role("region", { name: "Needs attention" });
      yield* play
        .expect(
          Locator.text(
            "T3 Code ignores these entries in keybindings.json until they are fixed or removed.",
          ),
        )
        .toExist();
      yield* play
        .expect(
          Locator.inside(
            section,
            Locator.text("This version of T3 Code has no command with this name."),
          ),
        )
        .toExist();
      // An entry without a key can only be fixed in the file.
      yield* play
        .expect(Locator.text("A keybinding needs both a key and a command.", { exact: false }))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Remove Entry 2" })).toBeAbsent();

      yield* play.click(HtmlLocator.role("button", { name: "Remove chat.nope" }));
      assert.deepStrictEqual(
        settings.keybindingRemovals.map(({ key, command, when }) => ({ key, command, when })),
        [{ key: "mod+shift+y", command: "chat.nope", when: undefined }],
      );
      // The warning toast lists them too; the section is what removing changes.
      yield* play.expect(Locator.inside(section, Locator.text("chat.nope"))).toBeAbsent();
      yield* play.expect(Locator.inside(section, Locator.text("Entry 2"))).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/keybindings",
            primary: {
              serverConfig: {
                issues: [
                  {
                    kind: "keybindings.invalid-entry",
                    message: "Unknown command chat.nope",
                    index: 0,
                    entry: { key: "mod+shift+y", command: "chat.nope" },
                    invalidField: "command",
                  },
                  {
                    kind: "keybindings.invalid-entry",
                    message: "Missing key",
                    index: 1,
                    entry: {},
                  },
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a new when condition changes nothing until a variable is picked, as apps/web (#66096)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const expression = HtmlLocator.label("When expression");
      yield* play.type(HtmlLocator.label("Search keybindings"), "Terminal: Toggle");
      yield* play.click(HtmlLocator.label("Edit when clause for Terminal: Toggle"));
      yield* play.type(expression, "!terminalFocus");
      yield* play.click(HtmlLocator.role("button", { name: "Condition" }));

      yield* play.expect(expression).toHaveValue("!terminalFocus");
      yield* play.expect(HtmlLocator.label("Negate condition")).toExist();

      yield* play.click(
        Locator.inside(
          HtmlLocator.role("combobox", { name: "Condition" }),
          Locator.text("Condition"),
        ),
      );
      yield* play.click(HtmlLocator.role("option", { name: "terminalOpen" }));
      yield* play.expect(expression).toHaveValue("!terminalFocus && terminalOpen");
    }).pipe(Effect.provide(settingsApp("/settings/keybindings"))),
);

it.effect(
  "settings search finds Language by every displayed language name, as apps/web (#63861)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const field = HtmlLocator.role("combobox", { name: "Search settings" });
      for (const name of ["Polski", "Polish", "Chinese (Simplified)"]) {
        yield* play.type(field, name);
        yield* play.expect(HtmlLocator.role("option", { name: /^Language/ })).toExist();
      }
    }).pipe(Effect.provide(settingsApp("/settings/chat"))),
);

it.effect(
  "settings search finds Telemetry and Source control by their section titles, as apps/web (#64506)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const field = HtmlLocator.role("combobox", { name: "Search settings" });
      yield* play.type(field, "Privacy & telemetry");
      yield* play.expect(HtmlLocator.role("option", { name: /^Telemetry/ })).toExist();
      yield* play.type(field, "Source control providers");
      yield* play.expect(HtmlLocator.role("option", { name: /^Source control/ })).toExist();
    }).pipe(Effect.provide(settingsApp("/settings/chat"))),
);

it.effect("settings search finds Time format by its clock options, as apps/web (#64516)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const field = HtmlLocator.role("combobox", { name: "Search settings" });
    for (const option of ["12-hour", "24-hour"]) {
      yield* play.type(field, option);
      yield* play.expect(HtmlLocator.role("option", { name: /^Time format/ })).toExist();
    }
  }).pipe(Effect.provide(settingsApp("/settings/chat"))),
);

it.effect(
  "settings search finds settings for every host by Bitbucket Data Center, as apps/web (#64339)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.type(
        HtmlLocator.role("combobox", { name: "Search settings" }),
        "bitbucket data center squash",
      );
      yield* play
        .expect(HtmlLocator.role("option", { name: /^Remove agent credits when merging/ }))
        .toExist();
    }).pipe(Effect.provide(settingsApp("/settings/chat"))),
);

it.effect(
  "a search jump to a row under a page's Advanced opens it, on that page or from another, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      const advanced = HtmlLocator.role("button", { name: "Advanced" });
      const result = HtmlLocator.role("option", { name: /^Show skills in slash menu/ });
      const row = Locator.attr("id", "skills-in-slash-menu");
      // From General to the Chat page's Advanced.
      yield* play.type(search, "skills in slash menu");
      yield* play.click(result);
      yield* play.expect(row).toExist();
      yield* play.mounted(RevealSettingsTarget, "skills-in-slash-menu");
      // Closed again, a jump from the Chat page itself reopens it.
      yield* play.click(advanced);
      yield* play.expect(advanced).toHaveAttribute("aria-expanded", "false");
      yield* play.type(search, "skills in slash menu");
      yield* play.click(result);
      yield* play.expect(advanced).toHaveAttribute("aria-expanded", "true");
      yield* play.expect(row).toExist();
    }).pipe(Effect.provide(settingsApp("/settings/general"))),
);

it.effect(
  "tabbing out of the narrow settings search closes it, and other focus moves keep its text, as apps/web (#71099)",
  () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set("(width < 48rem)", true);
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      const outside = HtmlLocator.role("button", { name: "Advanced" });
      yield* play.focus(search);
      yield* play.type(search, "send");
      // Focus that moves without Tab, such as to a toast, keeps the typed search.
      yield* play.focus(outside);
      yield* play.expect(search).toHaveValue("send");
      yield* play.focus(search);
      yield* play.press("Tab");
      yield* play.focus(outside);
      yield* play.expect(search).toHaveValue("");
    }).pipe(Effect.provide(Layer.merge(settingsApp("/settings/chat"), TestMediaQueries.layer))),
);

it.effect(
  "holding phone alerts is one switch over every machine that publishes activity, and search finds it only there",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      const hold = HtmlLocator.label("Hold phone alerts while you're at your computer");
      yield* play.type(search, "hold phone alerts");
      yield* play.expect(HtmlLocator.role("option", { name: /^Hold phone alerts/ })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Clear settings search" }));

      yield* play.click(hold);
      yield* play.expect(hold).toHaveAttribute("aria-checked", "false");
      const writes = (environmentId: EnvironmentId | null) =>
        (environmentId === null
          ? servers.primary
          : servers.get(environmentId)
        ).settings.settingsWrites.map((write) => write.patch);
      assert.deepInclude(writes(null), { holdPhoneAlertsAtComputer: false });
      assert.deepInclude(writes(STUDIO), { holdPhoneAlertsAtComputer: false });
      // A machine that doesn't publish activity keeps its setting.
      assert.notDeepInclude(writes(OLD_BOX), { holdPhoneAlertsAtComputer: false });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/general",
            primary: { capabilities: PHONE_ALERT_CAPABILITIES },
            saved: [
              { environmentId: STUDIO, label: "Studio", capabilities: PHONE_ALERT_CAPABILITIES },
              {
                environmentId: OLD_BOX,
                label: "Old box",
                capabilities: { ...DEFAULT_CAPABILITIES, phoneAlertHold: true },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "without a machine that holds phone alerts, General and search leave the switch out",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      yield* play.expect(HtmlLocator.label("Only when a thread needs you")).toExist();
      yield* play
        .expect(HtmlLocator.label("Hold phone alerts while you're at your computer"))
        .toBeAbsent();
      yield* play.type(search, "hold phone alerts");
      yield* play.expect(Locator.text("No settings found", { exact: false })).toExist();
    }).pipe(Effect.provide(settingsApp("/settings/general"))),
);
