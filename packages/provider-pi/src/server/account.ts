import type { ServerProviderAuth } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { piHome } from "./usage.ts";

// Account limits as Pi 1.8 words them ("You have hit your ChatGPT usage limit ...", "Codex error:
// The usage limit has been reached") plus pi-ai's NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.
// Plain rate limits stay provider errors: Pi retries those itself.
const PI_USAGE_LIMIT =
  /usage[ _]limit|GoUsageLimitError|FreeUsageLimitError|insufficient_quota|quota exceeded|out of budget|"code"\s*:\s*"?1308(?![0-9])/i;
// Pi rounds the server's resets_at to whole minutes; the margin keeps recovery after the real
// reset, and "~0 min" (a reset already past or under 30 s away) carries no usable time.
const PI_USAGE_LIMIT_RESET = /Try again in ~([1-9]\d{0,5}) min\b/;
const PI_USAGE_LIMIT_RESET_MARGIN_MS = 30_000;

export function piModelErrorFailure(
  message: string,
  receivedAt: DateTime.Utc,
  retryable: boolean | null = null,
) {
  if (!PI_USAGE_LIMIT.test(message)) {
    return makeProviderFailure({ message, class: "provider_error", retryable });
  }
  const minutes = PI_USAGE_LIMIT_RESET.exec(message)?.[1];
  return makeProviderFailure({
    message,
    class: "usage_limit",
    retryable,
    resetAt:
      minutes === undefined
        ? null
        : DateTime.formatIso(
            DateTime.add(receivedAt, {
              milliseconds: Number(minutes) * 60_000 + PI_USAGE_LIMIT_RESET_MARGIN_MS,
            }),
          ),
  });
}

/** The only Pi sign-in that names its account: ChatGPT's access token carries the profile email. */
const PI_CODEX_PROVIDER = "openai-codex";

const CodexCredential = Schema.Struct({ access: Schema.String });
const PiAuthFile = Schema.fromJsonString(
  Schema.Struct({ [PI_CODEX_PROVIDER]: Schema.optional(CodexCredential) }),
);
const CodexAccessClaims = Schema.fromJsonString(
  Schema.Struct({
    "https://api.openai.com/profile": Schema.optional(
      Schema.Struct({ email: Schema.optional(Schema.String) }),
    ),
  }),
);
const decodeAuthFile = Schema.decodeUnknownOption(PiAuthFile);
const decodeClaims = Schema.decodeUnknownOption(CodexAccessClaims);

function codexTokenEmail(accessToken: string): string | undefined {
  const payload = accessToken.split(".")[1];
  if (payload === undefined) return undefined;
  const json = Base64Url.decodeString(payload);
  if (Result.isFailure(json)) return undefined;
  return Option.getOrUndefined(decodeClaims(json.success))?.[
    "https://api.openai.com/profile"
  ]?.email?.trim();
}

/**
 * The account behind Pi's active model, from `auth.json` in Pi's agent directory. Pi names the
 * account only for ChatGPT; every other provider's credential is a bare key or opaque token.
 */
export const readPiAccount = Effect.fn("readPiAccount")(function* (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly activeProvider: string | undefined;
}): Effect.fn.Return<
  Pick<ServerProviderAuth, "email" | "emailUnavailable">,
  never,
  FileSystem.FileSystem | Path.Path
> {
  if (input.activeProvider !== PI_CODEX_PROVIDER) {
    return {
      emailUnavailable:
        input.activeProvider === undefined
          ? "Pi reported no active model, so there is no account to name."
          : `Pi keeps no account email for ${input.activeProvider}; only its ChatGPT sign-in names one.`,
    };
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = piHome(
    input.environment,
    yield* HostProcess.HomeDirectory,
    yield* HostProcess.Platform,
  );
  const agentDir = input.environment.PI_CODING_AGENT_DIR;
  const authPath = path.join(
    agentDir ? expandHomePath(agentDir, home) : path.join(home, ".pi", "agent"),
    "auth.json",
  );
  const raw = yield* fileSystem.readFileString(authPath).pipe(Effect.option);
  const credential = Option.flatMap(raw, decodeAuthFile).pipe(
    Option.flatMapNullishOr((file) => file[PI_CODEX_PROVIDER]),
  );
  if (Option.isNone(credential)) {
    return { emailUnavailable: "Pi's auth.json holds no ChatGPT sign-in." };
  }
  const email = codexTokenEmail(credential.value.access);
  return email ? { email } : { emailUnavailable: "Pi's ChatGPT access token names no email." };
});
