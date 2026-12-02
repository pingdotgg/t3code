const { readFileSync, writeFileSync } = require("node:fs");

const PUBLIC_VARS = new Set([
  "OPENCONNECT_RELAY_ORIGIN",
  "OPENCONNECT_ENV_DOMAIN",
  "OPENCONNECT_APP_ORIGINS",
  "OPENCONNECT_WEB_REDIRECT_URIS",
  "OPENCONNECT_APPLE_APP_IDS",
  "OPENCONNECT_RP_ID",
  "OPENCONNECT_RP_NAME",
  "OPENCONNECT_SIGNUP_MODE",
  "OPENCONNECT_TRANSPORT_MODE",
  "OPENCONNECT_RELEASE_VERSION",
]);

function validateProductionConfig(config, env, version) {
  if (
    !/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "") ||
    config.account_id !== env.CLOUDFLARE_ACCOUNT_ID ||
    !env.OPENCONNECT_WORKER_NAME ||
    config.name !== env.OPENCONNECT_WORKER_NAME
  ) {
    throw new Error("Production account or Worker does not match the protected target.");
  }
  if (
    config.main !== "src/worker.ts" ||
    config.build ||
    config.no_bundle ||
    config.workers_dev !== false ||
    config.preview_urls !== false ||
    config.env
  ) {
    throw new Error("Expected a bundled top-level production Worker without preview URLs.");
  }
  const [db] = config.d1_databases ?? [];
  if (
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(env.OPENCONNECT_D1_DATABASE_ID ?? "") ||
    config.d1_databases?.length !== 1 ||
    db?.binding !== "INDEX_DB" ||
    db.database_id !== env.OPENCONNECT_D1_DATABASE_ID ||
    !db.database_name ||
    db.migrations_dir !== "migrations/d1"
  ) {
    throw new Error("INDEX_DB does not match the protected production database.");
  }
  if (!config.vars || Object.keys(config.vars).some((key) => !PUBLIC_VARS.has(key))) {
    throw new Error(
      "Use Cloudflare Worker secrets for credentials and keep only public relay settings in vars.",
    );
  }
  const relayOrigin = env.OPENCONNECT_RELAY_ORIGIN;
  const relay = URL.parse(relayOrigin ?? "");
  const envDomain = config.vars.OPENCONNECT_ENV_DOMAIN;
  if (
    !relay ||
    relay.protocol !== "https:" ||
    relay.origin !== relayOrigin ||
    config.vars.OPENCONNECT_RELAY_ORIGIN !== relayOrigin ||
    typeof envDomain !== "string" ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(envDomain) ||
    relay.hostname.endsWith(".example.com") ||
    relay.hostname === "example.com" ||
    envDomain.endsWith(".example.com") ||
    envDomain === "example.com"
  ) {
    throw new Error("Configure real production relay and environment domains.");
  }
  const routes = new Set(
    (config.routes ?? []).map((route) => (typeof route === "string" ? route : route.pattern)),
  );
  if (
    config.routes?.length !== 2 ||
    !(routes.has(relay.hostname + "/*") || routes.has(relay.hostname)) ||
    !routes.has("*." + envDomain + "/*")
  ) {
    throw new Error("Production routes must match the relay and wildcard environment domains.");
  }
  const bindings = config.durable_objects?.bindings ?? [];
  for (const [name, className] of [
    ["USER_VAULT", "UserVaultDO"],
    ["ENV_EDGE", "EnvironmentEdgeDO"],
  ]) {
    const binding = bindings.find((candidate) => candidate.name === name);
    if (binding?.class_name !== className || binding.script_name || binding.environment) {
      throw new Error("Production Durable Object bindings must resolve to this Worker.");
    }
  }
  const namespaces = new Set();
  for (const name of ["AUTH_RATE_LIMITER", "TOKEN_RATE_LIMITER"]) {
    const limit = config.ratelimits?.find((candidate) => candidate.name === name);
    const namespace = limit?.namespace_id;
    if (
      typeof namespace !== "string" ||
      !/^[1-9][0-9]*$/.test(namespace) ||
      !Number.isInteger(limit.simple?.limit) ||
      limit.simple.limit <= 0 ||
      ![10, 60].includes(limit.simple.period)
    ) {
      throw new Error("Configure both production rate-limit bindings.");
    }
    namespaces.add(namespace);
  }
  if (namespaces.size !== 2) {
    throw new Error("Configure distinct production Auth and Token rate-limit namespaces.");
  }
  return { ...config, vars: { ...config.vars, OPENCONNECT_RELEASE_VERSION: version } };
}

if (require.main === module) {
  try {
    const config = JSON.parse(process.env.OPENCONNECT_WRANGLER_CONFIG_JSON ?? "");
    const { version } = JSON.parse(readFileSync("apps/server/package.json", "utf8"));
    const validated = validateProductionConfig(config, process.env, version);
    writeFileSync("infra/openconnect/wrangler.local.jsonc", JSON.stringify(validated), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    // JSON parser errors can quote parts of the private input.
    console.error(
      error instanceof SyntaxError || error instanceof TypeError
        ? "Production Wrangler configuration must be valid JSON with the expected structure."
        : error.message,
    );
    process.exitCode = 1;
  }
}

module.exports = { validateProductionConfig };
