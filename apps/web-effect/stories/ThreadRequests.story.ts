import { DEFAULT_SERVER_SETTINGS, SecretProviderKind } from "@t3tools/contracts/settings";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestHtmlHost from "effect/ui/html/testing/TestHtmlHost";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { RegisterSecretRequestFill } from "../src/components/thread/secretRequestFill.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import type { FakeTimeline } from "../testkit/server/Threads.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { type PlayAppOptions, PlayServers } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const button = (name: string) => HtmlLocator.role("button", { name });

/** The clamp turn, finished, followed by `items` the agent left for the user. */
const appWith = (
  items: ReadonlyArray<ReturnType<typeof Turns.item>>,
  options: Pick<PlayAppOptions, "history" | "saved"> & {
    readonly serverConfig?: NonNullable<PlayAppOptions["primary"]>["serverConfig"];
    readonly connections?: NonNullable<PlayAppOptions["primary"]>["connections"];
  } = {},
) => {
  const timeline: FakeTimeline = {
    projection: {
      ...clampTurn,
      runs: [Turns.run("run-1", 1, "completed", "msg-user")],
      messages: clampTurn.messages.filter((message) => message.id === "msg-user"),
      visibleTurnItems: [...clampTurn.visibleTurnItems, ...items],
      turnItems: [...clampTurn.visibleTurnItems, ...items].map((row) => row.item),
    },
  };
  return threadApp({
    url: `/local/${THREAD}`,
    ...(options.history === undefined ? {} : { history: options.history }),
    ...(options.saved === undefined ? {} : { saved: options.saved }),
    primary: {
      ...(options.serverConfig === undefined ? {} : { serverConfig: options.serverConfig }),
      ...(options.connections === undefined ? {} : { connections: options.connections }),
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: { timelines: { [THREAD]: timeline } },
    },
  });
};

/** A test host runs no mounts: answers the one named `name`, as the browser's would report. */
const answerMount = (name: string, value: unknown) =>
  Effect.map(TestHost.TestHost, (test) => {
    for (const entry of test.host.mounts()) if (entry.mount.name === name) entry.answer(value);
  });

const TYPED_SECRET = "fake-secret-value-0000";
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const history = Router.memoryHistory(`/local/${THREAD}`);

it.effect(
  "a secret request names its link and variable once, keeps its privacy note behind a label, and takes a paste into a blank field [#53630, #53631, #53632, #55206, #61064, #53633]",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const field = HtmlLocator.label("OPENAI_API_KEY");
      yield* play.expect(field).toExist();

      yield* play
        .expect(HtmlLocator.role("link", { name: "platform.openai.com" }))
        .toHaveAttribute("href", "https://platform.openai.com/api-keys");
      yield* play.expect(Locator.text("Open platform.openai.com", { exact: false })).toBeAbsent();
      // The variable's name, the field's label, and its prefix before the value.
      yield* play.expect(Locator.text("OPENAI_API_KEY", { exact: false })).toHaveCount(2);
      yield* play.expect(field).toHaveAttribute("type", "password");
      yield* play.expect(button("Save securely")).toBeDisabled();
      yield* play.click(button("Show OPENAI_API_KEY"));
      yield* play.expect(field).toHaveAttribute("type", "text");

      const privacy = button("Hidden from agent");
      yield* play.expect(privacy).toHaveAttribute("aria-describedby", /privacy/);
      yield* play.click(privacy);
      yield* play.expect(HtmlLocator.role("dialog", { name: "OPENAI_API_KEY" })).toExist();
      yield* play.click(privacy);
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();

      // Leaving the page saves its state in history; a typed secret is never part of it.
      yield* play.type(field, TYPED_SECRET);
      const router = yield* Router.Router;
      yield* router.navigate("/new");
      yield* router.back;
      yield* play.expect(field).toExist();
      const saved = encodeJson(history.current().state);
      assert.include(saved, "ThreadView");
      assert.notInclude(saved, TYPED_SECRET);

      // A field holding only spaces is still blank, so a paste into the composer fills it.
      yield* play.type(field, "   ");
      yield* play.mounted(RegisterSecretRequestFill, Redacted.make("sk-test-dummy-value"));
      yield* play.expect(field).toHaveValue("sk-test-dummy-value");
      yield* play.click(button("Save securely"));
      yield* play.expect(field).toBeAbsent();
      assert.deepStrictEqual(server.secrets.answered, [
        {
          threadId: ThreadId.make(THREAD),
          turnItemId: TurnItemId.make("secret-key"),
          answer: { type: "save", secret: "sk-test-dummy-value" },
        },
      ]);

      // A finished request's long name wraps rather than overflowing the card.
      yield* play
        .expect(
          Locator.text(
            "A_VERY_LONG_SECRET_NAME_WITHOUT_ANY_SPACES_AT_ALL · Saved securely and kept private",
            { exact: false },
          ),
        )
        .toHaveAttribute("class", /wrap-anywhere/);
    }).pipe(
      Effect.provide(
        appWith(
          [
            Turns.item(4, {
              id: "secret-long",
              type: "secret_request",
              label: "A_VERY_LONG_SECRET_NAME_WITHOUT_ANY_SPACES_AT_ALL",
              reason: "Needed once.",
              secretStatus: "saved",
            }),
            Turns.item(5, {
              id: "secret-key",
              type: "secret_request",
              label: "OPENAI_API_KEY",
              reason: "Create a key at https://platform.openai.com/api-keys to call the API.",
              secretStatus: "pending",
            }),
          ],
          { history },
        ),
      ),
    ),
);

it.effect("a click on a secret request's card focuses its first empty field", () =>
  Effect.gen(function* () {
    const host = yield* TestHtmlHost.TestHtmlHost;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.type(HtmlLocator.label("User"), "me");
    yield* answerMount("WatchSecretCardClick", undefined);
    const password = HtmlLocator.label("Password");
    yield* play.expect(password).toExist();
    yield* play.expect(password).toHaveAttribute("id", host.activeElement()?.attrs.id ?? "none");
  }).pipe(
    Effect.provide(
      appWith([
        Turns.item(4, {
          id: "secret-login",
          type: "secret_request",
          label: "Registry login",
          reason: "To pull the private image.",
          fields: [
            { name: "user", label: "User", secret: false },
            { name: "pass", label: "Password", secret: true },
          ],
          secretStatus: "pending",
        }),
      ]),
    ),
  ),
);

it.effect(
  "a report waits on consent in one card, and once sent opens and closes its preview [#53623, #52937]",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.attr("data-feedback-consent", ""))
        .toHaveText(/Sample subject.*SendDon't send$/s);
      yield* play.click(button("Send"));

      // apps/web: a settled report is a button, so it opens from the keyboard as from a click.
      const toggle = button("Feedback for the T3 team · Sent");
      yield* play.expect(toggle).toHaveAttribute("aria-expanded", "false");
      yield* play.expect(Locator.text("Sample subject")).toBeAbsent();
      yield* play.click(toggle);
      yield* play.expect(toggle).toHaveAttribute("aria-expanded", "true");
      yield* play.expect(Locator.text("Sample subject")).toExist();
      yield* play.click(toggle);
      yield* play.expect(toggle).toHaveAttribute("aria-expanded", "false");
      assert.deepStrictEqual(
        server.feedback.answered.map(({ turnItemId, answer }) => [turnItemId, answer]),
        [["feedback-1", "send"]],
      );
    }).pipe(
      Effect.provide(
        appWith([
          Turns.item(4, {
            id: "feedback-1",
            type: "feedback_request",
            preview: {
              kind: "bug",
              subject: "Sample subject",
              expected: "",
              actual: "",
              workaround: "",
              trace: null,
            },
            feedbackStatus: "pending",
          }),
        ]),
      ),
    ),
);

const vault = SecretProviderId.make("work-vault");

it.effect("a secret request answers with a reference to the user's 1Password vault", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("combobox", { name: "OPENAI_API_KEY source" }));
    yield* play.click(HtmlLocator.role("option", { name: "Work vault" }));
    const reference = HtmlLocator.label("OPENAI_API_KEY");
    yield* play.type(reference, "not a reference");
    yield* play.click(button("Save securely"));
    yield* play
      .expect(
        Locator.text("Use a 1Password reference like op://vault/item/field.", { exact: false }),
      )
      .toExist();
    assert.deepStrictEqual(server.secrets.answered, []);

    yield* play.type(reference, "op://vault/item/field");
    yield* play.click(button("Save securely"));
    yield* play.expect(reference).toBeAbsent();
    assert.deepStrictEqual(
      server.secrets.answered.map(({ answer }) => answer),
      [{ type: "reference", reference: { provider: vault, reference: "op://vault/item/field" } }],
    );
  }).pipe(
    Effect.provide(
      appWith(
        [
          Turns.item(4, {
            id: "secret-key",
            type: "secret_request",
            label: "OPENAI_API_KEY",
            reason: "To call the API.",
            secretStatus: "pending",
          }),
        ],
        {
          serverConfig: {
            featureFlags: { secretProviders: true },
            secretRequestReferences: true,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              secretProviders: {
                [vault]: {
                  kind: SecretProviderKind.make("one_password"),
                  label: "Work vault",
                  config: { account: "my" },
                },
              },
            },
          },
        },
      ),
    ),
  ),
);

it.effect("a secret request in Hebrew reads right to left, its fields too (#64851)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play
      .expect(Locator.and(Locator.tag("p"), Locator.text("כניסה למאגר")))
      .toHaveAttribute("dir", "rtl");
    yield* play
      .expect(Locator.and(Locator.tag("p"), Locator.text("כדי למשוך את התמונה.")))
      .toHaveAttribute("dir", "rtl");
    yield* play
      .expect(Locator.and(Locator.tag("label"), Locator.text("סיסמה", { exact: false })))
      .toHaveAttribute("dir", "rtl");
  }).pipe(
    Effect.provide(
      appWith([
        Turns.item(4, {
          id: "secret-hebrew",
          type: "secret_request",
          label: "כניסה למאגר",
          reason: "כדי למשוך את התמונה.",
          fields: [
            { name: "user", label: "משתמש", secret: false },
            { name: "pass", label: "סיסמה", secret: true },
          ],
          secretStatus: "pending",
        }),
      ]),
    ),
  ),
);

it.effect(
  "a link request is reviewed in a dialog, whose code field names the Clients section, and links with it, as apps/web (#66493)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("Link https://build.example:3773 to this environment"))
        .toExist();
      yield* play.expect(Locator.text("To run the tests there")).toExist();
      yield* play.click(button("Review link…"));
      const dialog = HtmlLocator.role("dialog", { name: "Link https://build.example:3773" });
      yield* play
        .expect(
          Locator.inside(
            dialog,
            Locator.text(
              "Create a link on https://build.example:3773: Settings → Sharing & access → Clients → Create link, then paste its code here.",
            ),
          ),
        )
        .toExist();
      const link = Locator.inside(dialog, button("Link"));
      yield* play.expect(link).toBeDisabled();
      yield* play.type(HtmlLocator.label("Pairing code"), "pair-code-1234");
      yield* play.click(link);
      yield* play.expect(dialog).toBeAbsent();
      yield* play.expect(Locator.text("Linked build.example:3773 · Supervised")).toExist();
      assert.deepStrictEqual(
        server.feedback.linkAnswers.map(({ turnItemId, answer }) => ({ turnItemId, answer })),
        [
          {
            turnItemId: TurnItemId.make("link-1"),
            answer: {
              type: "link",
              urls: ["https://build.example:3773"],
              access: "approval-required",
              pairingCode: "pair-code-1234",
            },
          },
        ],
      );
    }).pipe(
      Effect.provide(
        appWith([
          Turns.item(4, {
            id: "link-1",
            type: "link_request",
            reason: "To run the tests there",
            url: "https://build.example:3773",
            linkStatus: "pending",
          }),
        ]),
      ),
    ),
);

it.effect(
  "a link request without a machine asks for one, then for its address, or is declined, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Link a machine to this environment")).toExist();
      yield* play.click(button("Choose machine…"));
      const dialog = HtmlLocator.role("dialog", { name: "Link a machine" });
      yield* play.click(HtmlLocator.role("radio", { name: "Another address…" }));
      yield* play.type(HtmlLocator.label("Address"), "https://gpu.example");
      yield* play.click(Locator.inside(dialog, button("Continue")));
      yield* play
        .expect(
          Locator.inside(
            dialog,
            Locator.text(
              "Create a link on a machine: Settings → Sharing & access → Clients → Create link, then paste its code here.",
            ),
          ),
        )
        .toExist();
      yield* play.click(Locator.inside(dialog, button("Back")));
      yield* play.expect(HtmlLocator.label("Address")).toHaveValue("https://gpu.example");
      yield* play.click(Locator.inside(dialog, button("Cancel")));
      yield* play.expect(dialog).toBeAbsent();
      yield* play.click(button("Decline"));
      yield* play.expect(Locator.text("Declined")).toExist();
      assert.deepStrictEqual(
        server.feedback.linkAnswers.map(({ answer }) => answer),
        [{ type: "decline" }],
      );
    }).pipe(
      Effect.provide(
        appWith([
          Turns.item(4, {
            id: "link-1",
            type: "link_request",
            reason: "",
            linkStatus: "pending",
          }),
        ]),
      ),
    ),
);

const BUILD_BOX = EnvironmentId.make("env-build-box");
const OLD_LAPTOP = EnvironmentId.make("env-old-laptop");
const pickMachineRequest = Turns.item(4, {
  id: "link-1",
  type: "link_request",
  reason: "",
  linkStatus: "pending",
});

it.effect(
  "a link request marks the machine this environment already links to, and reuses that link, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Choose machine…"));
      const dialog = HtmlLocator.role("dialog", { name: "Link a machine" });
      const buildBox = HtmlLocator.role("radio", { name: "Build box" });
      yield* play.expect(Locator.inside(dialog, Locator.text("Linked", { exact: true }))).toExist();
      yield* play.click(buildBox);
      yield* play
        .expect(
          Locator.inside(
            dialog,
            Locator.text("This environment is already linked to Build box.", { exact: false }),
          ),
        )
        .toExist();
      yield* play.click(Locator.inside(dialog, button("Use this link")));
      yield* play.expect(dialog).toBeAbsent();
      assert.deepStrictEqual(
        server.feedback.linkAnswers.map(({ answer }) => answer),
        [{ type: "use-existing", environmentId: BUILD_BOX }],
      );
    }).pipe(
      Effect.provide(
        appWith([pickMachineRequest], {
          saved: [{ environmentId: BUILD_BOX, label: "Build box" }],
          connections: { linkedTo: [{ environmentId: BUILD_BOX, label: "Build box" }] },
        }),
      ),
    ),
);

it.effect(
  "a link request to a saved machine that is offline waits for it with Reconnect, or takes a code, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Choose machine…"));
      const dialog = HtmlLocator.role("dialog", { name: "Link a machine" });
      // The list waits a moment for a machine's config, which an offline one never sends.
      yield* TestClock.adjust("1 second");
      yield* play.click(HtmlLocator.role("radio", { name: "Old laptop" }));
      yield* play.click(Locator.inside(dialog, button("Continue")));
      yield* play.expect(Locator.inside(dialog, button("Reconnect"))).toExist();
      yield* play.expect(HtmlLocator.label("Pairing code")).toHaveCount(0);
      yield* play.click(Locator.inside(dialog, button("Use a pairing code instead")));
      yield* play.expect(HtmlLocator.label("Pairing code")).toExist();
    }).pipe(
      Effect.provide(
        appWith([pickMachineRequest], {
          saved: [
            {
              environmentId: OLD_LAPTOP,
              label: "Old laptop",
              transport: (host) => host.setWebSocketTicketFault({ status: 503 }),
            },
          ],
        }),
      ),
    ),
);

it.effect(
  "a saved machine reconnected from the link dialog drops its Not connected mark without listing again, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Choose machine…"));
      const dialog = HtmlLocator.role("dialog", { name: "Link a machine" });
      // Old laptop is the only machine listed that this app is not on.
      const notConnected = Locator.inside(dialog, Locator.text("Not connected"));
      yield* TestClock.adjust("1 second");
      yield* play.expect(notConnected).toExist();
      yield* play.click(HtmlLocator.role("radio", { name: "Old laptop" }));
      yield* play.click(Locator.inside(dialog, button("Continue")));
      // The clock stays well inside the listing's 15 s stale time, so only the live connection
      // state can clear the mark.
      (yield* PlayServers).get(OLD_LAPTOP).host.setWebSocketTicketFault(null);
      yield* play.click(Locator.inside(dialog, button("Reconnect")));
      yield* play.expect(Locator.inside(dialog, button("Reconnect"))).toBeAbsent();
      yield* play.click(Locator.inside(dialog, button("Back")));
      yield* play.expect(HtmlLocator.role("radio", { name: "Old laptop" })).toExist();
      yield* play.expect(notConnected).toBeAbsent();
    }).pipe(
      Effect.provide(
        appWith([pickMachineRequest], {
          saved: [
            {
              environmentId: OLD_LAPTOP,
              label: "Old laptop",
              transport: (host) => host.setWebSocketTicketFault({ status: 503 }),
            },
          ],
        }),
      ),
    ),
);
