#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off - Standalone operational script.
// Applies Plana's Clerk settings on top of upstream's (docs/operations/06_plana-clerk.md).
// Dry run unless `--apply`. Uses `clerk auth login` with CLERK_APP_ID, or else the instance's
// CLERK_SECRET_KEY, which can't set the sign-up mode. `--webhook-url` points the relay's webhook
// at that URL; `--webhook-secret-out` writes its signing secret as a .env line.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

// Pinned so a re-run sends the same requests.
const CLERK_CLI = "clerk@4.6.0";

const { values: flags } = NodeUtil.parseArgs({
  options: {
    apply: { type: "boolean", default: false },
    customer: { type: "string", multiple: true, default: [] },
    "webhook-url": { type: "string" },
    "webhook-secret-out": { type: "string" },
  },
});
const apply = flags.apply;
const appId = process.env.CLERK_APP_ID?.trim() || null;
const instance = process.env.CLERK_INSTANCE?.trim() || "dev";
const templateName = process.env.T3CODE_CLERK_JWT_TEMPLATE?.trim() || "t3-relay";
const audience = process.env.CLERK_JWT_AUDIENCE?.trim() || "t3-code-relay";
if (appId === null && !process.env.CLERK_SECRET_KEY) {
  throw new Error("Set CLERK_APP_ID (after `clerk auth login`) or CLERK_SECRET_KEY.");
}
const customers = flags.customer.map((entry) => {
  const match = /^([a-z0-9-]+)=(.+)$/.exec(entry);
  if (!match) throw new Error(`--customer takes slug=Name, got "${entry}".`);
  return { slug: match[1]!, name: match[2]! };
});

const clerk = (args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync(
    "npx",
    [
      "--yes",
      CLERK_CLI,
      ...args,
      ...(appId ? ["--app", appId, "--instance", instance] : []),
      "--mode",
      "agent",
    ],
    // `clerk api` reads a request body from an open stdin, so it gets none.
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );

const writeFlag = apply ? "--yes" : "--dry-run";
const write = (method: "POST" | "PATCH", endpoint: string, body: unknown): string => {
  console.log(`${apply ? "" : "[dry run] "}${method} ${endpoint}`);
  return clerk(["api", endpoint, "-X", method, "-d", JSON.stringify(body), writeFlag]);
};

// Backend API lists come back either bare or as `{ data }`, depending on the endpoint.
const list = <A>(stdout: string): ReadonlyArray<A> => {
  const parsed = JSON.parse(stdout) as ReadonlyArray<A> | { readonly data: ReadonlyArray<A> };
  return Array.isArray(parsed) ? parsed : (parsed as { readonly data: ReadonlyArray<A> }).data;
};

console.log(
  `${appId ? `Clerk app ${appId}, instance ${instance}` : "The Clerk instance of CLERK_SECRET_KEY"}${apply ? "" : " (dry run)"}`,
);

// 1. Instance settings. The Backend API has no route for sign-up mode, so a secret key patches
// only the organization settings.
const configFile = NodePath.join(import.meta.dirname, "../clerk/instance-config.json");
const configInput = appId
  ? ["--file", configFile]
  : [
      "--json",
      JSON.stringify({
        organization_settings: JSON.parse(NodeFS.readFileSync(configFile, "utf8"))
          .organization_settings,
      }),
    ];
if (!appId) console.log("Sign-up mode is not set with a secret key; check it is Restricted.");
console.log(clerk(["config", "patch", ...configInput, writeFlag]).trim());

// 2. The relay JWT template also carries the active organization, which the policy service
// requires to be `org:admin` for the organization in the URL.
const claims = { aud: audience, org_id: "{{org.id}}", org_role: "{{org.role}}" };
const template = list<{ id: string; name: string; claims: Record<string, unknown> }>(
  clerk(["api", "/jwt_templates"]),
).find((candidate) => candidate.name === templateName);
if (template === undefined) {
  write("POST", "/jwt_templates", { name: templateName, claims });
} else if (Object.entries(claims).some(([key, value]) => template.claims[key] !== value)) {
  // Claims added in the dashboard stay.
  write("PATCH", `/jwt_templates/${template.id}`, {
    name: templateName,
    claims: { ...template.claims, ...claims },
  });
} else {
  console.log(`JWT template "${templateName}" is up to date.`);
}

// 3. One organization per customer. Its id (`org_…`) is the policy service's orgId.
for (const customer of customers) {
  let listed = "[]";
  try {
    listed = clerk(["api", `/organizations?query=${encodeURIComponent(customer.slug)}`]);
  } catch (error) {
    // A dry run has not turned organizations on yet, so Clerk may refuse the lookup.
    if (apply) throw error;
  }
  const existing = list<{ id: string; slug: string | null }>(listed).find(
    (organization) => organization.slug === customer.slug,
  );
  if (existing) {
    console.log(`Organization "${customer.slug}" exists: ${existing.id}`);
    continue;
  }
  const output = write("POST", "/organizations", customer);
  if (apply) {
    console.log(
      `Organization "${customer.slug}" created: ${(JSON.parse(output) as { id: string }).id}`,
    );
  }
}

// 4. The relay's webhook: account deletion, and a new account's sandbox on `user.created`.
// Clerk's API only makes the Svix app and a portal login, whose token manages the endpoints.
const webhookUrl = flags["webhook-url"];
if (webhookUrl !== undefined) {
  const events = ["user.created", "user.deleted"];
  const portalUrl = (): string =>
    (
      JSON.parse(clerk(["api", "/webhooks/svix_url", "-X", "POST", "--yes"])) as {
        svix_url: string;
      }
    ).svix_url;
  let login: string;
  try {
    login = portalUrl();
  } catch (error) {
    if (!apply) throw error;
    clerk(["api", "/webhooks/svix", "-X", "POST", "--yes"]);
    login = portalUrl();
  }
  const key = JSON.parse(
    Buffer.from(new URL(login).hash.replace(/^#key=/, ""), "base64").toString(),
  ) as { appId: string; oneTimeToken: string; region: string };
  const svixApi = `https://api.${key.region}.svix.com/api/v1`;
  const svix = async <A>(method: string, path: string, body?: unknown): Promise<A> => {
    const response = await fetch(`${svixApi}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`Svix ${method} ${path}: ${response.status}`);
    return (await response.json()) as A;
  };
  let token = key.oneTimeToken;
  token = (await svix<{ token: string }>("POST", "/auth/one-time-token", { oneTimeToken: token }))
    .token;
  type Endpoint = { id: string; url: string; filterTypes?: ReadonlyArray<string> | null };
  const endpoints = await svix<{ data: ReadonlyArray<Endpoint> }>(
    "GET",
    `/app/${key.appId}/endpoint`,
  );
  let endpoint = endpoints.data.find((candidate) => candidate.url === webhookUrl);
  // An endpoint with no filter already receives every event; a filter would narrow it.
  const unfiltered = endpoint !== undefined && !endpoint.filterTypes?.length;
  const filterTypes = [...new Set([...(endpoint?.filterTypes ?? []), ...events])];
  if (endpoint === undefined) {
    console.log(`${apply ? "" : "[dry run] "}Svix: add the webhook ${webhookUrl} (${events})`);
    if (apply) {
      endpoint = await svix<Endpoint>("POST", `/app/${key.appId}/endpoint`, {
        url: webhookUrl,
        filterTypes,
        description: "T3 relay",
      });
    }
  } else if (!unfiltered && filterTypes.length !== (endpoint.filterTypes ?? []).length) {
    console.log(`${apply ? "" : "[dry run] "}Svix: subscribe ${webhookUrl} to ${events}`);
    if (apply) {
      await svix("PATCH", `/app/${key.appId}/endpoint/${endpoint.id}`, { filterTypes });
    }
  } else {
    console.log(`Webhook ${webhookUrl} is up to date.`);
  }
  const secretOut = flags["webhook-secret-out"];
  if (apply && endpoint !== undefined && secretOut !== undefined) {
    const { key: secret } = await svix<{ key: string }>(
      "GET",
      `/app/${key.appId}/endpoint/${endpoint.id}/secret`,
    );
    NodeFS.writeFileSync(secretOut, `CLERK_WEBHOOK_SIGNING_SECRET=${secret}\n`, { mode: 0o600 });
    NodeFS.chmodSync(secretOut, 0o600);
    console.log(`Wrote the webhook's signing secret to ${secretOut}.`);
  }
}
