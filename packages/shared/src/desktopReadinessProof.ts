import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

/** Where a backend launched without a control channel proves which launch it belongs to. */
export const DESKTOP_READINESS_PROOF_PATH = "/.well-known/t3/desktop-readiness";
export const DESKTOP_READINESS_CHALLENGE_PARAM = "challenge";
export const DESKTOP_READINESS_CHALLENGE_MAX_LENGTH = 128;

const utf8 = (value: string) => new TextEncoder().encode(value);

const sign = Effect.fnUntraced(function* (secret: string, message: string) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, utf8(secret));
  return Hex.encode(yield* mac.sign(key, utf8(message)));
}, Effect.orDie);

export const desktopReadinessProof = Effect.fn("desktopReadinessProof.derive")(function* (
  secret: string,
  challenge: string,
) {
  return yield* sign(secret, `t3-desktop-readiness:${challenge}`);
});

export const isValidDesktopReadinessProof = Effect.fn("desktopReadinessProof.isValid")(function* (
  secret: string,
  challenge: string,
  proof: string,
) {
  return Mac.timingSafeEqual(
    utf8(yield* desktopReadinessProof(secret, challenge)),
    utf8(proof.trim()),
  );
});

/**
 * Where the desktop app tells a backend without a control channel what became of the Tailscale
 * Serve route it manages for it on the host. The report rides in the query and is signed with the
 * launch's readiness secret under its own label, which the readiness route never signs.
 */
export const DESKTOP_TAILSCALE_SERVE_REPORT_PATH = "/.well-known/t3/desktop-tailscale-serve";
export const DESKTOP_TAILSCALE_SERVE_REPORT_PARAMS = {
  reason: "reason",
  servePort: "port",
  proof: "proof",
} as const;
/** The `reason` of a report that the route is up. */
export const DESKTOP_TAILSCALE_SERVE_REPORT_UP = "up";

export const desktopTailscaleServeReportProof = Effect.fn("desktopTailscaleServeReport.derive")(
  function* (secret: string, report: { readonly reason: string; readonly servePort: string }) {
    return yield* sign(secret, `t3-desktop-tailscale-serve:${report.reason}:${report.servePort}`);
  },
);

export const isValidDesktopTailscaleServeReportProof = Effect.fn(
  "desktopTailscaleServeReport.isValid",
)(function* (
  secret: string,
  report: { readonly reason: string; readonly servePort: string },
  proof: string,
) {
  return Mac.timingSafeEqual(
    utf8(yield* desktopTailscaleServeReportProof(secret, report)),
    utf8(proof),
  );
});
