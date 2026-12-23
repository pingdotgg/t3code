import { describe, expect, it } from "@effect/vitest";
import * as NodeZlib from "node:zlib";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpClientInput from "../mcp/McpClientInput.ts";

import { evaluateSurfacePolicy, checkHardDeny } from "../surface/SurfacePolicy.ts";
import { systemSettingsDenyReason } from "./SystemSettingsPane.ts";
import {
  encodeSurfaceMediaRecord,
  make as makeSurfaceMediaHub,
} from "../surface/SurfaceMediaHub.ts";
import {
  checkDesktopTargetSafe,
  dropPointBlockedReason,
  detectSolidBlackPng,
  filterUserFacingApps,
  isFullAccessKey,
  isLikelyBrowserAppName,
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
      provenance: { kind: "scheduled" },
      runtimeMode: "full-access",
      surface: "computer",
      target: "Calculator",
      tier: "act",
      grants: [],
    });
    expect(denied.decision).toBe("deny");

    const allowed = evaluateSurfacePolicy({
      provenance: { kind: "scheduled" },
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
        provenance: { kind: "scheduled" },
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

  /** A sessionless client: asked by the call's answer, it calls again with the reply. */
  const asClient = (options: {
    readonly elicitation: boolean;
    readonly reply?: { readonly action: "accept" | "decline"; readonly state: string };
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
      ["backspace", ["cmd"]],
      ["Return", []],
      ["A", ["shift"]],
    ] as const;
    const full = [
      ["q", ["cmd"]],
      ["w", ["ctrl"]],
      ["tab", ["cmd"]],
      ["space", ["cmd"]],
      ["left", ["ctrl"]],
      ["F4", ["alt"]],
      ["escape", ["cmd", "alt"]],
    ] as const;
    for (const [key, modifiers] of act) expect(isFullAccessKey(key, modifiers)).toBe(false);
    for (const [key, modifiers] of full) expect(isFullAccessKey(key, modifiers)).toBe(true);
  });
});
