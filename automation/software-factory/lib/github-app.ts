// GitHub access as the truly-free-software-factory GitHub App: a short JWT signed with the app's
// private key buys a 1-hour installation token. node:crypto only, no dependency.
// Without SOFTWARE_FACTORY_GITHUB_APP_ID and SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE the factory uses
// whatever `gh` is already signed in as (so a rehearsal can run before the app exists).
// oxlint-disable-next-line effecttsgo/node-builtin-import -- RS256 signing, which Effect's crypto does not offer.
import * as NodeCrypto from "node:crypto";

import type { Fetch } from "./mcp.ts";

export interface AppSettings {
  readonly appId: string;
  readonly keyFile: string;
  /** SOFTWARE_FACTORY_GITHUB_INSTALLATION_ID; looked up from the repository when unset. */
  readonly installationId: string | null;
}

export const appSettings = (
  env: Readonly<Record<string, string | undefined>>,
): AppSettings | null => {
  const appId = env["SOFTWARE_FACTORY_GITHUB_APP_ID"]?.trim();
  const keyFile = env["SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE"]?.trim();
  if (!appId || !keyFile) return null;
  return {
    appId,
    keyFile,
    installationId: env["SOFTWARE_FACTORY_GITHUB_INSTALLATION_ID"]?.trim() || null,
  };
};

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** The app's JWT: issued a minute early for clock drift, valid for 9 minutes (GitHub allows 10). */
export const appJwt = (appId: string, privateKeyPem: string, nowSeconds: number) => {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId }),
  );
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), privateKeyPem);
  return `${header}.${payload}.${base64url(signature)}`;
};

const api = async (fetch: Fetch, path: string, jwt: string, method: string) => {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${jwt}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "software-factory",
    },
  });
  const body = await response.text();
  if (!response.ok)
    throw new Error(`GitHub answered HTTP ${response.status} to ${method} ${path}.`);
  return JSON.parse(body) as Record<string, unknown>;
};

/** A fresh installation token for the app on `repository` (`owner/name`). */
export const installationToken = async (input: {
  readonly settings: AppSettings;
  readonly privateKeyPem: string;
  readonly repository: string;
  readonly nowSeconds: number;
  readonly fetch: Fetch;
}) => {
  const jwt = appJwt(input.settings.appId, input.privateKeyPem, input.nowSeconds);
  const installation =
    input.settings.installationId ??
    String((await api(input.fetch, `/repos/${input.repository}/installation`, jwt, "GET"))["id"]);
  const minted = await api(
    input.fetch,
    `/app/installations/${installation}/access_tokens`,
    jwt,
    "POST",
  );
  if (typeof minted["token"] !== "string")
    throw new Error("GitHub returned no installation token.");
  return minted["token"];
};
