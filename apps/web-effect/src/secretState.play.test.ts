import * as Route from "effect/ui/Route";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { PairingScreen } from "./components/PairingScreen.ts";
import {
  restoreTextGenerators,
  TextGeneratorsModel,
} from "./components/settings/AgentsProviderSections.ts";
import { ProvidersSettingsModel } from "./components/settings/AgentsProvidersState.ts";
import { restoreProvidersSettings } from "./components/settings/ProvidersSettings.ts";
import { SecretRequestCard } from "./components/thread/RequestCards.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";
import { underI18n } from "../testkit/I18n.ts";

// Fake values only: the assertions look for them in what the Router writes to history.state.
const FAKE_TOKEN = "fake-pairing-token-0000";
const FAKE_SECRET = "fake-secret-value-0000";
const SAVED_MARKER = "plain-state-is-saved";

const TestRoute = Route.union({
  Form: Route.make("/"),
  Elsewhere: Route.make("/elsewhere"),
  NotFound: Route.make("/*"),
});

const SecretFormsMessage = UiSchema.TaggedEnum({ ChangedRoute: { route: TestRoute } });

/**
 * Draws the secret forms on `/` only, so Back mounts them again from what history kept. The
 * plain `marker` shows the test that the Router did save a snapshot.
 */
const SecretForms = Html.component({
  name: "SecretForms",
  props: Schema.Struct({ route: TestRoute }),
  model: Schema.Struct({ route: TestRoute, marker: Schema.String }),
  message: SecretFormsMessage,
}).make({
  init: ($) => ({ route: $.props.route, marker: SAVED_MARKER }),
  subscriptions: ({ model }) => [
    Router.subscription(TestRoute, model.route, (route) =>
      SecretFormsMessage.ChangedRoute({ route }),
    ),
  ],
  update: { ChangedRoute: ($, { route }) => $.evolve({ route }) },
  view: (h, model) =>
    model.route._tag !== "Form"
      ? h.div
      : h.div.children(
          PairingScreen(h, { props: { reason: "unauthenticated" } }),
          SecretRequestCard(h, {
            props: {
              _tag: "SecretRequest",
              id: TurnItemId.make("item-secret"),
              threadId: ThreadId.make("thread-1"),
              label: "API token",
              reasonBefore: "",
              link: null,
              reasonAfter: "",
              outcome: "pending",
              inputs: [{ key: "", label: "API token", placeholder: "Token", secret: true }],
              privacyNote: "Stored on the server.",
              privacyLabel: "Hidden from agent",
              pending: true,
              statusLabel: "",
            },
          }),
        ),
});

it.effect(
  "typed secrets are never written to history.state, and Back restores empty fields",
  () => {
    const history = Router.memoryHistory("/");
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(SecretForms), Router.props(TestRoute));
      const pairingToken = HtmlLocator.label("Pairing token");
      const requestedSecret = HtmlLocator.label("API token");
      yield* play.type(pairingToken, FAKE_TOKEN);
      yield* play.type(requestedSecret, FAKE_SECRET);
      yield* play.expect(pairingToken).toHaveValue(FAKE_TOKEN);

      const router = yield* Router.Router;
      yield* router.push(TestRoute.Elsewhere({}));
      yield* play.expect(pairingToken).toBeAbsent();
      yield* router.back;

      const saved = JSON.stringify(history.current().state);
      assert.include(saved, SAVED_MARKER);
      assert.notInclude(saved, FAKE_TOKEN);
      assert.notInclude(saved, FAKE_SECRET);
      yield* play.expect(pairingToken).toHaveValue("");
      yield* play.expect(requestedSecret).toHaveValue("");
    }).pipe(
      Effect.provide(
        Router.memory({ routes: TestRoute, history }).pipe(Layer.provideMerge(makePlayApp())),
      ),
    );
  },
);

// What the Router writes for an instance with a `restore`: its output, encoded as JSON.
const encodeProviders = Schema.encodeUnknownSync(Schema.toCodecJson(ProvidersSettingsModel));
const encodeTextGenerators = Schema.encodeUnknownSync(Schema.toCodecJson(TextGeneratorsModel));

it("providers: typed credentials, callback URLs and variable values are cleared on save", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model: ProvidersSettingsModel = {
    selectedInstanceId: instanceId,
    refreshing: false,
    updating: [],
    updatingAll: false,
    actionsOpen: null,
    saveMarks: {},
    error: null,
    notice: null,
    auth: {},
    authPending: null,
    authWatching: null,
    authMethod: {},
    terminalError: {},
    credentialValues: { [instanceId]: { apiKey: FAKE_SECRET } },
    callbackUrl: { [instanceId]: `http://localhost:1455/callback?code=${FAKE_TOKEN}` },
    install: {},
    installWatching: null,
    adding: false,
    addDriver: "",
    addLabel: "",
    addStep: 0,
    addInstanceId: null,
    addManualMenuOpen: false,
    addAttempted: false,
    addAccentColor: "",
    addConfig: {},
    addDrafts: {},
    addAcpMode: null,
    addAcpAgent: null,
    addSaving: false,
    addAdvancedOpen: false,
    addCodexAccount: "cli",
    addCommandArgs: [],
    addVariables: [],
    chatGptAccountName: null,
    chatGptInstanceId: null,
    chatGptCreating: false,
    acpQuery: "",
    acpPreparing: null,
    acpPrepareError: null,
    removal: null,
    confirmSignOut: null,
    confirmRemoveRuntime: null,
    confirmCodexCliSwitch: null,
    removingRuntime: null,
    variableDraft: { instanceId, name: "API_KEY", value: FAKE_SECRET, sensitive: true },
    customModelDraft: null,
    customModelEdit: null,
    modelFilter: "",
    overrideInheritanceOpen: false,
    accountMenu: null,
    nowMs: 0,
    manualRefresh: null,
  };
  const saved = JSON.stringify(encodeProviders(restoreProvidersSettings(model)));
  assert.include(saved, "API_KEY");
  assert.notInclude(saved, FAKE_SECRET);
  assert.notInclude(saved, FAKE_TOKEN);
});

it("text generators: the typed API key is cleared on save, the saved id is kept", () => {
  const savedId = ProviderInstanceId.make("openai-1");
  const restored = restoreTextGenerators({
    draft: {
      editingId: null,
      preset: "openai",
      baseUrl: "https://api.openai.com/v1",
      label: "",
      apiKey: FAKE_SECRET,
      apiKeyReference: null,
      keyValid: true,
      step: 1,
      checking: true,
      checkError: null,
      savedId,
      modelCount: 3,
      attempted: true,
    },
    removing: null,
    showingModels: null,
    modelsQuery: "",
    refreshingModels: false,
    menu: null,
    testing: [],
    testResults: {},
    error: null,
  });
  assert.strictEqual(restored.draft?.savedId, savedId);
  assert.strictEqual(restored.draft?.checking, false);
  assert.notInclude(JSON.stringify(encodeTextGenerators(restored)), FAKE_SECRET);
});
