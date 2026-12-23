import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as RpcTest from "effect/rpc/RpcTest";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";

import { PopupRpcs, PopupSnapshot } from "../shared/PopupRpc.ts";
import { Popup } from "./Popup.ts";
import { PopupClient } from "./PopupClient.ts";

const PAIRING_LINK = "http://127.0.0.1:3773/pair#token=pair-secret";

const decodeSnapshot = Schema.decodeSync(PopupSnapshot);
type Snapshot = PopupSnapshot;
type Environment = Snapshot["environments"][number];

const workLaptop = (overrides: Partial<(typeof PopupSnapshot.Encoded.environments)[number]> = {}) =>
  ({
    environmentId: "env-work",
    label: "Work laptop",
    enabled: true,
    localNetwork: true,
    allowedOrigins: [],
    connection: "connected",
    canHandOver: false,
    tabs: [],
    pendingApprovals: [],
    ...overrides,
  }) satisfies (typeof PopupSnapshot.Encoded.environments)[number];

/**
 * The service worker's side of `PopupRpcs`, holding the snapshot the popup renders and
 * recording each command the popup sends.
 */
const makeWorker = (
  initial: typeof PopupSnapshot.Encoded,
  onCommand: (
    command: { readonly _tag: string; readonly payload: unknown },
    snapshot: Snapshot,
  ) => Snapshot = (_, snapshot) => snapshot,
) =>
  Effect.gen(function* () {
    const snapshot = yield* SubscriptionRef.make(decodeSnapshot(initial));
    const commands: Array<{ readonly _tag: string; readonly payload: unknown }> = [];
    const command = (_tag: string) => (payload: unknown) =>
      Effect.gen(function* () {
        commands.push({ _tag, payload });
        yield* SubscriptionRef.update(snapshot, (current) => onCommand({ _tag, payload }, current));
      });
    const handlers = PopupRpcs.toLayer({
      Snapshot: () => SubscriptionRef.changes(snapshot),
      PairFromLink: command("PairFromLink"),
      PairFromActiveTab: command("PairFromActiveTab"),
      SetEnvironmentEnabled: command("SetEnvironmentEnabled"),
      SetLocalNetwork: command("SetLocalNetwork"),
      ForgetAllowedOrigin: command("ForgetAllowedOrigin"),
      RemoveEnvironment: command("RemoveEnvironment"),
      SetBrowserName: command("SetBrowserName"),
      AcceptPairingOffer: command("AcceptPairingOffer"),
      DismissPairingOffer: command("DismissPairingOffer"),
      DecideOrigin: command("DecideOrigin"),
      FocusAgentTab: command("FocusAgentTab"),
      CloseAgentTab: command("CloseAgentTab"),
      TakeBackAgentTab: command("TakeBackAgentTab"),
      HandOverActiveTab: command("HandOverActiveTab"),
    });
    // The host goes beneath the client so the worker's fibers settle with each Play step.
    const layer = Layer.effect(PopupClient, RpcTest.makeClient(PopupRpcs)).pipe(
      Layer.provide(handlers),
      Layer.provideMerge(TestHost.layer()),
    );
    return { commands, layer };
  });

const withEnvironment = (snapshot: Snapshot, update: (environment: Environment) => Environment) =>
  ({ ...snapshot, environments: snapshot.environments.map(update) }) satisfies Snapshot;

it.effect("pasting a pairing link pairs the environment and shows it connected", () =>
  Effect.gen(function* () {
    const worker = yield* makeWorker(
      { browserName: null, pairingOffers: [], environments: [] },
      (command, snapshot) =>
        command._tag === "PairFromLink"
          ? decodeSnapshot({ browserName: null, pairingOffers: [], environments: [workLaptop()] })
          : snapshot,
    );
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Popup, {});
      yield* play.type(HtmlLocator.role("textbox", { name: "Pairing link" }), PAIRING_LINK);
      yield* play.click(HtmlLocator.role("button", { name: "Pair" }));
      yield* play.expect(Locator.text("Work laptop")).toExist();
      yield* play.expect(Locator.text("Connected", { exact: true })).toExist();
    }).pipe(Effect.provide(worker.layer));
    assert.deepStrictEqual(worker.commands, [
      { _tag: "PairFromLink", payload: { link: PAIRING_LINK } },
    ]);
  }),
);

it.effect("lists the agent's tab and closes it through the service worker", () =>
  Effect.gen(function* () {
    const worker = yield* makeWorker(
      {
        browserName: null,
        pairingOffers: [],
        environments: [
          workLaptop({
            tabs: [
              {
                tabId: "ext:7",
                threadId: "thread-a",
                handedOver: false,
                url: "https://example.com/pricing",
                title: "Pricing",
                active: true,
                visible: true,
              },
            ],
          }),
        ],
      },
      (command, snapshot) =>
        command._tag === "CloseAgentTab"
          ? withEnvironment(snapshot, (environment) => ({ ...environment, tabs: [] }))
          : snapshot,
    );
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Popup, {});
      yield* play.expect(Locator.text("Pricing", { exact: true })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close Pricing" }));
      yield* play.expect(Locator.text("Pricing", { exact: true })).toBeAbsent();
    }).pipe(Effect.provide(worker.layer));
    assert.deepStrictEqual(worker.commands, [
      { _tag: "CloseAgentTab", payload: { tabId: "ext:7" } },
    ]);
  }),
);

it.effect("asks before the agent reaches a new site and sends the user's answer", () =>
  Effect.gen(function* () {
    const worker = yield* makeWorker(
      {
        browserName: null,
        pairingOffers: [],
        environments: [
          workLaptop({
            pendingApprovals: [
              {
                approvalId: "approval-1",
                threadId: "thread-a",
                tabId: "ext:7",
                origin: "https://shop.example",
                url: "https://shop.example/cart",
                requestedAt: "2026-12-11T12:00:00.000Z",
              },
            ],
          }),
        ],
      },
      (command, snapshot) =>
        command._tag === "DecideOrigin"
          ? withEnvironment(snapshot, (environment) => ({ ...environment, pendingApprovals: [] }))
          : snapshot,
    );
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Popup, {});
      yield* play.expect(Locator.text("https://shop.example")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^Allow$/ }));
      yield* play.expect(Locator.text("https://shop.example")).toBeAbsent();
    }).pipe(Effect.provide(worker.layer));
    assert.deepStrictEqual(worker.commands, [
      {
        _tag: "DecideOrigin",
        payload: { approvalId: "approval-1", decision: "allow-thread" },
      },
    ]);
  }),
);
