import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PRESENCE_EXPIRED, PRESENCE_UNLINKED } from "../src/activity/accountPresence.ts";
import type { FakePresenceSocket } from "../testkit/story/ActivityWorker.ts";
import * as Story from "../testkit/story/Story.ts";

describe("Spec: Presence", () => {
  const story = Story.make({ name: "presence", config: { presenceEnabled: true } });
  const sockets = new Map<string, FakePresenceSocket>();
  const socket = (name: string) => sockets.get(name)!;

  const connect = (name: string, headers: (state: Story.StoryState) => Record<string, string>) =>
    Story.do(`${name} connects`, (state) =>
      state.ctx.connectPresence({ upgrade: "websocket", ...headers(state) }).pipe(
        Effect.map((answer) => {
          expect(answer.status).toBe(200);
          sockets.set(name, answer.socket!);
        }),
      ),
    );
  const connectHost = (name: string, host: Story.HostRef) =>
    connect(name, (state) => ({
      authorization: `Bearer ${state.getLinkedHost(host).environmentCredential}`,
    }));
  const connectClient = (name: string, user: Story.UserRef) =>
    connect(name, (state) => ({
      "sec-websocket-protocol": `t3-presence, ${state.ensureUser(user).sessionToken}`,
    }));
  const disconnect = (name: string) =>
    Story.do(`${name} drops`, ({ ctx }) => ctx.activity.disconnect(socket(name)));
  const expectState = (label: string, name: string, expected: Record<string, unknown>) =>
    Story.expect(label, () => {
      expect(socket(name).received.at(-1)).toMatchObject(expected);
    });

  const alice = Story.User.ref("user_presence", { email: "alice@example.test" });
  const bob = Story.User.ref("user_presence_b");
  const laptop = Story.Host.ref("env-laptop");
  const server = Story.Host.ref("env-server");
  const manual = { managedTunnelsEnabled: false } as const;

  it.effect("tells an account's clients which hosts are connected and when its lists change", () =>
    story(
      Story.User.link(alice, laptop, manual),
      connectHost("laptop", laptop),
      connectClient("phone", alice),
      expectState("a new client hears the current state", "phone", {
        online: ["env-laptop"],
        offline: [],
      }),
      disconnect("laptop"),
      expectState("a host seen leaving is offline", "phone", {
        online: [],
        offline: ["env-laptop"],
      }),
      connectHost("laptop", laptop),
      expectState("and online again", "phone", { online: ["env-laptop"], offline: [] }),

      Story.User.link(alice, server, manual),
      Story.expect("a new machine changes the list, and is neither online nor offline", () => {
        const [before, after] = socket("phone").received.slice(-2);
        expect(after!.environments).toBeGreaterThan(before!.environments);
        expect(after).toMatchObject({ online: ["env-laptop"], offline: [] });
      }),
      Story.Host.requestEnrollment(Story.Host.ref("env-joining"), {
        address: "alice@example.test",
      }),
      Story.expect("a join request reaches the account it names", () => {
        const [before, after] = socket("phone").received.slice(-2);
        expect(after!.hostRequests).toBe(before!.hostRequests + 1);
      }),

      // Unlinking ends the host's socket, and other accounts hear nothing of any of this.
      connectClient("other phone", bob),
      Story.User.unlink(alice, laptop),
      Story.expect("the unlinked host is cut off", () => {
        expect(socket("laptop").closedWith).toBe(PRESENCE_UNLINKED);
        expect(socket("phone").received.at(-1)).toMatchObject({ online: [], offline: [] });
        expect(socket("other phone").received).toEqual([]);
      }),

      Story.advance("13 hours"),
      connectHost("server", server),
      Story.expect("a client has to sign in again after half a day", () => {
        expect(socket("phone").closedWith).toBe(PRESENCE_EXPIRED);
      }),
    ),
  );

  it.effect("lets in only an account's own hosts and clients", () =>
    story(
      Story.User.link(alice, laptop, manual),
      Story.expect("strangers are refused", ({ ctx }) =>
        Effect.gen(function* () {
          const upgrade = { upgrade: "websocket" };
          const attempts = [
            upgrade,
            { ...upgrade, authorization: "Bearer t3env_unknown" },
            { ...upgrade, authorization: "Bearer not-a-token" },
            { ...upgrade, "sec-websocket-protocol": "t3-presence, not-a-token" },
          ];
          for (const headers of attempts) {
            expect((yield* ctx.connectPresence(headers)).status).toBe(401);
          }
          expect(ctx.activity.sockets).toEqual([]);
        }),
      ),
      // Some native clients can set headers, but no subprotocols.
      connect("native app", (state) => ({
        authorization: `Bearer ${state.ensureUser(alice).sessionToken}`,
      })),
      expectState("a native client is a client", "native app", { online: [], offline: [] }),
    ),
  );

  it.effect("says nothing about an account whose changes it doesn't hear", () =>
    story(
      connectClient("early phone", alice),
      Story.Host.requestEnrollment(Story.Host.ref("env-first"), { address: "alice@example.test" }),
      Story.expect("so the app keeps asking", () => {
        expect(socket("early phone").received).toEqual([]);
      }),
      Story.User.link(alice, laptop, manual),
      expectState("until the account is copied", "early phone", { offline: [], online: [] }),
      Story.User.unlink(alice, laptop),
      Story.do("a host that was just unlinked", (state) =>
        state.ctx
          .connectPresence({
            upgrade: "websocket",
            authorization: `Bearer ${state.getLinkedHost(laptop).environmentCredential}`,
          })
          .pipe(Effect.map(({ status }) => expect(status, "gets no socket").toBe(401))),
      ),
    ),
  );

  it.effect("lets in nobody unless it is turned on", () =>
    Story.make({ name: "presence-off" })(
      Story.expect("the path does not exist", ({ ctx }) =>
        ctx
          .connectPresence({ upgrade: "websocket" })
          .pipe(Effect.map(({ status }) => expect(status).toBe(404))),
      ),
    ),
  );

  describe("Spec: Publishing over Presence", () => {
    const publishing = Story.make({
      name: "presence-publishing",
      config: { presenceEnabled: true },
      takesSocketPublishes: true,
    });
    const phone = Story.Device.ios("ios-socket", { label: "Phone", pushToken: "push-socket" });
    const publish = (
      threadId: string,
      options: Parameters<typeof Story.Host.publishActivity>[2] = {},
      id = threadId,
    ) =>
      Story.Host.publishActivity(laptop, threadId, {
        ...options,
        sendWith: (update, { ctx }) =>
          ctx.activity.receive(
            socket("laptop"),
            JSON.stringify({ type: "publish", id, ...update }),
          ),
      });
    const expectTold = (label: string, expected: Record<string, unknown>) =>
      Story.expect(label, () => {
        expect(socket("laptop").answers.at(-1)).toEqual(expected);
      });
    const goesTo = (where: string) => ({ type: "host", publish: where });
    const updatedAt = "2026-07-01T12:00:00.000Z";
    const alertCount = ({ ctx }: Story.StoryState) =>
      ctx.http.apnsRequests.filter(({ bodyText }) => bodyText.includes('"alert"')).length;

    it.effect("tells hosts where to publish, and takes their updates like the relay does", () =>
      publishing(
        Story.User.link(alice, laptop, manual),
        connectHost("laptop", laptop),
        expectTold("Postgres still sends", goesTo("http")),
        publish("early", {}, "early"),
        expectTold("so an update over the socket has to wait", {
          type: "published",
          id: "early",
          answer: "retry",
          retryAfterSeconds: 10,
        }),
        Story.Activity.moveAccountsTo("objects"),
        expectTold("nobody would see it", goesTo("paused")),
        Story.User.registerDevice(alice, phone),
        Story.ok(),
        expectTold("a phone is there to show it on", goesTo("socket")),

        publish("one", { phase: "waiting_for_approval", updatedAt, jti: "used" }),
        expectTold("saved", { type: "published", id: "one", answer: "accepted" }),
        Story.Activity.sendDue(),
        // The host sends it again when the answer got lost with the socket.
        publish("one", { phase: "waiting_for_approval", updatedAt }),
        expectTold("saved again", { type: "published", id: "one", answer: "accepted" }),
        Story.Activity.sendDue(),
        Story.expect("the phone rings once", (state) => expect(alertCount(state)).toBe(1)),
        publish("one", { jti: "used" }),
        expectTold("a used proof is refused", {
          type: "published",
          id: "one",
          answer: "invalid",
        }),
        publish("one", { clockOffsetSeconds: -10 * 60 }),
        expectTold("so is an expired one", { type: "published", id: "one", answer: "invalid" }),
        Story.Host.publishActivity(server, "one", {
          sendWith: (update, { ctx }) =>
            ctx.activity.receive(
              socket("laptop"),
              JSON.stringify({ type: "publish", id: "forged", ...update }),
            ),
        }),
        expectTold("and one that another machine signed", {
          type: "published",
          id: "forged",
          answer: "invalid",
        }),

        Story.User.unregisterDevice(alice, phone),
        Story.ok(),
        expectTold("the last phone is gone", goesTo("paused")),
        // A new link replaces the credential that this socket was opened with.
        Story.User.link(alice, laptop, manual),
        Story.expect("the old credential's socket is closed", () => {
          expect(socket("laptop").closedWith).toBe(PRESENCE_UNLINKED);
        }),
      ),
    );

    it.effect("keeps a busy host from holding up its account", () =>
      publishing(
        Story.User.link(alice, laptop, manual),
        Story.User.registerDevice(alice, phone),
        connectHost("laptop", laptop),
        connectClient("phone", alice),
        Story.Activity.moveAccountsTo("objects"),
        ...Array.from({ length: 120 }, () => publish("busy")),
        expectTold("120 a minute are fine", { type: "published", id: "busy", answer: "accepted" }),
        publish("busy"),
        expectTold("more have to wait", {
          type: "published",
          id: "busy",
          answer: "retry",
          retryAfterSeconds: 60,
        }),
        Story.User.unlink(alice, laptop),
        Story.expect("unlinking still works at once", () => {
          expect(socket("laptop").closedWith).toBe(PRESENCE_UNLINKED);
          expect(socket("phone").received.at(-1)).toMatchObject({ online: [], offline: [] });
        }),
      ),
    );
  });
});
