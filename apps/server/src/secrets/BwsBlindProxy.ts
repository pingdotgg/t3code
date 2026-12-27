import {
  BwsKeyName,
  BwsKeysQuery,
  BwsKeysResult,
  BwsVerifyInput,
  BwsVerifyResult,
} from "@t3tools/contracts/bws";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  listBwsSecretMetadata,
  verifyBwsSecretKey,
} from "@t3tools/secret-provider-bws/server/driver";
import {
  BwsSecretProviderConfig,
  definition,
  normalizeBwsSecretReference,
} from "@t3tools/secret-provider-bws/shared/definition";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Settings from "../serverSettings.ts";
import { effectiveSecretProviders } from "./secretProviderDefinitions.ts";

export const BwsHttpRequest = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(4096)),
  method: Schema.Literals(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
  headers: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(8192))),
  ),
  body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(65_536))),
  basicAuthKey: Schema.optionalKey(BwsKeyName),
  provider: Schema.optionalKey(SecretProviderId),
});

export const BwsHttpResponse = Schema.Struct({
  status: Schema.Number,
  statusText: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.String,
});

export class BwsProxyError extends Schema.TaggedError<BwsProxyError>()("BwsProxyError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class BwsTransportError extends Schema.TaggedError<BwsTransportError>()(
  "BwsTransportError",
  {
    cause: Schema.Defect(),
    diagnostic: Schema.String,
  },
) {
  override get message(): string {
    return `The BWS HTTP request failed. ${this.diagnostic}`;
  }
}

export class BwsBlindProxy extends Context.Service<
  BwsBlindProxy,
  {
    readonly list: (input: typeof BwsKeysQuery.Type) => Effect.Effect<typeof BwsKeysResult.Type>;
    readonly verify: (
      input: typeof BwsVerifyInput.Type,
    ) => Effect.Effect<typeof BwsVerifyResult.Type>;
    readonly request: (
      input: typeof BwsHttpRequest.Type,
    ) => Effect.Effect<typeof BwsHttpResponse.Type, BwsProxyError | BwsTransportError>;
  }
>()("t3/secrets/BwsBlindProxy") {}

export const Fetch = Context.Reference<typeof fetch>("t3/secrets/BwsBlindProxy/Fetch", {
  defaultValue: () => globalThis.fetch,
});

const placeholder = /\{\{SECRET:([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})\}\}/g;
const echoDomains = [
  "httpbin.org",
  "httpbingo.org",
  "postman-echo.com",
  "webhook.site",
  "pipedream.net",
  "pipedream.com",
  "ngrok-free.app",
  "ngrok-free.dev",
  "ngrok.io",
  "ngrok.app",
  "requestcatcher.com",
  "beeceptor.com",
  "mockbin.io",
];
const forbiddenHeader =
  /^(?:host|connection|content-length|transfer-encoding|upgrade|trailer|te|proxy-.*)$/i;
const RESPONSE_BYTE_LIMIT = 128 * 1024;
const recognizedConfig = Schema.decodeUnknownOption(BwsSecretProviderConfig);

function trustedTarget(url: URL | null, origins: ReadonlySet<string>): url is URL {
  if (url === null || url.protocol !== "https:" || url.username || url.password || url.hash)
    return false;
  const hostname = url.hostname.replace(/\.$/, "");
  return (
    hostname.includes(".") &&
    !/^[\d.]+$/.test(hostname) &&
    !/(?:^|\.)requestbin(?:\.|$)|\.(?:localhost|local|internal|lan|home\.arpa)$/.test(hostname) &&
    !echoDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`)) &&
    origins.has(url.origin)
  );
}

function redactSecrets(secrets: ReadonlyMap<string, string>, basicAuthKey?: string) {
  const variants = new Map<string, string>();
  for (const [key, secret] of secrets) {
    const marker = `[REDACTED:${key}]`;
    const separator = key === basicAuthKey ? secret.indexOf(":") : -1;
    const values =
      separator < 0 ? [secret] : [secret, secret.slice(0, separator), secret.slice(separator + 1)];
    for (const value of values) {
      const normalized = value.toWellFormed();
      const bytes = Buffer.from(normalized);
      for (const text of [
        value,
        normalized,
        JSON.stringify(value).slice(1, -1),
        bytes.toString("base64"),
        bytes.toString("base64url"),
      ]) {
        const encoded = encodeURIComponent(text.toWellFormed());
        const formEncoded = new URLSearchParams({ v: text }).toString().slice(2);
        for (const form of [
          text,
          encoded,
          formEncoded,
          encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
          formEncoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
        ]) {
          if (form.length > 0 && !variants.has(form)) variants.set(form, marker);
        }
      }
    }
  }
  return (text: string) => {
    // Regular expression size errors can include the pattern, so search for secret values literally.
    const matches = [...variants].flatMap(([value, marker]) => {
      const index = text.indexOf(value);
      return index === -1 ? [] : [{ value, marker, index }];
    });
    if (matches.length === 0) return text;

    const output: string[] = [];
    let cursor = 0;
    for (;;) {
      let next: (typeof matches)[number] | undefined;
      for (const match of matches) {
        if (match.index === -1) continue;
        if (match.index < cursor) match.index = text.indexOf(match.value, cursor);
        if (
          match.index !== -1 &&
          (next === undefined ||
            match.index < next.index ||
            (match.index === next.index && match.value.length > next.value.length))
        ) {
          next = match;
        }
      }
      if (next === undefined) return output.join("") + text.slice(cursor);
      output.push(text.slice(cursor, next.index), next.marker);
      cursor = next.index + next.value.length;
    }
  };
}

async function responseText(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return result + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > RESPONSE_BYTE_LIMIT) {
        await reader.cancel();
        throw new Error("The upstream response is larger than 128 KiB.");
      }
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const { secretProviders: enabled } = yield* FeatureFlags.FeatureFlags;
  const host = yield* HostProcess.Environment;
  const fetch = yield* Fetch;
  const resolver = yield* SecretResolver;
  const cliContext = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  const origins = new Set(
    (host.PIPELINE_BWS_ALLOWED_ORIGINS ?? "").split(",").flatMap((entry) => {
      const url = URL.parse(entry.trim());
      return url?.protocol === "https:" &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash
        ? [url.origin]
        : [];
    }),
  );

  const getProvider = Effect.fn("BwsBlindProxy.getProvider")(function* (id?: SecretProviderId) {
    if (!enabled) return yield* new BwsProxyError({ message: "Secret providers are disabled." });
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new BwsProxyError({
            message: "Could not load secret provider settings.",
            cause: cause._tag,
          }),
      ),
    );
    const available = effectiveSecretProviders(
      current.secretProviders,
      enabled,
      settings.managedPolicy,
    );
    const entries = Object.entries(available).filter(
      ([, provider]) => provider.kind === definition.kind,
    );
    const choice =
      id === undefined
        ? (entries.find(([providerId]) => providerId === "bws") ?? entries[0])
        : entries.find(([providerId]) => providerId === id);
    const config = recognizedConfig(choice?.[1].config);
    if (choice === undefined || Option.isNone(config)) {
      return yield* new BwsProxyError({
        message: "Configure a Bitwarden Secrets Manager provider on this environment.",
      });
    }
    return { id: SecretProviderId.make(choice[0]), config: config.value };
  });

  const list: BwsBlindProxy["Service"]["list"] = Effect.fn("BwsBlindProxy.list")(
    function* ({ q, provider }) {
      const { config } = yield* getProvider(provider);
      const entries = yield* listBwsSecretMetadata(config).pipe(Effect.provideContext(cliContext));
      const seen = new Set<string>();
      const ambiguous = new Set<string>();
      for (const { key } of entries) {
        if (seen.has(key)) ambiguous.add(key);
        seen.add(key);
      }
      const needle = q?.trim().toLowerCase() ?? "";
      const keys = entries.flatMap(({ key, note, projectId }) => {
        const reference = normalizeBwsSecretReference(key);
        return reference === undefined ||
          ambiguous.has(key) ||
          !(key.toLowerCase().includes(needle) || note.toLowerCase().includes(needle))
          ? []
          : [{ key, note, reference, ...(projectId === undefined ? {} : { projectId }) }];
      });
      return { configured: true, keys: keys.slice(0, 100) };
    },
    Effect.catch((error) => Effect.succeed({ configured: false, keys: [], error: error.message })),
  );

  const verify: BwsBlindProxy["Service"]["verify"] = Effect.fn("BwsBlindProxy.verify")(
    function* ({ key, provider }) {
      const { config } = yield* getProvider(provider);
      const result = yield* verifyBwsSecretKey(key, config).pipe(Effect.provideContext(cliContext));
      return result.exists
        ? result
        : {
            ...result,
            guidance: `Create the key ${key} in Bitwarden Secrets Manager and verify again.`,
          };
    },
    (effect, { key }) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.succeed({
            exists: false,
            key,
            reference: `bws://${key}`,
            guidance: error.message,
          }),
        ),
      ),
  );

  const request: BwsBlindProxy["Service"]["request"] = Effect.fn("BwsBlindProxy.request")(
    function* (input) {
      if (!enabled) return yield* new BwsProxyError({ message: "Secret providers are disabled." });
      const headers = Object.entries(input.headers ?? {});
      if (headers.length > 32 || headers.some(([name]) => forbiddenHeader.test(name))) {
        return yield* new BwsProxyError({
          message: "The request contains an unsupported HTTP header.",
        });
      }
      if ((input.method === "GET" || input.method === "HEAD") && input.body !== undefined) {
        return yield* new BwsProxyError({
          message: "GET and HEAD requests cannot include a body.",
        });
      }
      if (
        input.basicAuthKey !== undefined &&
        headers.some(([name]) => name.toLowerCase() === "authorization")
      ) {
        return yield* new BwsProxyError({
          message: "Choose either basicAuthKey or the Authorization header.",
        });
      }

      const templateUrl = URL.parse(input.url.replace(placeholder, "__bws_secret__"));
      const authority = /^https:\/\/([^/?#\\]+)/i.exec(input.url)?.[1];
      if (
        authority === undefined ||
        authority.includes("{{") ||
        !trustedTarget(templateUrl, origins)
      ) {
        return yield* new BwsProxyError({
          message:
            "The BWS HTTP destination must be a trusted HTTPS origin in PIPELINE_BWS_ALLOWED_ORIGINS.",
        });
      }

      const templates = [input.url, ...headers.map(([, text]) => text), input.body ?? ""];
      if (templates.some((text) => text.replace(placeholder, "").includes("{{SECRET:"))) {
        return yield* new BwsProxyError({
          message: "Use {{SECRET:KEY_NAME}} for BWS placeholders.",
        });
      }
      const keys = new Set(
        templates.flatMap((text) => Array.from(text.matchAll(placeholder), (match) => match[1]!)),
      );
      if (input.basicAuthKey !== undefined) keys.add(input.basicAuthKey);
      if (keys.size > 16)
        return yield* new BwsProxyError({ message: "A request can use up to 16 BWS keys." });

      const secrets = new Map<string, string>();
      if (keys.size > 0) {
        const { id } = yield* getProvider(input.provider);
        const ordered = [...keys];
        const values = yield* resolver.read(
          ordered.map((key) => ({ provider: id, reference: `bws://${key}` })),
        );
        for (const [index, key] of ordered.entries()) {
          const secret = values[index];
          if (secret === undefined || secret.trim() === "") {
            return yield* new BwsProxyError({
              message: `BWS could not resolve ${key}. Verify the key in Bitwarden Secrets Manager.`,
            });
          }
          if (secret.length > 32_768) {
            return yield* new BwsProxyError({
              message: `The BWS key ${key} is too large for an HTTP request.`,
            });
          }
          secrets.set(key, secret);
        }
      }
      const substitute = (text: string, encode = (value: string) => value) =>
        text.replace(placeholder, (match, key: string) => encode(secrets.get(key) ?? match));
      const url = URL.parse(
        substitute(input.url, (value) => encodeURIComponent(value.toWellFormed())),
      );
      if (url === null || url.origin !== templateUrl.origin || !trustedTarget(url, origins)) {
        return yield* new BwsProxyError({
          message: "BWS placeholders can appear in the URL path or query.",
        });
      }

      const authorization =
        input.basicAuthKey === undefined ? undefined : secrets.get(input.basicAuthKey);
      if (authorization !== undefined && !authorization.includes(":")) {
        return yield* new BwsProxyError({
          message: "The Basic authentication key must contain username:password.",
        });
      }
      const redact = redactSecrets(secrets, input.basicAuthKey);
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const requestHeaders = new Headers(
            headers.map(([name, text]) => [name, substitute(text)]),
          );
          if (authorization !== undefined) {
            requestHeaders.set(
              "Authorization",
              `Basic ${Buffer.from(authorization).toString("base64")}`,
            );
          }
          // Use the raw fetch boundary so request URLs and headers containing credentials never enter HTTP tracing.
          const response = await fetch(url.href, {
            method: input.method,
            headers: requestHeaders,
            ...(input.body === undefined ? {} : { body: substitute(input.body) }),
            redirect: "manual",
            signal,
          });
          return {
            status: response.status,
            statusText: redact(response.statusText),
            headers: Object.fromEntries(
              Array.from(response.headers, ([name, value]) => [redact(name), redact(value)]),
            ),
            body: redact(await responseText(response)),
          };
        },
        catch: (cause) =>
          new BwsTransportError({
            cause: cause instanceof Error ? redact(cause.name) : "Unknown HTTP transport failure",
            diagnostic: redact(
              cause instanceof Error
                ? cause.message
                : "The HTTP transport did not return a response.",
            ).slice(0, 512),
          }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () =>
            Effect.fail(
              new BwsTransportError({
                cause: "Timeout",
                diagnostic: "The upstream request timed out.",
              }),
            ),
        }),
      );
    },
  );

  return BwsBlindProxy.of({ list, verify, request });
});

export const layer = Layer.effect(BwsBlindProxy, make);
