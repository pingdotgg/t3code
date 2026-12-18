import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { gitLabMediaApiUrl } from "../shared/gitLabMedia.ts";
import * as GitLabCli from "./GitLabCli.ts";

const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
const TOKEN_TTL_MS = 5 * 60_000;
const PUBLIC_HOST = "gitlab.com";

export const make = Effect.gen(function* () {
  const cli = yield* GitLabCli.GitLabCli;
  const environment = yield* HostProcess.Environment;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const tokens = new Map<string, { readonly at: number; readonly token: string }>();

  const environmentToken = (host: string): string | null => {
    if (GitLabCli.hostOf(host) !== GitLabCli.defaultHost(environment)) return null;
    for (const name of ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] as const) {
      const value = environment[name]?.trim();
      if (value) return value;
    }
    return null;
  };

  const credential = Effect.fn("GitLabMediaFetch.credential")(function* (host: string) {
    const fromEnvironment = environmentToken(host);
    if (fromEnvironment !== null) return fromEnvironment;
    const now = yield* Clock.currentTimeMillis;
    const cached = tokens.get(host);
    if (cached !== undefined && now - cached.at < TOKEN_TTL_MS) return cached.token;
    tokens.delete(host);
    const output = yield* cli
      .execute({
        cwd: workingDirectory,
        host,
        args: ["config", "get", "token", "--host", host],
        timeoutMs: 10_000,
        maxOutputBytes: 8_000,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (output === null) return null;
    const token = output.stdout.trim() || null;
    if (token === null) return null;
    tokens.set(host, { at: now, token });
    return token;
  });

  const fetchFollowingRedirects = Effect.fnUntraced(function* (
    url: string,
    headers: Readonly<Record<string, string>>,
    token: string | null,
    credentialHost: string,
  ) {
    let target = URL.parse(url);
    for (let hop = 0; target !== null; hop += 1) {
      if (
        (target.protocol !== "https:" && target.protocol !== "http:") ||
        target.username !== "" ||
        target.password !== ""
      ) {
        return null;
      }
      // The token only goes back to the host it belongs to, and never in clear text.
      const authorization =
        token !== null &&
        target.protocol === "https:" &&
        target.host.toLowerCase() === credentialHost
          ? `Bearer ${token}`
          : null;
      const response: HttpClientResponse.HttpClientResponse = yield* httpClient
        .execute(
          HttpClientRequest.get(target.href).pipe(
            HttpClientRequest.setHeaders({
              ...headers,
              "accept-encoding": "identity",
              "user-agent": "t3code",
              ...(authorization === null ? {} : { authorization }),
            }),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
      if (response.status === 304 || response.status < 300 || response.status >= 400) {
        return response;
      }
      const location = response.headers.location;
      if (!location || hop >= MAX_REDIRECTS) return null;
      target = URL.parse(location, target.href);
    }
    return null;
  });

  // A Markdown body can name any host. Only public gitlab.com is read anonymously; a
  // self-hosted instance must have a login, the same one T3 needs to read its issues. The token
  // never goes over plain HTTP.
  const access = Effect.fnUntraced(function* (source: URL) {
    const host = source.host.toLowerCase();
    const token =
      source.protocol === "https:"
        ? yield* credential(host).pipe(Effect.orElseSucceed(() => null))
        : null;
    if (token === null && source.hostname.toLowerCase() !== PUBLIC_HOST) return null;
    return { host, token };
  });

  return {
    // Signing a URL this cannot serve fails, so clients load the original URL directly.
    canFetchMedia: Effect.fn("GitLabMediaFetch.canFetchMedia")(function* (url: string) {
      const source = URL.parse(url);
      return source !== null && (yield* access(source)) !== null;
    }),
    fetchMedia: Effect.fn("GitLabMediaFetch.fetchMedia")(function* (
      request: SourceControlMediaRequest,
    ) {
      const source = URL.parse(request.url);
      if (source === null) return null;
      const apiUrl = gitLabMediaApiUrl(source);
      if (apiUrl === null) return null;
      const allowed = yield* access(source);
      if (allowed === null) return null;
      const response = yield* fetchFollowingRedirects(
        apiUrl,
        request.headers,
        allowed.token,
        allowed.host,
      );
      if (response !== null && response.status === 401) tokens.delete(allowed.host);
      return response;
    }),
  };
});
