import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as AgentControl from "../agentControl/AgentControl.ts";
import type { Approval } from "../mcp/McpClientInput.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  authorizeChromeSite,
  chromeSiteVerdict,
  exactAllowedOrigins,
  siteMatches,
  siteOrigin,
} from "./ChromeSitePolicy.ts";

const GMAIL = "https://mail.google.com";

describe("site lists", () => {
  it("reads only http(s) pages as sites", () => {
    expect(siteOrigin("https://mail.google.com/mail/u/0/#inbox")).toBe(GMAIL);
    expect(siteOrigin("http://localhost:5173/x")).toBe("http://localhost:5173");
    expect(siteOrigin("chrome://settings")).toBeUndefined();
    expect(siteOrigin("about:blank")).toBeUndefined();
  });

  it("matches origins exactly, hosts on any scheme, and *. on every subdomain", () => {
    expect(siteMatches("https://mail.google.com", GMAIL)).toBe(true);
    expect(siteMatches("http://mail.google.com", GMAIL)).toBe(false);
    expect(siteMatches("mail.google.com", GMAIL)).toBe(true);
    expect(siteMatches("google.com", GMAIL)).toBe(false);
    expect(siteMatches("*.google.com", GMAIL)).toBe(true);
    expect(siteMatches("*.google.com", "https://google.com")).toBe(true);
    expect(siteMatches("*.google.com", "https://notgoogle.com")).toBe(false);
  });

  it("lets the block list win over the allow list", () => {
    const settings = { chromeAllowedSites: [GMAIL], chromeBlockedSites: ["*.google.com"] };
    expect(chromeSiteVerdict(GMAIL, settings)).toBe("denied");
    expect(chromeSiteVerdict("https://github.com", settings)).toBe("ask");
    expect(chromeSiteVerdict(GMAIL, { chromeAllowedSites: [GMAIL], chromeBlockedSites: [] })).toBe(
      "allowed",
    );
    expect(exactAllowedOrigins(settings)).toEqual([]);
    expect(
      exactAllowedOrigins({
        chromeAllowedSites: [`${GMAIL}/`, "github.com"],
        chromeBlockedSites: [],
      }),
    ).toEqual([GMAIL]);
  });
});

const setup = Effect.gen(function* () {
  const settings = yield* Ref.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  const asked = yield* Ref.make<ReadonlyArray<string>>([]);
  const settingsLayer = Layer.mock(ServerSettingsService)({
    getSettings: Ref.get(settings),
    updateSettings: (patch) =>
      Ref.updateAndGet(settings, (current) => ({ ...current, ...patch }) as ServerSettings),
  });
  const authorize = (
    answer: Approval,
    options: {
      readonly origin?: string;
      readonly session?: string;
      readonly shared?: boolean;
    } = {},
  ) =>
    authorizeChromeSite({
      operation: "snapshot",
      origin: options.origin ?? GMAIL,
      session: options.session ?? "thread-a",
      agent: "Claude",
      ...(options.shared === undefined ? {} : { shared: options.shared }),
      ask: ({ message }) => Ref.update(asked, (all) => [...all, message]).pipe(Effect.as(answer)),
    }).pipe(Effect.provide(settingsLayer));
  return { settings, asked, authorize };
});

describe("authorizeChromeSite", () => {
  it.effect("asks once per session and site, then lets the session through", () =>
    Effect.gen(function* () {
      const { authorize, asked } = yield* setup;
      expect(yield* authorize("accepted")).toBe("granted");
      expect(yield* authorize("declined")).toBe("granted");
      expect(yield* Ref.get(asked)).toEqual([
        "Allow Claude to use mail.google.com in your Chrome?",
      ]);
      // Another session, or another site, asks again.
      const other = yield* Effect.exit(authorize("declined", { session: "thread-b" }));
      expect(Exit.isFailure(other)).toBe(true);
      expect(yield* Ref.get(asked)).toHaveLength(2);
    }).pipe(Effect.provide(AgentControl.layer)),
  );

  it.effect("saves an always answer to the allow list", () =>
    Effect.gen(function* () {
      const { authorize, settings, asked } = yield* setup;
      expect(yield* authorize("acceptedAlways")).toBe("granted");
      expect((yield* Ref.get(settings)).chromeAllowedSites).toEqual([GMAIL]);
      expect(yield* authorize("declined", { session: "thread-b" })).toBe("granted");
      expect(yield* Ref.get(asked)).toHaveLength(1);
    }).pipe(Effect.provide(AgentControl.layer)),
  );

  it.effect("refuses a blocked site without asking, even one the user shared", () =>
    Effect.gen(function* () {
      const { authorize, settings, asked } = yield* setup;
      yield* Ref.update(settings, (current) => ({
        ...current,
        chromeBlockedSites: ["*.google.com"],
      }));
      const exit = yield* Effect.exit(authorize("accepted", { shared: true }));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("site_blocked");
      expect(yield* Ref.get(asked)).toEqual([]);
    }).pipe(Effect.provide(AgentControl.layer)),
  );

  it.effect("takes sharing a tab as allowing its site for the session", () =>
    Effect.gen(function* () {
      const { authorize, asked } = yield* setup;
      expect(yield* authorize("declined", { shared: true })).toBe("granted");
      expect(yield* authorize("declined")).toBe("granted");
      expect(yield* Ref.get(asked)).toEqual([]);
    }).pipe(Effect.provide(AgentControl.layer)),
  );

  it.effect("names each refusal", () =>
    Effect.gen(function* () {
      const { authorize } = yield* setup;
      const reason = (answer: Approval) =>
        authorize(answer, { origin: `https://${answer}.example` }).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      expect(yield* reason("declined")).toBe("site_declined");
      expect(yield* reason("unconfirmed")).toBe("approval_unconfirmed");
      expect(yield* reason("unavailable")).toBe("approval_unavailable");
      expect(yield* authorize("asked", { origin: "https://pending.example" })).toBe("asked");
    }).pipe(Effect.provide(AgentControl.layer)),
  );

  it.effect("forgets session approvals when the user stops agents", () =>
    Effect.gen(function* () {
      const { authorize, asked } = yield* setup;
      const agentControl = yield* AgentControl.AgentControl;
      expect(yield* authorize("accepted")).toBe("granted");
      yield* agentControl.stop;
      expect(yield* Effect.exit(authorize("declined"))).toSatisfy(Exit.isFailure);
      expect(yield* Ref.get(asked)).toHaveLength(2);
    }).pipe(Effect.provide(AgentControl.layer)),
  );
});
