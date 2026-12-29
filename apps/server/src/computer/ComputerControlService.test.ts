import { describe, expect, it } from "@effect/vitest";
import * as NodeZlib from "node:zlib";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpClientInput from "../mcp/McpClientInput.ts";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ComputerWindow } from "@t3tools/contracts/computer";
import type { CuaApplication } from "@t3tools/contracts/cua";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import * as ServerConfig from "../config.ts";
import * as CuaDriver from "../cua/CuaDriver.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  evaluateSurfacePolicy,
  checkHardDeny,
  layer as SurfacePolicyLayer,
  SurfacePolicyService,
} from "../surface/SurfacePolicy.ts";
import { systemSettingsDenyReason } from "./SystemSettingsPane.ts";
import {
  encodeSurfaceMediaRecord,
  layer as SurfaceMediaHubLayer,
  SurfaceMediaHub,
  make as makeSurfaceMediaHub,
} from "../surface/SurfaceMediaHub.ts";
import {
  checkDesktopTargetSafe,
  dropPointBlockedReason,
  detectSolidBlackPng,
  filterUserFacingApps,
  isFullAccessKey,
  isLikelyBrowserAppName,
  parseKeyPress,
  type ComputerCallerContext,
  type ComputerDriverClient,
  make,
  makeClientApprovals,
  parsePngDimensions,
  setWindowStackMeta,
} from "./ComputerControlService.ts";
import {
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_ENVELOPE_META_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
} from "@t3tools/contracts/surface";

function makeFilteredRgbPng(
  width: number,
  height: number,
  filter: 0 | 1 | 2 | 3 | 4,
  pixels: (x: number, y: number) => readonly [number, number, number],
): Uint8Array {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  const recon = Buffer.alloc(width * height * 3);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    raw[y * stride] = filter;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixels(x, y);
      const base = (y * width + x) * 3;
      recon[base] = r;
      recon[base + 1] = g;
      recon[base + 2] = b;
      const vals = [r, g, b] as const;
      for (let c = 0; c < 3; c++) {
        const left = x > 0 ? recon[(y * width + (x - 1)) * 3 + c]! : 0;
        const up = y > 0 ? recon[((y - 1) * width + x) * 3 + c]! : 0;
        const upLeft = x > 0 && y > 0 ? recon[((y - 1) * width + (x - 1)) * 3 + c]! : 0;
        let pred = 0;
        if (filter === 1) pred = left;
        else if (filter === 2) pred = up;
        else if (filter === 3) pred = (left + up) >> 1;
        else if (filter === 4) pred = paeth(left, up, upLeft);
        raw[y * stride + 1 + x * 3 + c] = (vals[c]! - pred) & 0xff;
      }
    }
  }
  const idat = NodeZlib.deflateSync(raw);

  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(0, 8 + data.length);
    return out;
  };

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("SurfacePolicy", () => {
  it("allows only everyday System Settings panes, read from the selected sidebar row", () => {
    const rows = [
      ["Accessibility", "com.apple.Accessibility-Settings.extension"],
      ["Privacy & Security", "com.apple.settings.PrivacySecurity.extension"],
      ["General", "com.apple.systempreferences.GeneralSettings"],
    ];
    const state = (selected: string, windowTitle: string) =>
      JSON.stringify({
        window_title: windowTitle,
        elements: [
          { element_index: 0, role: "AXWindow" },
          { element_index: 1, parent_index: 0, role: "AXOutline" },
          ...rows.flatMap(([label], i) => [
            {
              element_index: 2 + i * 2,
              parent_index: 1,
              role: "AXRow",
              selected: label === selected,
            },
            { element_index: 3 + i * 2, parent_index: 2 + i * 2, role: "AXStaticText", label },
          ]),
          // A selected checkbox row in the pane's content is not the sidebar.
          { element_index: 9, parent_index: 0, role: "AXRow", selected: true },
        ],
        tree_markdown: [
          "- [0] AXWindow [id=main]",
          "  - [1] AXOutline (Sidebar)",
          ...rows.flatMap(([label, id], i) => [
            `    - [${2 + i * 2}] AXRow`,
            `        - [${3 + i * 2}] AXStaticText = "${label}" [id=${id}]`,
          ]),
        ].join("\n"),
      });
    expect(systemSettingsDenyReason(state("Accessibility", "Hover Text"))).toBeNull();
    // Privacy & Security › Accessibility is also titled "Accessibility".
    expect(systemSettingsDenyReason(state("Privacy & Security", "Accessibility"))).not.toBeNull();
    expect(systemSettingsDenyReason(state("General", ""))).toBeNull();
    expect(systemSettingsDenyReason(state("General", "Sharing"))).not.toBeNull();
    expect(systemSettingsDenyReason(state("", "Appearance"))).not.toBeNull();
    expect(systemSettingsDenyReason("not json")).not.toBeNull();
  });

  it("hard-denies all shipped T3 Code variants, browser windows showing T3 Code, password managers, and internal origins", () => {
    expect(checkHardDeny({ surface: "computer", target: "com.t3tools.t3code" })).not.toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "T3 Code" })).not.toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "T3 Code (Beta)" })).not.toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "T3 Code (Nightly)" })).not.toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "T3 Code (Alpha)" })).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "computer",
        target: "com.google.chrome",
        targetLabel: "Google Chrome",
        windowTitle: "Thread — T3 Code",
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "computer",
        target: "firefox",
        windowTitle: "t3code / Fix login - T3 Code (Nightly) — Mozilla Firefox",
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "computer",
        target: "com.google.Chrome",
        windowTitle: "t3code / Fix login - T3 Code - Google Chrome - Work",
      }),
    ).not.toBeNull();
    // A browser tab about the repo, and other apps whose content mentions T3 Code, stay drivable.
    expect(
      checkHardDeny({
        surface: "computer",
        target: "com.apple.Safari",
        windowTitle: "pingdotgg/t3code: Pull requests",
      }),
    ).toBeNull();
    expect(
      checkHardDeny({
        surface: "computer",
        target: "com.hnc.Discord",
        targetLabel: "Discord",
        windowTitle: "#prs | T3Code (dev) - Discord",
      }),
    ).toBeNull();
    expect(
      checkHardDeny({
        surface: "computer",
        target: "com.hnc.Discord",
        targetLabel: "Discord",
        windowTitle: "#general | T3 Code - Discord",
      }),
    ).toBeNull();
    expect(
      checkHardDeny({
        surface: "computer",
        target: "com.microsoft.VSCode",
        targetLabel: "Code",
        windowTitle: "SurfacePolicy.ts — t3code",
      }),
    ).toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "1Password" })).not.toBeNull();
    for (const target of [
      "com.apple.Passwords",
      "com.apple.LocalAuthentication.UIAgent",
      "com.apple.ScreenSaver.Engine",
      "me.proton.pass.electron",
      "in.sinew.Enpass-Desktop",
      "com.nordsec.nordpass",
      "com.keepersecurity.passwordmanager",
    ]) {
      expect(checkHardDeny({ surface: "computer", target }), target).not.toBeNull();
    }
    const deniedTitle = (target: string, windowTitle: string) =>
      checkHardDeny({ surface: "computer", target, windowTitle }) !== null;
    expect(deniedTitle("com.apple.Safari", "Vaults | Bitwarden Web vault")).toBe(true);
    expect(deniedTitle("ApplicationFrameHost", "Windows Security")).toBe(true);
    expect(deniedTitle("com.hnc.Discord", "#1password | Work - Discord")).toBe(false);
    expect(deniedTitle("com.apple.Notes", "Windows Security checklist")).toBe(false);
    expect(checkHardDeny({ surface: "computer", target: "LogonUI.exe" })).not.toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "org.kde.systemsettings" })).toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "onepassword" })).not.toBeNull();
    expect(checkHardDeny({ surface: "computer", target: "SecurityAgent" })).not.toBeNull();
    expect(
      checkHardDeny({ surface: "computer", target: "com.apple.keychainaccess" }),
    ).not.toBeNull();
    expect(
      checkHardDeny({ surface: "browser", target: "https://app.t3.codes/settings" }),
    ).not.toBeNull();
    expect(
      checkHardDeny({ surface: "browser", target: "https://app.t3.codes./settings" }),
    ).not.toBeNull();
    expect(checkHardDeny({ surface: "browser", target: "app.t3.codes/settings" })).not.toBeNull();
    expect(
      checkHardDeny({ surface: "browser", target: "https://beta.app.t3.codes/chat" }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "computer",
        target: "com.google.chrome",
        windowTitle: "app.t3.codes",
      }),
    ).not.toBeNull();
    expect(checkHardDeny({ surface: "browser", target: "chrome://settings" })).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "http://localhost:3773/chat",
        ownOrigins: new Set(["http://localhost:3773"]),
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "http://[::1]:3773/chat",
        ownOrigins: new Set(["http://localhost:3773"]),
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "http://127.0.0.2:3773/chat",
        ownOrigins: new Set(["http://localhost:3773"]),
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "http://[::]:3773/chat",
        ownOrigins: new Set(["http://localhost:3773"]),
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "localhost:3773/chat",
        ownOrigins: new Set(["http://localhost:3773"]),
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "app.t3.codes:443/settings",
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "http://myhost.ts.net.:3773/chat",
        ownOrigins: new Set(["http://myhost.ts.net:3773"]),
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "view-source:https://app.t3.codes/",
      }),
    ).not.toBeNull();
    expect(
      checkHardDeny({
        surface: "browser",
        target: "devtools://devtools/bundled/inspector.html",
      }),
    ).not.toBeNull();

    const decision = evaluateSurfacePolicy({
      provenance: { kind: "local-person" },
      runtimeMode: "full-access",
      surface: "computer",
      target: "T3 Code (Beta)",
      tier: "act",
      grants: [],
    });
    expect(decision.decision).toBe("deny");
    expect(decision.hardDeny).toBe(true);
  });

  it("denies act/full in plan interactionMode and never auto-allows desktop target", () => {
    const planDenied = evaluateSurfacePolicy({
      provenance: { kind: "local-person" },
      runtimeMode: "full-access",
      interactionMode: "plan",
      surface: "computer",
      target: "Calculator",
      tier: "act",
      grants: [],
    });
    expect(planDenied.decision).toBe("deny");

    const desktopAsk = evaluateSurfacePolicy({
      provenance: { kind: "local-person" },
      runtimeMode: "full-access",
      surface: "computer",
      target: "desktop",
      tier: "full",
      grants: [],
    });
    expect(desktopAsk.decision).toBe("ask");
  });

  it("fails closed for unattended runs unless an explicit always grant covers the target and tier", () => {
    const denied = evaluateSurfacePolicy({
      provenance: { kind: "unattended" },
      runtimeMode: "full-access",
      surface: "computer",
      target: "Calculator",
      tier: "act",
      grants: [],
    });
    expect(denied.decision).toBe("deny");
    // What the user allowed in the thread was for their own turns there.
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "unattended" },
        runtimeMode: "full-access",
        surface: "computer",
        target: "Calculator",
        tier: "act",
        threadId: ThreadId.make("thread"),
        grants: [
          {
            id: "g-thread",
            surface: "computer",
            target: "calculator",
            tier: "full",
            scope: "thread",
            threadId: ThreadId.make("thread"),
            createdAt: "2026-12-09T00:00:00.000Z",
          },
        ],
      }).decision,
    ).toBe("deny");

    const allowed = evaluateSurfacePolicy({
      provenance: { kind: "unattended" },
      runtimeMode: "approval-required",
      surface: "computer",
      target: "Calculator",
      tier: "act",
      grants: [
        {
          id: "g1",
          surface: "computer",
          target: "calculator",
          tier: "full",
          scope: "always",
          createdAt: "2026-12-09T00:00:00.000Z",
        },
      ],
    });
    expect(allowed.decision).toBe("allow");
    expect(allowed.grantId).toBe("g1");
  });

  it("enforces destination allowRemoteComputerControl even when a local always grant exists", () => {
    const alwaysGrant = [
      {
        id: "g-figma",
        surface: "computer" as const,
        target: "figma",
        tier: "full" as const,
        scope: "always" as const,
        createdAt: "2026-12-09T00:00:00.000Z",
      },
    ];
    const blocked = evaluateSurfacePolicy({
      provenance: { kind: "peer", linkOrigin: "peer-1", remoteAllowed: false },
      runtimeMode: "full-access",
      surface: "computer",
      target: "Figma",
      tier: "act",
      grants: alwaysGrant,
    });
    expect(blocked.decision).toBe("deny");

    const ask = evaluateSurfacePolicy({
      provenance: { kind: "peer", linkOrigin: "peer-1", remoteAllowed: true },
      runtimeMode: "full-access",
      surface: "computer",
      target: "Figma",
      tier: "act",
      grants: [],
    });
    expect(ask.decision).toBe("ask");
  });

  it("applies system-wide defaultTier profiles while preserving hard-denies, plan mode, remote kill switch, and unattended checks", () => {
    // Start & watch only (`view`) auto-allows view/launch, still asks for act.
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "local-person" },
        runtimeMode: "approval-required",
        surface: "computer",
        target: "Obsidian",
        tier: "view",
        defaultTier: "view",
        grants: [],
      }).decision,
    ).toBe("allow");
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "local-person" },
        runtimeMode: "approval-required",
        surface: "computer",
        target: "Obsidian",
        tier: "act",
        defaultTier: "view",
        grants: [],
      }).decision,
    ).toBe("ask");

    // Full control (`full`) auto-allows act & full on normal apps...
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "local-person" },
        runtimeMode: "approval-required",
        surface: "computer",
        target: "Obsidian",
        tier: "full",
        defaultTier: "full",
        grants: [],
      }).decision,
    ).toBe("allow");

    // ...but NEVER overrides hard-deny, plan mode, remote kill switch, or unattended runs.
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "local-person" },
        runtimeMode: "full-access",
        surface: "computer",
        target: "1Password",
        tier: "view",
        defaultTier: "full",
        grants: [],
      }).decision,
    ).toBe("deny");
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "local-person" },
        runtimeMode: "full-access",
        interactionMode: "plan",
        surface: "computer",
        target: "Obsidian",
        tier: "act",
        defaultTier: "full",
        grants: [],
      }).decision,
    ).toBe("deny");
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "peer", linkOrigin: "peer-1", remoteAllowed: false },
        runtimeMode: "full-access",
        surface: "computer",
        target: "Obsidian",
        tier: "act",
        defaultTier: "full",
        grants: [],
      }).decision,
    ).toBe("deny");
    expect(
      evaluateSurfacePolicy({
        provenance: { kind: "unattended" },
        runtimeMode: "full-access",
        surface: "computer",
        target: "Obsidian",
        tier: "act",
        defaultTier: "full",
        grants: [],
      }).decision,
    ).toBe("deny");
  });
});

/** A sessionless client: asked by the call's answer, it calls again with the reply. */
const asClient = (options: {
  readonly elicitation: boolean;
  readonly reply?: { readonly action: "accept" | "decline" | "cancel"; readonly state: string };
}) => {
  const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(McpClientInput.McpClientInput, { request }),
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2026-07-28",
          clientCapabilities: new McpSchema.ClientCapabilities(
            options.elicitation ? { elicitation: {} } : {},
          ),
          ...(options.reply === undefined
            ? {}
            : {
                inputResponses: { "computer-approval": { action: options.reply.action } },
                requestState: options.reply.state,
              }),
        }),
      ),
    );
  return { request, provide };
};

describe("outside MCP client approvals", () => {
  const external = { kind: "external-client", clientSessionId: "s1" } as const;

  it("follows the default profile, then asks instead of denying", () => {
    const base = {
      provenance: external,
      runtimeMode: "full-access",
      surface: "computer",
      target: "Notes",
      grants: [],
    } as const;
    expect(evaluateSurfacePolicy({ ...base, tier: "view", defaultTier: "view" }).decision).toBe(
      "allow",
    );
    expect(evaluateSurfacePolicy({ ...base, tier: "act", defaultTier: "view" }).decision).toBe(
      "ask",
    );
    expect(
      evaluateSurfacePolicy({ ...base, provenance: { kind: "workflow" }, tier: "view" }),
    ).toMatchObject({ decision: "deny" });
  });

  const notes = {
    clientSessionId: "s1",
    clientLabel: "Claude Desktop",
    target: "com.apple.Notes",
    targetLabel: "Notes",
    actionSummary: "click in Notes",
  };
  const decide = (tier: "view" | "act" | "full", target = notes.target) =>
    evaluateSurfacePolicy({
      provenance: external,
      runtimeMode: "approval-required",
      surface: "computer",
      target,
      tier,
      grants: [],
    });

  it.effect("asks the person at the client and remembers an approval for its session", () =>
    Effect.gen(function* () {
      const settle = makeClientApprovals();
      const first = asClient({ elicitation: true });
      yield* settle(decide("act"), { ...notes, tier: "act" }).pipe(first.provide, Effect.flip);
      const asked = Ref.getUnsafe(first.request);
      expect(asked?.requestState).toBe("act com.apple.notes");
      expect(JSON.stringify(asked?.inputRequests)).toContain(
        "Allow Claude Desktop to use Notes? (click in Notes)",
      );

      const retry = asClient({
        elicitation: true,
        reply: { action: "accept", state: "act com.apple.notes" },
      });
      yield* settle(decide("act"), { ...notes, tier: "act" }).pipe(retry.provide);

      // The same session's later calls at that tier or below are not asked again.
      const later = asClient({ elicitation: true });
      yield* settle(decide("view"), { ...notes, tier: "view" }).pipe(later.provide);
      expect(Ref.getUnsafe(later.request)).toBeUndefined();
      // Another session, or a higher tier, is.
      yield* settle(decide("act"), { ...notes, clientSessionId: "s2", tier: "act" }).pipe(
        later.provide,
        Effect.flip,
      );
      expect(Ref.getUnsafe(later.request)?.requestState).toBe("act com.apple.notes");
    }),
  );

  it.effect("a declined, cancelled or unanswered request denies, and is asked again", () =>
    Effect.gen(function* () {
      const settle = makeClientApprovals();
      for (const action of ["decline", "cancel"] as const) {
        const client = asClient({
          elicitation: true,
          reply: { action, state: "full com.apple.notes" },
        });
        const error = yield* settle(decide("full"), { ...notes, tier: "full" }).pipe(
          client.provide,
          Effect.flip,
        );
        expect(error.detail).toContain("was not approved");
      }
      // A client with a session is asked over it; this one never answers.
      const session = asClient({ elicitation: true });
      const waiting = yield* settle(decide("full"), { ...notes, tier: "full" }).pipe(
        session.provide,
        Effect.provideService(McpSchema.McpServerClient, {
          getClient: Effect.succeed({ elicit: () => Effect.never }),
        } as never),
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 minutes");
      expect((yield* Fiber.join(waiting)).detail).toContain("was not approved");
      const later = asClient({ elicitation: true });
      yield* settle(decide("full"), { ...notes, tier: "full" }).pipe(later.provide, Effect.flip);
      expect(Ref.getUnsafe(later.request)?.requestState).toBe("full com.apple.notes");
    }),
  );

  it.effect("points a client that cannot ask to Settings", () =>
    Effect.gen(function* () {
      const client = asClient({ elicitation: false });
      const error = yield* makeClientApprovals()(decide("act"), { ...notes, tier: "act" }).pipe(
        client.provide,
        Effect.flip,
      );
      expect(error.detail).toContain("Settings → Control");
    }),
  );

  it.effect("never asks about a hard-denied app", () =>
    Effect.gen(function* () {
      const client = asClient({ elicitation: true });
      const error = yield* makeClientApprovals()(
        evaluateSurfacePolicy({
          provenance: external,
          runtimeMode: "full-access",
          surface: "computer",
          target: "1Password",
          tier: "view",
          defaultTier: "full",
          grants: [],
        }),
        { ...notes, target: "1Password", targetLabel: "1Password", tier: "view" },
      ).pipe(client.provide, Effect.flip);
      expect(error.code).toBe("policy-denied");
      expect(Ref.getUnsafe(client.request)).toBeUndefined();
    }),
  );
});

describe("SurfaceMediaHub framing & config transitions", () => {
  it("encodes versioned length-delimited binary headers accurately", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const encoded = encodeSurfaceMediaRecord(SURFACE_MEDIA_RECORD_TYPE.image, 7, 234567n, payload);
    expect(encoded.byteLength).toBe(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES + payload.byteLength);
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getUint32(0, false)).toBe(SURFACE_MEDIA_ENVELOPE_META_BYTES + payload.byteLength);
    expect(view.getUint8(4)).toBe(SURFACE_MEDIA_RECORD_TYPE.image);
    expect(view.getUint32(5, false)).toBe(7);
    expect(view.getBigUint64(9, false)).toBe(234567n);
    expect(Array.from(encoded.subarray(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES))).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });

  it.effect(
    "re-emits config and increments generation on equal-length dimension changes (1280x720 -> 1366x768)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* makeSurfaceMediaHub();
          yield* hub.publishImageFrame(
            "computer:local",
            {
              version: 1,
              surface: "computer",
              streamId: "computer:local",
              codec: "png",
              width: 1280,
              height: 720,
              mimeType: "image/png",
            },
            new Uint8Array([1, 2, 3]),
          );
          yield* hub.publishImageFrame(
            "computer:local",
            {
              version: 1,
              surface: "computer",
              streamId: "computer:local",
              codec: "png",
              width: 1366,
              height: 768,
              mimeType: "image/png",
            },
            new Uint8Array([4, 5, 6]),
          );
          const records = yield* hub
            .subscribe("computer:local")
            .pipe(Stream.take(2), Stream.runCollect);
          const first = records[0]!;
          const configJson = new TextDecoder().decode(
            first.subarray(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES),
          );
          const parsed = JSON.parse(configJson) as { width: number; height: number };
          expect(parsed.width).toBe(1366);
          expect(parsed.height).toBe(768);
        }),
      ),
  );

  it.effect(
    "keeps image backpressure at 1 latest frame without dropping status or end records",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* makeSurfaceMediaHub();
          const cfg = {
            version: 1 as const,
            surface: "computer" as const,
            streamId: "computer:local",
            codec: "jpeg" as const,
            width: 640,
            height: 360,
            mimeType: "image/jpeg",
          };
          const fiber = yield* hub
            .subscribe("computer:local")
            .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          yield* hub.publishImageFrame("computer:local", cfg, new Uint8Array([1]));
          yield* hub.publishImageFrame("computer:local", cfg, new Uint8Array([2]));
          yield* hub.publishImageFrame("computer:local", cfg, new Uint8Array([3]));
          yield* hub.publishStatus("computer:local", { state: "live" });
          yield* hub.endStream("computer:local", "done");
          const packets = yield* Fiber.join(fiber);
          const types = packets.map((packet) => packet[4]);
          expect(types).toContain(SURFACE_MEDIA_RECORD_TYPE.config);
          expect(types).toContain(SURFACE_MEDIA_RECORD_TYPE.status);
          expect(types).toContain(SURFACE_MEDIA_RECORD_TYPE.end);
        }),
      ),
  );
});

describe("dropPointBlockedReason", () => {
  it("refuses a drop where the raised source or another window covers the target", () => {
    const at = (windowId: string, x: number, width: number, zIndex: bigint) =>
      setWindowStackMeta(
        {
          windowId,
          appName: `App ${windowId}`,
          title: "",
          bounds: { x, y: 0, width, height: 600 },
        },
        { zIndex, isOnScreen: true, layer: 0 },
      );
    const drop = at("drop", 0, 1000, 30n);
    const windows = [
      drop,
      at("source", 0, 300, 10n),
      at("above", 800, 200, 40n),
      at("below", 300, 700, 5n),
    ];
    const blocked = (x: number) => dropPointBlockedReason(windows, drop, "source", { x, y: 100 });
    // Behind the target now, but the drag raises it.
    expect(blocked(100)).toContain("own window covers");
    expect(blocked(900)).toContain("App above");
    expect(blocked(500)).toBeNull();
  });
});

describe("checkDesktopTargetSafe", () => {
  it("picks highest-zIndex normal-layer window (ignoring menu bar overlays) and blocks protected pointer hits", () => {
    const t3 = setWindowStackMeta(
      {
        windowId: "1",
        appName: "T3 Code (Beta)",
        title: "T3 Code",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        focused: true,
      },
      { zIndex: 50n, isOnScreen: true, layer: 0 },
    );
    const menuBar = setWindowStackMeta(
      {
        windowId: "2",
        appName: "Control Center",
        title: "Menu Bar",
        bounds: { x: 0, y: 0, width: 1440, height: 24 },
        focused: false,
      },
      { zIndex: 999n, isOnScreen: true, layer: 25 },
    );
    const app = setWindowStackMeta(
      {
        windowId: "3",
        appName: "OpenSCAD",
        title: "design.scad",
        bounds: { x: 850, y: 50, width: 600, height: 500 },
        focused: false,
      },
      { zIndex: 10n, isOnScreen: true, layer: 0 },
    );

    // T3 Code is frontmost on layer 0 even though Control Center has higher zIndex on layer 25.
    expect(checkDesktopTargetSafe([app, t3, menuBar])).not.toBeNull();

    // When OpenSCAD is frontmost on layer 0, clicking inside OpenSCAD is safe, but clicking T3 Code is blocked.
    const appFront = setWindowStackMeta(
      { ...app, focused: true },
      { zIndex: 80n, isOnScreen: true, layer: 0 },
    );
    expect(checkDesktopTargetSafe([appFront, t3, menuBar], [{ x: 1000, y: 200 }])).toBeNull();
    expect(checkDesktopTargetSafe([appFront, t3, menuBar], [{ x: 200, y: 200 }])).not.toBeNull();

    // Foreground delivery raises its target first, so T3 Code covering it now does not block it.
    const covered = setWindowStackMeta(
      { ...app, bounds: { x: 0, y: 0, width: 800, height: 600 } },
      { zIndex: 10n, isOnScreen: true, layer: 0 },
    );
    expect(checkDesktopTargetSafe([covered, t3, menuBar], [{ x: 200, y: 200 }])).not.toBeNull();
    expect(checkDesktopTargetSafe([covered, t3, menuBar], [{ x: 200, y: 200 }], "3")).toBeNull();

    // A floating protected panel (e.g. 1Password Quick Access / SecurityAgent on layer > 0)
    // above the active normal-layer app must still block keyboard/desktop input with no points.
    const onePasswordOverlay = setWindowStackMeta(
      {
        windowId: "4",
        appName: "1Password",
        title: "Quick Access",
        bounds: { x: 400, y: 200, width: 500, height: 320 },
        focused: false,
      },
      { zIndex: 120n, isOnScreen: true, layer: 3 },
    );
    expect(checkDesktopTargetSafe([appFront, onePasswordOverlay, menuBar])).not.toBeNull();
  });

  it("fails closed when stacking order is incomplete while a protected window is visible", () => {
    const t3MissingZ = setWindowStackMeta(
      {
        windowId: "1",
        appName: "1Password",
        title: "Vault",
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        focused: false,
      },
      { zIndex: null, isOnScreen: true, layer: 0 },
    );
    const appWithZ = setWindowStackMeta(
      {
        windowId: "2",
        appName: "OpenSCAD",
        title: "design.scad",
        bounds: { x: 700, y: 0, width: 600, height: 400 },
        focused: true,
      },
      { zIndex: 10n, isOnScreen: true, layer: 0 },
    );
    expect(checkDesktopTargetSafe([appWithZ, t3MissingZ])).not.toBeNull();
  });
});

describe("ComputerControlService helpers", () => {
  it("filters Linux /proc daemon noise while keeping windowed GUI apps and desktop launchers", () => {
    const filtered = filterUserFacingApps(
      [
        { name: "systemd", pid: 1 },
        { name: "kworker/0:1", pid: 12 },
        { name: "chrome_crashpad_handler", pid: 99 },
        { name: "Calculator", launchPath: "/usr/share/applications/org.gnome.Calculator.desktop" },
        {
          name: "Text Editor",
          bundleId: "org.gnome.TextEditor",
          launchPath: "gnome-text-editor",
          running: false,
        },
        { name: "Figma", pid: 404 },
      ],
      [
        { windowId: "100", title: "Design", appName: "Figma", pid: 404 },
        {
          windowId: "101",
          title: "",
          appName: "textunderstandin",
          pid: 405,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
        },
      ],
      "linux",
    );
    expect(filtered.map((app) => app.name)).toEqual(["Figma", "Calculator", "Text Editor"]);
    expect(filtered[0]?.windowCount).toBe(1);
  });

  it("lists an app once when its window carries no bundle id", () => {
    const filtered = filterUserFacingApps(
      [{ name: "Helium", bundleId: "net.imput.helium", pid: 7, running: true }],
      [{ windowId: "1", title: "New Tab", appName: "Helium", pid: 7 }],
      "darwin",
    );
    expect(filtered).toEqual([
      { name: "Helium", bundleId: "net.imput.helium", pid: 7, running: true, windowCount: 1 },
    ]);
  });

  it("detects 100% solid-black PNGs accurately across all 5 PNG filter types and parses IHDR dimensions", () => {
    const blackNone = makeFilteredRgbPng(32, 24, 0, () => [0, 0, 0]);
    const blackAvg = makeFilteredRgbPng(32, 24, 3, () => [0, 0, 0]);
    const blackPaeth = makeFilteredRgbPng(32, 24, 4, () => [0, 0, 0]);
    const whiteSub = makeFilteredRgbPng(32, 24, 1, () => [250, 250, 250]);
    const whiteUp = makeFilteredRgbPng(32, 24, 2, () => [250, 250, 250]);
    const oneRedPixel = makeFilteredRgbPng(32, 24, 0, (x, y) =>
      x === 31 && y === 23 ? [255, 0, 0] : [0, 0, 0],
    );

    expect(parsePngDimensions(blackNone)).toEqual({ width: 32, height: 24 });
    expect(detectSolidBlackPng(blackNone)).toBe(true);
    expect(detectSolidBlackPng(blackAvg)).toBe(true);
    expect(detectSolidBlackPng(blackPaeth)).toBe(true);
    expect(detectSolidBlackPng(whiteSub)).toBe(false);
    expect(detectSolidBlackPng(whiteUp)).toBe(false);
    expect(detectSolidBlackPng(oneRedPixel)).toBe(false);
  });

  it("identifies browser app names for smart preview_* routing hints", () => {
    expect(isLikelyBrowserAppName("Google Chrome")).toBe(true);
    expect(isLikelyBrowserAppName("com.google.Chrome")).toBe(true);
    expect(isLikelyBrowserAppName("msedge.exe")).toBe(true);
    expect(isLikelyBrowserAppName("Firefox")).toBe(true);
    expect(isLikelyBrowserAppName("Safari")).toBe(true);
    expect(isLikelyBrowserAppName("Calculator")).toBe(false);
  });
});

describe("isFullAccessKey", () => {
  it("keeps editing shortcuts in the app's window and gates ones that reach past it", () => {
    const act = [
      ["a", ["cmd"]],
      ["z", ["cmd", "shift"]],
      ["v", ["ctrl"]],
      ["left", ["alt", "shift"]],
      ["backspace", ["alt"]],
      ["Return", []],
      ["A", ["shift"]],
      ["Page_Down", []],
      ["F5", []],
    ] as const;
    const full = [
      ["q", ["cmd"]],
      ["backspace", ["cmd"]],
      ["Delete", ["cmd", "shift"]],
      ["w", ["ctrl"]],
      ["tab", ["cmd"]],
      ["space", ["cmd"]],
      ["left", ["ctrl"]],
      ["F4", ["alt"]],
      ["escape", ["cmd", "alt"]],
      ["Super", []],
      ["Meta", []],
      ["Win", []],
      ["Super_L", []],
      ["keysym:0xffeb", []],
      ["forward-delete", ["cmd"]],
    ] as const;
    for (const [key, modifiers] of act) expect(isFullAccessKey(key, modifiers)).toBe(false);
    for (const [key, modifiers] of full) expect(isFullAccessKey(key, modifiers)).toBe(true);
    // A file manager's delete keys remove files; its plain Backspace edits a name.
    expect(isFullAccessKey("Delete", [], true)).toBe(true);
    expect(isFullAccessKey("Delete", ["shift"], true)).toBe(true);
    expect(isFullAccessKey("BackSpace", [], true)).toBe(false);
  });

  it("reads modifiers out of the key as the driver does", () => {
    for (const [key, modifiers, expected] of [
      ["cmd+q", [], ["q", ["cmd"]]],
      [" Command + Q ", [], ["Q", ["cmd"]]],
      ["meta+shift+option+control+Delete", [], ["Delete", ["cmd", "shift", "alt", "ctrl"]]],
      ["win+cmd+r", ["cmd"], ["r", ["cmd"]]],
      ["+super+l", [], ["l", ["cmd"]]],
      ["ctrl++", [], ["+", ["ctrl"]]],
      ["+", ["cmd"], ["+", ["cmd"]]],
      ["ctrl+super", [], ["super", ["ctrl"]]],
    ] as const) {
      expect(parseKeyPress(key, modifiers), key).toEqual({
        key: expected[0],
        modifiers: expected[1],
      });
    }
    expect(parseKeyPress("hyper+q")).toBeNull();
  });
});

describe("ComputerControlService with a fake driver", () => {
  type Call = readonly [name: string, args: Record<string, unknown>];
  const window = (
    windowId: string,
    appName: string,
    pid: number,
    extra: Partial<ComputerWindow> = {},
  ): ComputerWindow => ({
    windowId,
    title: `${appName} window`,
    appName,
    pid,
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    focused: false,
    ...extra,
  });

  const start = Effect.fnUntraced(function* (
    windows: ReadonlyArray<ComputerWindow>,
    options: {
      readonly apps?: ReadonlyArray<CuaApplication>;
      readonly elements?: ReadonlyArray<Record<string, unknown>>;
      readonly screenshot?: Record<string, unknown>;
      readonly reply?: (name: string, calls: ReadonlyArray<Call>) => object | undefined;
      readonly onCall?: (name: string) => unknown;
      readonly runtimeMode?: ComputerCallerContext["runtimeMode"];
      readonly platform?: NodeJS.Platform;
    } = {},
  ) {
    const calls: Array<Call> = [];
    const world = { windows: [...windows] };
    const client = {
      listApps: async () => options.apps ?? [],
      listWindows: async () =>
        world.windows.map((win, index) =>
          setWindowStackMeta(
            { ...win },
            { zIndex: win.focused ? 100n : BigInt(world.windows.length - index), isOnScreen: true },
          ),
        ),
      getWindowState: async () => ({
        images: [],
        screenshotWidth: 400,
        screenshotHeight: 300,
        ...options.screenshot,
        elements: options.elements ?? [],
        treeMarkdown: (options.elements ?? []).map(({ value }) => String(value)).join("\n"),
      }),
      getDesktopState: async () => ({ isError: false, images: [] }),
      callTool: async (name: string, args: Record<string, unknown>) => {
        calls.push([name, args]);
        await options.onCall?.(name);
        return { isError: false, images: [], ...options.reply?.(name, calls) };
      },
      close: async () => {},
    } as unknown as ComputerDriverClient;
    const service = yield* make({
      platform: options.platform ?? "darwin",
      connectClient: () => Effect.succeed(client),
    });
    const caller = {
      threadId: ThreadId.make("thread"),
      runId: "run",
      runtimeMode: options.runtimeMode ?? "full-access",
      interactionMode: "default",
      provenance: { kind: "local-person" },
    } as ComputerCallerContext;
    // Allows what is asked, as a person would, and keeps the question.
    const asked: Array<string> = [];
    yield* service.pendingApprovalChanges.pipe(
      Stream.runForEach((pending) =>
        Effect.forEach(pending, (request) => {
          asked.push(`${request.tier}: ${request.actionSummary}`);
          return service.resolveApproval({
            approvalId: request.approvalId,
            decision: "allow-once",
          });
        }),
      ),
      Effect.forkScoped,
    );
    return { service, caller, calls, world, asked, names: () => calls.map(([name]) => name) };
  });

  const layerDriver = Layer.effect(
    CuaDriver.CuaDriver,
    CuaDriver.make(
      Effect.succeed({
        start: Effect.succeed({
          command: "cua-driver",
          args: [],
          environment: [],
          socketPath: "/fake",
        }),
        stop: Effect.void,
        waitForExit: Effect.never,
      }),
    ),
  ).pipe(
    Layer.provideMerge(SurfacePolicyLayer),
    Layer.provideMerge(SurfaceMediaHubLayer),
    Layer.provideMerge(ServerSettings.layerTest({ enableCua: true })),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-computer-" })),
    Layer.provideMerge(
      Layer.sync(SecureRandom.SecureRandom, () => {
        let next = 0;
        return SecureRandom.make((size) => new Uint8Array(size).fill(++next));
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  it.effect("quits the app that was named, never one whose name contains it", () =>
    Effect.gen(function* () {
      const xcode = window("1", "Xcode", 10, { focused: true });
      const both = yield* start([xcode, window("2", "Code", 20)]);
      yield* both.service.appOperation(both.caller, { action: "quit", app: "Code" });
      expect(both.calls).toEqual([["kill_app", { pid: 20 }]]);

      const windowless = yield* start([xcode], {
        apps: [{ name: "Code", pid: 21, running: true }],
      });
      yield* windowless.service.appOperation(windowless.caller, { action: "quit", app: "code" });
      expect(windowless.calls).toEqual([["kill_app", { pid: 21 }]]);

      const only = yield* start([xcode]);
      yield* only.service
        .appOperation(only.caller, { action: "quit", app: "Code" })
        .pipe(Effect.flip);
      const twoChromes = yield* start([
        window("1", "Google Chrome", 30),
        window("2", "Chrome Canary", 31),
      ]);
      const error = yield* twoChromes.service
        .appOperation(twoChromes.caller, { action: "quit", app: "Chrome" })
        .pipe(Effect.flip);
      expect(error.detail).toContain("Google Chrome or Chrome Canary");
      expect([...only.calls, ...twoChromes.calls]).toEqual([]);
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("a batchId never types twice and never stands for other actions", () =>
    Effect.gen(function* () {
      const type = { kind: "type", text: "hello" } as const;
      const bad = { kind: "click", x: 9999, y: 1 } as const;
      const t = yield* start([window("1", "Notes", 10, { focused: true })]);
      const batch = { app: "Notes", batchId: "b", actions: [type, bad] };
      const first = yield* t.service.act(t.caller, batch);
      expect(first).toMatchObject({ ok: false, completedCount: 1 });
      expect(yield* t.service.act(t.caller, batch)).toMatchObject({
        ok: false,
        replayedFromBatchId: true,
      });
      yield* t.service.act(t.caller, { ...batch, actions: [type] }).pipe(Effect.flip);
      expect(t.names()).toEqual(["type_text"]);

      const together = { app: "Notes", batchId: "c", actions: [type] };
      yield* Effect.all([t.service.act(t.caller, together), t.service.act(t.caller, together)], {
        concurrency: 2,
      });
      expect(t.names()).toEqual(["type_text", "type_text"]);

      const submit = { app: "Notes", batchId: "d", actions: [{ ...type, submit: true }] };
      const failing = yield* start([window("1", "Notes", 10, { focused: true })], {
        reply: (name) => (name === "press_key" ? { isError: true, text: "No focus." } : undefined),
      });
      const unsent = yield* failing.service.act(failing.caller, submit);
      expect(unsent).toMatchObject({ ok: false, completedCount: 0 });
      expect(unsent.error).toContain("already typed");
      // The window the batch closed is gone by the time it is retried.
      failing.world.windows = [];
      expect(yield* failing.service.act(failing.caller, submit)).toMatchObject({
        ok: false,
        replayedFromBatchId: true,
      });
      expect(failing.names()).toEqual(["type_text", "press_key"]);
      yield* failing.service.control({ action: "take" });
      expect((yield* failing.service.act(failing.caller, submit).pipe(Effect.flip)).code).toBe(
        "control-interrupted",
      );
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("a caller without a thread gives control back once it goes quiet", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        allowRemoteComputerControl: true,
        computerDefaultPreset: "act",
      });
      const callers = [
        { kind: "peer", linkOrigin: "link", remoteAllowed: true },
        { kind: "external-client", clientSessionId: "client" },
      ] as const;
      for (const provenance of callers) {
        const t = yield* start([window("1", "Notes", 10, { focused: true })]);
        const { threadId: _, runId: __, ...threadless } = { ...t.caller, provenance };
        const key = { app: "Notes", actions: [{ kind: "key", key: "a" }] } as const;
        yield* t.service.act(threadless, key);
        const waiting = yield* t.service
          .act(threadless, {
            ...key,
            actions: Array.from({ length: 12 }, () => ({ kind: "wait", ms: 10_000 }) as const),
          })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("119 seconds");
        expect((yield* t.service.act(t.caller, key).pipe(Effect.flip)).code).toBe(
          "control-interrupted",
        );
        while (waiting.pollUnsafe() === undefined) yield* TestClock.adjust("100 millis");
        expect(yield* Fiber.join(waiting)).toMatchObject({ ok: true, completedCount: 12 });
        yield* TestClock.adjust("119 seconds");
        yield* t.service.act(t.caller, key).pipe(Effect.flip);
        yield* TestClock.adjust("2 seconds");
        expect((yield* t.service.act(t.caller, key)).ok).toBe(true);
      }
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("Windows Settings stays off limits in any language, and other Store apps do not", () =>
    Effect.gen(function* () {
      const policy = yield* SurfacePolicyService;
      const storeApp = (name: string, bundleId: string) => ({
        name,
        bundleId,
        launchPath: `shell:appsFolder\\${bundleId}!App`,
        running: false,
      });
      const apps = [
        storeApp("Einstellungen", "windows.immersivecontrolpanel_cw5n1h2txyewy"),
        storeApp("Rechner", "Microsoft.WindowsCalculator_8wekyb3d8bbwe"),
        storeApp("Fotos", "Microsoft.Windows.Photos_8wekyb3d8bbwe"),
      ];
      const frame = (windowId: string, title: string) =>
        window(windowId, "ApplicationFrameHost", 7, { title });
      const windows = [
        frame("1", "Einstellungen"),
        frame("2", "Rechner"),
        frame("3", "a.png - Fotos"),
        frame("4", "Unnamed"),
      ];
      const options = { platform: "win32", runtimeMode: "approval-required" } as const;
      let tree = "- [3] ComboBox [id=SystemSettings_Personalize_Color_ColorMode_ComboBox]";
      const t = yield* start(windows, {
        ...options,
        apps,
        reply: () => ({ structuredJson: JSON.stringify({ tree_markdown: tree }) }),
      });
      const click = (windowId: string) =>
        t.service.act(t.caller, { windowId, actions: [{ kind: "click", x: 5, y: 5 }] });
      const denied = "Windows Settings is always protected";
      expect((yield* click("1").pipe(Effect.flip)).detail).toContain(denied);
      for (const app of ["Einstellungen", "ms-settings:privacy", "SystemSettings.exe"]) {
        const launch = t.service.appOperation(t.caller, { action: "launch", app });
        expect((yield* launch.pipe(Effect.flip)).detail, app).toContain(denied);
      }

      yield* policy.grant({
        surface: "computer",
        target: "Microsoft.WindowsCalculator_8wekyb3d8bbwe",
        tier: "full",
        scope: "always",
      });
      expect((yield* click("2")).ok).toBe(true);
      expect((yield* click("3")).ok).toBe(true);
      expect(t.asked).toEqual(["act: click in Fotos"]);
      const quit = t.service.appOperation(t.caller, { action: "quit", app: "Rechner" });
      expect((yield* quit.pipe(Effect.flip)).detail).toContain("Nothing was quit");

      // An app Windows does not name is told from Settings by its controls.
      expect((yield* click("4")).error).toContain(denied);
      tree = "- [3] Button [id=Play]";
      expect((yield* click("4")).ok).toBe(true);
      const unlisted = yield* start([frame("4", "Rechner")], options);
      const unknown = yield* unlisted.service.act(unlisted.caller, {
        windowId: "4",
        actions: [{ kind: "click", x: 5, y: 5 }],
      });
      expect(unknown.error).toContain("could not tell which Store app");
      expect(unlisted.calls).toEqual([]);
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("an outside client resumes only by an answer to the pause that is still on", () =>
    Effect.gen(function* () {
      const t = yield* start([window("1", "Notes", 10, { focused: true })]);
      const client = {
        runtimeMode: "full-access",
        interactionMode: "default",
        provenance: { kind: "external-client", clientSessionId: "s1", clientLabel: "Claude" },
      } as ComputerCallerContext;
      const resume = (reply?: Parameters<typeof asClient>[0]["reply"], elicitation = true) => {
        const asked = asClient({ elicitation, ...(reply === undefined ? {} : { reply }) });
        return t.service.handoff(client, { action: "request_resume" }).pipe(
          asked.provide,
          Effect.result,
          Effect.map((result) => ({
            result,
            state: Ref.getUnsafe(asked.request)?.requestState ?? "",
          })),
        );
      };
      const paused = t.service.snapshotState.pipe(
        Effect.map(({ control }) => control.pausedByHandoff),
      );
      yield* t.service.control({ action: "stop" });

      // The user stopped it, so an ordinary call never asks to undo that.
      const ordinary = asClient({ elicitation: true });
      yield* t.service.takeSnapshot(client, { app: "Notes" }).pipe(ordinary.provide, Effect.flip);
      expect(Ref.getUnsafe(ordinary.request)).toBeUndefined();

      const { state } = yield* resume();
      expect(state).toMatch(/^resume \d+$/);
      for (const action of ["decline", "cancel"] as const) yield* resume({ action, state });
      const cannotAsk = yield* resume(undefined, false);
      expect(JSON.stringify(cannotAsk.result)).toContain("cannot ask to resume");
      expect(yield* paused).toBe(true);

      yield* t.service.control({ action: "pause" });
      yield* resume({ action: "accept", state });
      expect(yield* paused).toBe(true);
      yield* resume({ action: "accept", state: (yield* resume()).state });
      expect(yield* paused).toBe(false);
      expect(t.asked).toEqual([]);
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("batches sent in parallel run one after the other", () =>
    Effect.gen(function* () {
      const t = yield* start([window("1", "Notes", 10, { focused: true })]);
      const batch = (key: string) => ({
        app: "Notes",
        actions: [
          { kind: "key", key } as const,
          { kind: "key", key } as const,
          { kind: "key", key } as const,
        ],
      });
      yield* Effect.all(
        [t.service.act(t.caller, batch("a")), t.service.act(t.caller, batch("b"))],
        {
          concurrency: 2,
        },
      );
      expect(t.calls.map(([, { key }]) => key).join("")).toMatch(/^(aaabbb|bbbaaa)$/);
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("a takeover ends a wait at once, and the typing after a select-all", () =>
    Effect.gen(function* () {
      const pressed = yield* Deferred.make<void>();
      const waiting = yield* start([window("1", "Notes", 10, { focused: true })], {
        onCall: () => Deferred.doneUnsafe(pressed, Effect.void),
      });
      const wait = yield* waiting.service
        .act(waiting.caller, {
          app: "Notes",
          actions: [
            { kind: "key", key: "a" },
            { kind: "wait", ms: 5000 },
          ],
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(pressed);
      for (let step = 0; step < 20; step++) yield* TestClock.adjust("10 millis");
      yield* waiting.service.control({ action: "take" });
      while (wait.pollUnsafe() === undefined) yield* TestClock.adjust("100 millis");
      expect(yield* Fiber.join(wait)).toMatchObject({ ok: false, completedCount: 1 });

      const selecting = yield* Deferred.make<void>();
      let finishSelecting = () => {};
      const selected = new Promise<void>((resolve) => {
        finishSelecting = resolve;
      });
      const clearing = yield* start([window("1", "Notes", 10, { focused: true })], {
        onCall: (name) => {
          if (name !== "press_key") return;
          Deferred.doneUnsafe(selecting, Effect.void);
          return selected;
        },
      });
      const typing = yield* clearing.service
        .act(clearing.caller, {
          app: "Notes",
          actions: [{ kind: "type", text: "x", clear: true }],
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(selecting);
      // Taking over also waits for the driver, which is still busy with the select-all.
      const taking = yield* clearing.service.control({ action: "take" }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 millis");
      finishSelecting();
      yield* Fiber.join(taking);
      expect((yield* Fiber.join(typing)).ok).toBe(false);
      expect(clearing.names()).not.toContain("type_text");
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("coordinates from before a resize are refused", () =>
    Effect.gen(function* () {
      const notes = window("1", "Notes", 10, { focused: true });
      const t = yield* start([notes]);
      yield* t.service.takeSnapshot(t.caller, { app: "Notes" });
      t.world.windows = [{ ...notes, bounds: { x: 0, y: 0, width: 520, height: 300 } }];
      const act = () =>
        t.service.act(t.caller, { app: "Notes", actions: [{ kind: "click", x: 50, y: 50 }] });
      expect((yield* act()).error).toContain("changed size");
      expect(t.calls).toEqual([]);
      yield* t.service.takeSnapshot(t.caller, { app: "Notes" });
      expect((yield* act()).ok).toBe(true);
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("takeover input reaches the point the viewer shows, in a scaled window", () =>
    Effect.gen(function* () {
      const hub = yield* SurfaceMediaHub;
      const stream = "computer:local";
      const png = makeFilteredRgbPng(8, 8, 0, () => [9, 200, 9]);
      const t = yield* start([window("1", "Notes", 10, { focused: true })], {
        screenshot: {
          images: [{ dataBase64: Buffer.from(png).toString("base64"), mimeType: "image/png" }],
          screenshotFrameValid: true,
          screenshotWidth: 800,
          screenshotHeight: 600,
        },
      });
      yield* t.service.control({ action: "watch", windowId: "1" });
      yield* hub.subscribe(stream).pipe(
        Stream.filter((record) => record[4] === SURFACE_MEDIA_RECORD_TYPE.image),
        Stream.runHead,
      );
      t.calls.length = 0;
      yield* hub.dispatchInput(stream, { kind: "pointerDown", x: 200, y: 150 });
      yield* hub.dispatchInput(stream, { kind: "pointerUp", x: 200, y: 150 });
      yield* hub.dispatchInput(stream, { kind: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 });
      yield* hub.dispatchInput(stream, { kind: "wheel", x: 5, y: 6, deltaX: 0, deltaY: 40 });
      expect(t.calls).toMatchObject([
        ["click", { x: 400, y: 300 }],
        ["drag", { from_x: 2, from_y: 4, to_x: 6, to_y: 8 }],
        ["scroll", { x: 10, y: 12 }],
      ]);
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("password fields hide their length, and typing into one asks for full control", () =>
    Effect.gen(function* () {
      const t = yield* start([window("1", "Notes", 10, { focused: true })], {
        runtimeMode: "approval-required",
        elements: [
          {
            elementIndex: 0,
            elementToken: "s:0",
            role: "AXTextField",
            value: "\uF79A".repeat(7),
            frame: { x: 10, y: 10, w: 100, h: 20 },
          },
        ],
      });
      const seen = yield* t.service.takeSnapshot(t.caller, { app: "Notes" });
      expect(seen.elements[0]).not.toHaveProperty("value");
      expect(JSON.stringify(seen)).not.toContain("\uF79A");
      const ref = seen.elements[0]!.ref;
      const actions = [
        [{ kind: "type", text: "secret", ref }],
        [
          { kind: "click", ref },
          { kind: "type", text: "secret" },
        ],
        [{ kind: "type", text: "secret", x: 20, y: 15 }],
        [{ kind: "key", key: "backspace", modifiers: ["cmd"] }],
        [{ kind: "key", key: "Command+q" }],
        [{ kind: "type", text: "note" }],
      ] as const;
      t.asked.length = 0;
      for (const batch of actions) yield* t.service.act(t.caller, { app: "Notes", actions: batch });
      expect(t.asked).toEqual([
        "full: type into a password field in Notes",
        "full: click → type into a password field in Notes",
        "full: type into a password field in Notes",
        "full: press cmd+backspace in Notes",
        "full: press cmd+q in Notes",
        "act: type in Notes",
      ]);
      expect(t.calls.find(([, { key }]) => key === "q")?.[1]).toMatchObject({ modifiers: ["cmd"] });
    }).pipe(Effect.provide(layerDriver)),
  );

  it.effect(
    "scrolls both ways at the ref, and keeps an uncertain text uncertain after Return",
    () =>
      Effect.gen(function* () {
        const t = yield* start([window("1", "Notes", 10, { focused: true })], {
          elements: [{ elementIndex: 0, elementToken: "s:0", role: "AXList" }],
          reply: (name) =>
            name === "type_text"
              ? { structuredJson: JSON.stringify({ effect: "unverifiable" }) }
              : undefined,
        });
        const { elements } = yield* t.service.takeSnapshot(t.caller, { app: "Notes" });
        const result = yield* t.service.act(t.caller, {
          app: "Notes",
          actions: [
            { kind: "scroll", ref: elements[0]!.ref, deltaX: 200, deltaY: 0 },
            { kind: "scroll", deltaX: -80, deltaY: 40 },
            { kind: "type", text: "x", submit: true },
          ],
        });
        expect(result).toMatchObject({ ok: true, unverified: [2] });
        expect(t.calls.slice(0, 3).map(([, args]) => args)).toMatchObject([
          { element_token: "s:0", direction: "right", amount: 5 },
          { x: 200, y: 150, direction: "down", amount: 1 },
          { x: 200, y: 150, direction: "left", amount: 2 },
        ]);
      }).pipe(Effect.provide(layerDriver)),
  );

  it.effect("a drag into another window gives the front back only if the user stayed put", () =>
    Effect.gen(function* () {
      for (const switches of [false, true]) {
        const set = (front: string) => {
          t.world.windows = t.world.windows.map((win) => ({
            ...win,
            focused: win.windowId === front,
          }));
        };
        const t: Effect.Success<ReturnType<typeof start>> = yield* start(
          [
            window("1", "Finder", 10),
            window("2", "Mail", 20, { bounds: { x: 500, y: 0, width: 400, height: 300 } }),
            window("3", "Music", 30, {
              focused: true,
              bounds: { x: 0, y: 400, width: 9, height: 9 },
            }),
            window("4", "Maps", 40, { bounds: { x: 0, y: 500, width: 9, height: 9 } }),
          ],
          {
            onCall: (name) => {
              if (name === "bring_to_front") set(String(t.calls.at(-1)![1].window_id));
              if (name === "drag" && switches) set("4");
            },
          },
        );
        const result = yield* t.service.act(t.caller, {
          windowId: "1",
          dispatch: "foreground",
          actions: [{ kind: "drag", fromX: 10, fromY: 10, toX: 50, toY: 50, toWindowId: "2" }],
        });
        expect(result).toMatchObject({ ok: true });
        expect(t.world.windows.find((win) => win.focused)?.appName).toBe(
          switches ? "Maps" : "Music",
        );
      }
    }).pipe(Effect.provide(layerDriver)),
  );
});
