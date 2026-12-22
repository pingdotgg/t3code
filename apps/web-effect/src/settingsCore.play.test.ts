import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { Html } from "effect/ui/html";
import * as Schema from "effect/Schema";

import { SettingsEvents, SettingsProps, SettingsView } from "./components/SettingsView.ts";
import { AppNoDeps } from "./components/App.ts";
import { resolveCoreTheme, themeModes } from "./domain/settings/CoreThemes.ts";
import { EnvironmentId } from "@t3tools/contracts";

import * as EnvironmentServices from "./services/EnvironmentServices.ts";
import * as ServerSettingsApi from "./services/ServerSettingsApi.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import { I18n } from "./i18n/I18n.ts";
import { loadLocale } from "./i18n/messages.ts";
import { AppRoute } from "./routes.ts";
import * as Toast from "./ui/Toast.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "./services/SettingsCoreApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";

const STUDIO = EnvironmentId.make("studio");

const testLayer = LayersFixtures.makeTest({ url: "/settings" });

// App owns the UI language; the harness stands in for it and passes SettingsView's events up.
const SettingsHarness = Html.component({
  name: "SettingsHarness",
  props: SettingsProps,
  model: Schema.Null,
  message: SettingsEvents,
  events: SettingsEvents,
}).make({
  init: () => null,
  update: ($, event) => $.emit(event),
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [SettingsView(h, { props: h.props, onEmit: (event) => event })],
        }),
    }),
});

const props = (section: string): SettingsProps => ({
  section,
  theme: "dark",
  palette: "default",
  inAppNotifications: false,
  serverSummary: null,
  projects: [],
});

it.effect("the Open source licenses page shows no settings scope row, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("open-source-licenses"));
    yield* play.expect(Locator.text("Applying settings for")).toBeAbsent();
    const threads = yield* HtmlPlay.make(SettingsHarness, props("threads"));
    yield* threads.expect(Locator.text("Applying settings for")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a section named like an Object property opens General", () =>
  Effect.gen(function* () {
    for (const section of ["toString", "constructor", "__proto__"]) {
      const play = yield* HtmlPlay.make(SettingsHarness, props(section));
      yield* play.expect(Locator.text("Time format")).toExist();
    }
  }).pipe(Effect.provide(testLayer)),
);

it.effect("search finds a setting on another page; settings there save and reset", () =>
  Effect.gen(function* () {
    const search = yield* HtmlPlay.make(SettingsHarness, props("general"));
    const field = HtmlLocator.role("combobox", { name: "Search settings" });
    yield* search.type(field, "send shortcut");
    yield* search.expect(Locator.text("Send shortcut")).toExist();
    yield* search.keydown(field, "Enter");
    assert.deepStrictEqual(search.root.emitted.at(-1), {
      _tag: "SelectedSection",
      section: "chat",
    });

    const chat = yield* HtmlPlay.make(SettingsHarness, props("chat"));
    yield* chat.click(HtmlLocator.label("Send shortcut"));
    yield* chat.click(Locator.text("+ Enter always", { exact: false }));
    const reset = HtmlLocator.label("Reset send shortcut to default");
    yield* chat.expect(reset).toExist();
    yield* chat.click(reset);
    yield* chat.expect(reset).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "settings search keeps its query after a result opens, and Escape on Clear clears it",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(SettingsHarness, props("general"));
      const field = HtmlLocator.role("combobox", { name: "Search settings" });
      yield* play.type(field, "send shortcut");
      yield* play.keydown(field, "Enter");
      yield* play.expect(field).toHaveValue("send shortcut");

      const clear = HtmlLocator.role("button", { name: "Clear settings search" });
      yield* play.keydown(clear, "Escape");
      yield* play.expect(field).toHaveValue("");
      yield* play.expect(field).toBeFocused();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("the narrow search button opens the search, and a section clicked there opens", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("general"));
    yield* play.click(HtmlLocator.role("button", { name: "Search settings" }));
    yield* play.expect(HtmlLocator.role("combobox", { name: "Search settings" })).toBeFocused();
    yield* play.expect(HtmlLocator.role("button", { name: "Search settings" })).toBeAbsent();
    yield* play.click(Locator.inside(HtmlLocator.role("navigation"), Locator.text("Chat")));
    assert.deepStrictEqual(play.root.emitted.at(-1), { _tag: "SelectedSection", section: "chat" });
    yield* play.expect(HtmlLocator.role("button", { name: "Search settings" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a search target its scope can't show offers the owning scope, then comes into view",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("local");
      const play = yield* HtmlPlay.make(SettingsHarness, {
        ...props("diagnostics"),
        environments: [
          { environmentId, label: "Laptop", primary: true, address: "http://laptop:3773" },
        ],
        jump: { seq: 1, targetId: "telemetry-export" },
      });
      yield* play
        .expect(
          Locator.text(
            "OpenTelemetry export is not available for the selected target. Choose its owning scope to continue.",
          ),
        )
        .toExist();
      // apps/web lists each environment by name and host.
      yield* play.expect(Locator.text("laptop:3773")).toExist();
      yield* play.click(Locator.text("Laptop"));
      assert.deepStrictEqual(play.root.emitted.at(-1), {
        _tag: "SelectedEnvironment",
        environmentId,
      });
    }).pipe(Effect.provide(testLayer)),
);

it.effect("an agent feedback target asks for an environment that supports it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, {
      ...props("maintenance"),
      environments: [
        { environmentId: EnvironmentId.make("local"), label: "Laptop", primary: true },
      ],
      jump: { seq: 1, targetId: "agent-feedback" },
    });
    yield* play
      .expect(
        Locator.text(
          "Agent feedback requires a supporting environment. Connect or update an environment to continue.",
        ),
      )
      .toExist();
    yield* play.expect(Locator.text("Laptop")).toBeAbsent();
  }).pipe(
    // The memory server never sends a config; this one reports no agentFeedback capability.
    Effect.provide(
      Layer.merge(testLayer, ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig())),
    ),
  ),
);

it.effect("keybindings record a shortcut, build a when clause, and reset to default", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("keybindings"));

    yield* play.type(HtmlLocator.label("Search keybindings"), "Terminal: Toggle");
    yield* play.click(HtmlLocator.label("Edit shortcut for Terminal: Toggle", { exact: false }));
    yield* play.keydown(HtmlLocator.label("Keybinding for Terminal: Toggle"), "k", { meta: true });
    yield* play.expect(HtmlLocator.label("Conflicts with ", { exact: false })).toExist();

    yield* play.click(HtmlLocator.label("Edit when clause for Terminal: Toggle"));
    yield* play.type(HtmlLocator.label("When expression"), "terminalFocus");
    yield* play.click(HtmlLocator.label("Negate terminalFocus"));
    yield* play.expect(Locator.text("!terminalFocus")).toExist();

    yield* play.click(Locator.text("Save"));
    yield* play.expect(Locator.text("Custom")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keybindings stay read-only while a project is selected, as apps/web (#59776)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, {
      ...props("keybindings"),
      projectScope: "github.com/acme/app",
    });
    yield* play
      .expect(Locator.text("Environment-wide setting. Select All projects to change it."))
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Add keybinding" })).toBeDisabled();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "Labs asks first-time visitors to accept that its features are unstable, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(SettingsHarness, props("labs"));
      yield* play
        .expect(HtmlLocator.role("dialog", { name: "Labs features are not stable" }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "I understand" }));
      yield* play
        .expect(HtmlLocator.role("dialog", { name: "Labs features are not stable" }))
        .toBeAbsent();
      yield* play.expect(HtmlLocator.label("Workflows")).toExist();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("labs writes server settings; the rail and search follow server capabilities", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("beta"));
    yield* play.click(HtmlLocator.role("button", { name: "I understand" }));

    const skippedRuns = HtmlLocator.label("Skipped runs kept");
    yield* play.expect(skippedRuns).toBeAbsent();
    yield* play.click(HtmlLocator.label("Workflows"));
    yield* play.expect(skippedRuns).toExist();

    // The memory server enables secret providers, so Secrets is in the rail and searchable.
    yield* play.expect(Locator.text("Secrets")).toExist();
    yield* play.type(HtmlLocator.role("combobox", { name: "Search settings" }), "secret providers");
    yield* play.expect(Locator.text("Secret providers")).toExist();
    // T3 Connect rows need a cloud sign-in the browser build doesn't have.
    yield* play.type(HtmlLocator.role("combobox", { name: "Search settings" }), "managed tunnel");
    yield* play.expect(Locator.text("No settings found")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("labs' skipped-runs field saves the count once the edit is committed", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("beta"));
    yield* play.click(HtmlLocator.role("button", { name: "I understand" }));
    yield* play.click(HtmlLocator.label("Workflows"));
    const kept = HtmlLocator.label("Skipped runs kept");
    yield* play.type(kept, "7");
    const saved = () =>
      Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
        Stream.runHead(api.serverState),
      ).pipe(Effect.map((state) => Option.getOrThrow(state).settings.workflowSkippedRunsKept));
    assert.notStrictEqual(yield* saved(), 7);
    yield* play.change(kept, "7");
    assert.strictEqual(yield* saved(), 7);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("labs' MCP gateway switch saves the server setting and is searchable", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("labs"));
    yield* play.click(HtmlLocator.role("button", { name: "I understand" }));
    const saved = () =>
      Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
        Stream.runHead(api.serverState),
      ).pipe(Effect.map((state) => Option.getOrThrow(state).settings.mcpGatewayEnabled));
    assert.strictEqual(yield* saved(), false);
    yield* play.click(HtmlLocator.label("MCP gateway"));
    assert.strictEqual(yield* saved(), true);

    yield* play.type(HtmlLocator.role("combobox", { name: "Search settings" }), "mcp gateway");
    yield* play.expect(Locator.text("MCP gateway")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("labs' background compaction switch saves the server setting, as apps/web (#52992)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("labs"));
    yield* play.click(HtmlLocator.role("button", { name: "I understand" }));
    const saved = () =>
      Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
        Stream.runHead(api.serverState),
      ).pipe(Effect.map((state) => Option.getOrThrow(state).settings.backgroundCompactionEnabled));
    assert.strictEqual(yield* saved(), false);
    yield* play.click(HtmlLocator.label("Background compaction"));
    assert.strictEqual(yield* saved(), true);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("Tools shows in the rail and search once the MCP gateway is on", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("labs"));
    yield* play.click(HtmlLocator.role("button", { name: "I understand" }));
    const tools = HtmlLocator.role("button", { name: "Tools" });
    yield* play.expect(tools).toBeAbsent();
    yield* play.click(HtmlLocator.label("MCP gateway"));
    yield* play.expect(tools).toExist();
    yield* play.type(HtmlLocator.role("combobox", { name: "Search settings" }), "mcp servers");
    yield* play.expect(Locator.text("MCP servers")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("appearance's thread details menu toggles an item and resets to the default", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("appearance"));
    yield* play.expect(HtmlLocator.label("Thread details: 11 of 16 on")).toExist();
    yield* play.click(HtmlLocator.label("Thread details: 11 of 16 on"));
    yield* play.click(HtmlLocator.label("Machine load"));
    yield* play.expect(HtmlLocator.label("Thread details: 12 of 16 on")).toExist();
    yield* play.click(HtmlLocator.label("Reset thread details to default"));
    yield* play.expect(HtmlLocator.label("Thread details: 11 of 16 on")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("appearance follows the system, imports a theme file and uses it for one mode", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("appearance"));
    // App paints whatever the shared theme store resolves to; the memory OS asks for light.
    const resolved = Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      const state = Option.getOrThrow(yield* Stream.runHead(api.themeState));
      return resolveCoreTheme(state, false);
    });
    const lastTheme = () => resolved.pipe(Effect.map((theme) => theme.appearance));
    const lastPalette = () => resolved.pipe(Effect.map((theme) => theme.paletteId));

    yield* play.click(HtmlLocator.label("Use dark mode"));
    assert.strictEqual(yield* lastTheme(), "dark");
    yield* play.click(HtmlLocator.label("Follow the system appearance"));
    assert.strictEqual(yield* lastTheme(), "light");

    yield* play.click(Locator.text("Add theme"));
    yield* play.type(
      HtmlLocator.label("Theme JSON"),
      JSON.stringify({
        version: 1,
        name: "Paper",
        appearance: "light",
        colors: { canvas: "#fafaf7" },
      }),
    );
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-panel"), Locator.text("Add theme")),
    );
    const paperActive = HtmlLocator.label("Use Paper theme, currently active");
    yield* play.expect(paperActive).toExist();

    // Halves: Grove for dark, Paper stays for light.
    yield* play.click(HtmlLocator.label("Use Grove dark mode"));
    yield* play.click(HtmlLocator.label("Use dark mode"));
    assert.strictEqual(yield* lastPalette(), "grove");
    yield* play.click(HtmlLocator.label("Use light mode"));
    assert.strictEqual(yield* lastTheme(), "light");
    assert.strictEqual(yield* lastPalette(), "default");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a new theme's name field suggests Rosewood, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("appearance"));
    yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
    yield* play
      .expect(HtmlLocator.label("Theme name"))
      .toHaveAttribute("placeholder", "e.g. Rosewood");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the theme editor's Filter colors ignores accents; Escape clears it (#52320)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("appearance"));
    yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
    const filter = HtmlLocator.label("Filter colors");
    const role = (name: string) => Locator.attr("data-theme-color-role", name);
    yield* play.type(filter, "Bördér");
    yield* play.expect(role("border")).toExist();
    yield* play.expect(role("canvas")).toBeAbsent();
    yield* play.type(filter, "zzz");
    yield* play.expect(Locator.text("No matches.")).toExist();
    yield* play.keydown(filter, "Escape");
    yield* play.expect(filter).toHaveValue("");
    yield* play.expect(role("canvas")).toExist();
    yield* play.expect(HtmlLocator.label("Theme name")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the theme editor spotlights a color's uses and arms Inspect, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("appearance"));
    yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
    yield* play.expect(Locator.text("Select a color below")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Show Background usage" }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Hide Background usage" }))
      .toHaveAttribute("aria-pressed", "true");
    yield* play
      .expect(HtmlLocator.role("dialog", { name: "Create theme" }))
      .toHaveText(/Background · \d+ uses?/);
    yield* play.click(HtmlLocator.role("button", { name: "Inspect app colors" }));
    yield* play.expect(Locator.text("Select an element · Esc to cancel")).toExist();
    // Cancel leaves Inspect and clears the selection.
    yield* play.click(HtmlLocator.role("button", { name: "Cancel inspecting app colors" }));
    yield* play.expect(Locator.text("Select a color below")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Show Background usage" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a new theme named like an installed one adds its other palette, as apps/web", () =>
  Effect.gen(function* () {
    const api = yield* SettingsCoreApi.SettingsCoreApi;
    const themes = Effect.map(
      Stream.runHead(api.themeState),
      (state) => Option.getOrThrow(state).customThemes,
    );
    yield* api.updateThemeState({
      customThemes: [
        { id: "cafe", label: "Café", appearance: "light", colors: { canvas: "#fafaf7" } },
      ],
    });
    const play = yield* HtmlPlay.make(SettingsHarness, props("appearance"));
    yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
    // The same name with its accent written as a separate mark is the same theme.
    yield* play.type(HtmlLocator.label("Theme name"), "Cafe\u0301");
    yield* play.expect(HtmlLocator.label("Theme appearance")).toHaveText(/Dark/);
    yield* play.click(HtmlLocator.role("button", { name: "Add dark palette" }));

    const [cafe, ...others] = yield* themes;
    assert.deepStrictEqual(others, []);
    assert.strictEqual(cafe?.label, "Café");
    assert.deepStrictEqual(themeModes(cafe ?? null), ["light", "dark"]);

    // Editing the pair keeps both palettes, and its name can't take another theme's palette.
    yield* api.updateThemeState({
      customThemes: [
        ...(yield* themes),
        { id: "dusk", label: "Dusk", appearance: "dark", colors: { canvas: "#101010" } },
      ],
    });
    yield* play.click(HtmlLocator.label("Edit Café"));
    yield* play.type(HtmlLocator.label("Theme name"), "Café au lait");
    yield* play.click(HtmlLocator.role("button", { name: "Save changes" }));
    const [renamed] = yield* themes;
    assert.strictEqual(renamed?.label, "Café au lait");
    assert.deepStrictEqual(themeModes(renamed ?? null), ["light", "dark"]);

    yield* play.click(HtmlLocator.label("Edit Café au lait"));
    yield* play.type(HtmlLocator.label("Theme name"), "Dusk");
    yield* play.click(HtmlLocator.role("button", { name: "Merge into “Dusk”" }));
    yield* play
      .expect(Locator.text("“Dusk” already has a dark palette. Pick another name."))
      .toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "voice keeps this device's preferences read-only while a project is selected, as apps/web (#59872)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(SettingsHarness, {
        ...props("voice"),
        projectScope: "github.com/acme/app",
      });
      const locked = (locator: Locator.Locator) =>
        Locator.inside(Locator.attr("inert", ""), locator);
      yield* play.expect(locked(Locator.attr("aria-label", "Clean up transcripts"))).toExist();
      yield* play
        .expect(locked(Locator.attr("aria-label", "Add a word or phrase to the Dictionary")))
        .toExist();
      yield* play.expect(locked(Locator.attr("aria-label", "Read-aloud provider"))).toExist();
      yield* play
        .expect(
          Locator.attr(
            "aria-description",
            "Saved on this device. Select All projects to change it.",
          ),
        )
        .toExist();
      // Refreshing the microphone list changes no preference.
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      const refresh = Locator.attr("aria-label", "Refresh microphones");
      yield* play.expect(refresh).toExist();
      yield* play.expect(locked(refresh)).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("voice tells an unchosen destination apart from a saved Off", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("voice"));
    const destination = HtmlLocator.label("Transcribe with");

    yield* play.expect(destination).toHaveText(/Not set/);
    yield* play.click(destination);
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "select-popup"),
        Locator.text("Off", { exact: true }),
      ),
    );
    yield* play.expect(destination).toHaveText(/Off/);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("voice offers every environment's cloud providers, each through its own key", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("voice"));
    const destination = HtmlLocator.label("Transcribe with");
    const popup = Locator.attr("data-slot", "select-popup");

    yield* play.click(destination);
    yield* play.expect(Locator.inside(popup, Locator.text("Cloud via Memory"))).toExist();
    yield* play.expect(Locator.inside(popup, Locator.text("Cloud via Studio"))).toExist();
    // Laptop transcribes locally only, so it is an environment choice without a cloud group.
    yield* play.expect(Locator.inside(popup, Locator.text("Laptop", { exact: true }))).toExist();
    yield* play.expect(Locator.inside(popup, Locator.text("Cloud via Laptop"))).toBeAbsent();

    // Studio has no OpenAI key yet: saving one there enables it for this device.
    yield* play.click(HtmlLocator.label("OpenAI via Studio"));
    yield* play.expect(Locator.text("Use OpenAI for dictation?")).toExist();
    yield* play.type(HtmlLocator.label("OpenAI API key"), "sk-studio-test-key");
    yield* play.click(Locator.text("Save and enable", { exact: true }));
    yield* play.expect(destination).toHaveText(/OpenAI via Studio/);
    yield* play.expect(HtmlLocator.label("Manage key")).toExist();
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    assert.deepStrictEqual(yield* core.cloudSpeechKeys(STUDIO), {
      openai: true,
      xai: true,
      openrouter: false,
    });

    // An environment that can't transcribe says so, by its own name.
    yield* play.click(destination);
    yield* play.click(Locator.inside(popup, Locator.text("Studio", { exact: true })));
    yield* play
      .expect(Locator.text("Studio can’t transcribe audio locally. Choose another destination."))
      .toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/settings" },
        SettingsCoreApiFixtures.makeMemory({
          voiceEnvironments: [
            {
              environmentId: T3ServerFixtures.memoryEnvironmentId,
              label: "Memory",
              connected: true,
              voiceTranscription: true,
              localDefault: false,
              cloudVoiceTranscription: true,
              secretSources: [],
              cloudSpeechReferences: [],
            },
            {
              environmentId: STUDIO,
              label: "Studio",
              connected: true,
              voiceTranscription: false,
              localDefault: false,
              cloudVoiceTranscription: true,
              secretSources: [],
              cloudSpeechReferences: [],
            },
            {
              environmentId: EnvironmentId.make("laptop"),
              label: "Laptop",
              connected: true,
              voiceTranscription: true,
              localDefault: false,
              cloudVoiceTranscription: false,
              secretSources: [],
              cloudSpeechReferences: [],
            },
          ],
        }),
      ),
    ),
  ),
);

it.effect(
  "with no voice destination, Transcribe with names the computer a first dictation uses",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(SettingsHarness, props("voice"));
      yield* play
        .expect(
          Locator.text("Your first dictation uses This Mac, so audio stays on this computer."),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/settings" },
          SettingsCoreApiFixtures.makeMemory({
            voiceEnvironments: [
              {
                environmentId: T3ServerFixtures.memoryEnvironmentId,
                label: "This Mac",
                connected: true,
                voiceTranscription: true,
                localDefault: true,
                cloudVoiceTranscription: false,
                secretSources: [],
                cloudSpeechReferences: [],
              },
            ],
          }),
        ),
      ),
    ),
);

it.effect("voice's model rows follow the environment audio goes to, not the settings scope", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("voice"));
    const destination = HtmlLocator.label("Transcribe with");
    const popup = Locator.attr("data-slot", "select-popup");

    yield* play.click(destination);
    yield* play.click(Locator.inside(popup, Locator.text("Studio", { exact: true })));
    // Studio's own catalog, though the page is scoped to the memory environment.
    yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
    const models = HtmlLocator.role("group", { name: "Models" });
    yield* play
      .expect(Locator.inside(models, Locator.text("Studio Turbo", { exact: true })))
      .toExist();
    yield* play.expect(Locator.text("Large", { exact: true })).toBeAbsent();
    // A model action runs there too.
    yield* play.click(Locator.inside(models, Locator.text("Download", { exact: true })));
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    const studio = yield* core.speechCatalog(STUDIO);
    assert.isTrue(
      studio.models.some((model) => model.id === "studio-turbo" && model.state === "installed"),
    );
    const memory = yield* core.speechCatalog(T3ServerFixtures.memoryEnvironmentId);
    assert.isFalse(
      memory.models.some((model) => model.id === "large" && model.state === "installed"),
    );

    // An environment that can't transcribe offers no model rows.
    yield* play.click(destination);
    yield* play.click(Locator.inside(popup, Locator.text("Laptop", { exact: true })));
    yield* play.expect(Locator.text("Studio Turbo", { exact: true })).toBeAbsent();
    yield* play.expect(HtmlLocator.label("Transcription language")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/settings" },
        SettingsCoreApiFixtures.makeMemory({
          voiceEnvironments: [
            {
              environmentId: T3ServerFixtures.memoryEnvironmentId,
              label: "Memory",
              connected: true,
              voiceTranscription: true,
              localDefault: false,
              cloudVoiceTranscription: false,
              secretSources: [],
              cloudSpeechReferences: [],
            },
            {
              environmentId: STUDIO,
              label: "Studio",
              connected: true,
              voiceTranscription: true,
              localDefault: false,
              cloudVoiceTranscription: false,
              secretSources: [],
              cloudSpeechReferences: [],
            },
            {
              environmentId: EnvironmentId.make("laptop"),
              label: "Laptop",
              connected: true,
              voiceTranscription: false,
              localDefault: false,
              cloudVoiceTranscription: false,
              secretSources: [],
              cloudSpeechReferences: [],
            },
          ],
          speechCatalogs: {
            [STUDIO]: {
              ...SettingsCoreApiFixtures.MEMORY_SPEECH_CATALOG,
              models: SettingsCoreApiFixtures.MEMORY_SPEECH_CATALOG.models.map((model) =>
                model.id === "large"
                  ? { ...model, id: "studio-turbo", name: "Studio Turbo" }
                  : model,
              ),
            },
          },
        }),
      ),
    ),
  ),
);

it.effect("voice's Advanced unloads the speech model from memory", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("voice"));

    yield* play.click(HtmlLocator.label("Transcribe with"));
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "select-popup"),
        Locator.text("Memory", { exact: true }),
      ),
    );
    const advanced = HtmlLocator.role("button", { name: "Advanced" });
    yield* play.expect(advanced).toExist();
    yield* play.click(advanced);
    yield* play.expect(Locator.text("Model memory")).toExist();
    yield* play.click(Locator.text("Unload now", { exact: true }));
    yield* play.expect(Locator.text("No speech model is loaded.")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Unload now" })).toBeDisabled();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("voice shows the essentials and folds the rest under Advanced, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("voice"));
    yield* play.click(HtmlLocator.label("Transcribe with"));
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "select-popup"),
        Locator.text("Memory", { exact: true }),
      ),
    );
    yield* play.expect(HtmlLocator.label("Transcription language")).toExist();
    // The Model line names the model in use without opening the browser.
    yield* play.expect(Locator.text("Base (English) · 143 MB · Ready")).toExist();
    yield* play.expect(HtmlLocator.label("Silence filtering")).toBeAbsent();
    yield* play.expect(HtmlLocator.role("group", { name: "Models" })).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
    yield* play.expect(HtmlLocator.label("Silence filtering")).toExist();
    yield* play.expect(HtmlLocator.role("group", { name: "Microphone" })).toExist();
    yield* play.expect(HtmlLocator.role("group", { name: "Models" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("voice loads the environment's models and downloads one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("voice"));

    // A separate cleanup model starts from the text generation model and turns off again.
    yield* play.click(HtmlLocator.label("Clean up transcripts"));
    yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
    yield* play.click(HtmlLocator.label("Use a separate cleanup model"));
    yield* play.expect(HtmlLocator.label("Cleanup model")).toExist();
    yield* play.click(HtmlLocator.label("Use a separate cleanup model"));
    yield* play.expect(HtmlLocator.label("Cleanup model")).toBeAbsent();

    // A cloud provider asks for consent first; Grok's key is already saved on Memory.
    yield* play.click(HtmlLocator.label("Transcribe with"));
    yield* play.click(Locator.text("Grok Voice Transcribe", { exact: true }));
    yield* play.click(Locator.text("Use Grok Voice Transcribe", { exact: true }));
    yield* play.expect(Locator.text("The provider detects your language automatically.")).toExist();
    yield* play.expect(HtmlLocator.label("Manage key")).toExist();

    yield* play.click(HtmlLocator.label("Transcribe with"));
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "select-popup"),
        Locator.text("Memory", { exact: true }),
      ),
    );
    yield* play.expect(HtmlLocator.label("Transcription language")).toExist();
    // apps/web's model cards: the only downloadable model, then the only one to switch to.
    const models = HtmlLocator.role("group", { name: "Models" });
    yield* play.click(Locator.inside(models, Locator.text("Download", { exact: true })));
    yield* play.click(Locator.inside(models, Locator.text("Use model", { exact: true })));
    // Large is now selected; the previous model is installed, so it offers "Use model".
    yield* play.expect(Locator.text("Download", { exact: true })).toBeAbsent();
    yield* play.expect(Locator.inside(models, Locator.text("Selected", { exact: true }))).toExist();
    yield* play
      .expect(Locator.inside(models, Locator.text("Use model", { exact: true })))
      .toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("General's Language row switches the app's language live", () =>
  Effect.gen(function* () {
    // The catalog is a lazy chunk; load it first so the switch settles inside the step.
    assert.isTrue(yield* loadLocale("de"));
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("Notifications")).toExist();
    yield* play.click(HtmlLocator.label("Language"));
    yield* play.click(Locator.text("Deutsch"));
    yield* play.expect(Locator.text("Benachrichtigungen")).toExist();
    // Search matches the German titles too.
    yield* play.type(
      HtmlLocator.role("combobox", { name: "Einstellungen durchsuchen" }),
      "Tastenkürzel zum Senden",
    );
    yield* play.expect(Locator.text("Chat")).toExist();
    yield* play.expect(Locator.text("Tastenkürzel zum Senden")).toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/settings/general" }))),
);

it.effect(
  "settings says Loading, not Reconnect, while the scope's machine connects, as apps/web (#59909)",
  () =>
    Effect.gen(function* () {
      const other = EnvironmentId.make("env-other");
      const play = yield* HtmlPlay.make(SettingsHarness, {
        ...props("beta"),
        scope: other,
        environments: [
          { environmentId: T3ServerFixtures.memoryEnvironmentId, label: "Local", primary: true },
          { environmentId: other, label: "Other", primary: false, offline: true, connecting: true },
        ],
      });
      yield* play.expect(Locator.text("Loading…")).toExist();
      yield* play.expect(Locator.text("Reconnect Other to change its settings.")).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a server setting saves on the machine the scope picker chose", () => {
  const other = EnvironmentId.make("env-other");
  const environments = [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      ...LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
      environmentId: other,
      label: "Other",
      primary: false,
    },
  ];
  const workflowsOn = (
    state: Option.Option<{ readonly settings: { readonly workflowsEnabled: boolean } }>,
  ) => Option.getOrThrow(state).settings.workflowsEnabled;
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, {
      ...props("beta"),
      scope: other,
      environments: environments.map(({ environmentId, label, primary }) => ({
        environmentId,
        label,
        primary,
      })),
    });
    yield* play.click(HtmlLocator.role("button", { name: "I understand" }));
    yield* play.click(HtmlLocator.label("Workflows"));

    const services = yield* EnvironmentServices.EnvironmentServices;
    const onOther = yield* Effect.flatMap(ServerSettingsApi.ServerSettingsApi, (api) =>
      Stream.runHead(api.serverState),
    ).pipe(Effect.provide(services.get(other)));
    const onPrimary = yield* Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
      Stream.runHead(api.serverState),
    );
    assert.isTrue(workflowsOn(onOther));
    assert.isFalse(workflowsOn(onPrimary));
  }).pipe(
    // The memory server never sends a config, and the page waits for its machine's.
    Effect.provide(
      LayersFixtures.makeTest({
        url: "/settings",
        environments,
        serverConfigs: { [other]: ServerConfigFixtures.serverConfig() },
      }),
    ),
  );
});

it.effect(
  "settings says Loading until a connected machine's config arrives, then shows the page, as apps/web (#59909)",
  () => {
    const config = Deferred.makeUnsafe<ReturnType<typeof ServerConfigFixtures.serverConfig>>();
    const other = EnvironmentId.make("env-other");
    const environments = [
      LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
      {
        ...LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
        environmentId: other,
        label: "Other",
        primary: false,
      },
    ];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(SettingsHarness, {
        ...props("beta"),
        scope: other,
        environments: environments.map(({ environmentId, label, primary }) => ({
          environmentId,
          label,
          primary,
        })),
      });
      yield* play.expect(Locator.text("Loading…")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "I understand" })).toBeAbsent();

      yield* Deferred.succeed(config, ServerConfigFixtures.serverConfig());
      yield* play.expect(HtmlLocator.role("button", { name: "I understand" })).toExist();
      yield* play.expect(Locator.text("Loading…")).toBeAbsent();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTest({
          url: "/settings",
          environments,
          serverConfigs: { [other]: Deferred.await(config) },
        }),
      ),
    );
  },
);

it.effect("moving between pages of different scopes paints each page whole", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("providers"));
    const before = play.root.frames().length;
    play.root.setProps(props("general"));
    yield* play.expect(HtmlLocator.label("Project grouping")).toExist();
    const switched = play.root.frames().slice(before);
    assert.isFalse(switched.some((frame) => frame.includes("Loading settings…")));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("hovering a section warms its reads, so it opens whole", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props("general"));
    yield* play.fire(Locator.attr("data-settings-section", "providers"), "pointerenter");
    const before = play.root.frames().length;
    play.root.setProps(props("providers"));
    yield* play.expect(Locator.text("Add provider")).toExist();
    const opened = play.root
      .frames()
      .slice(before)
      .filter((frame) => !frame.includes("Project grouping"));
    assert.isTrue(opened[0]?.includes("Add provider"));
  }).pipe(Effect.provide(testLayer)),
);
