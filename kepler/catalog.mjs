import { check, digest } from "./study.mjs";

function reason(p) {
  if (!p.enabled || p.status === "disabled") return "Disabled";
  if (!p.installed) return "Install needed";
  if (p.auth === "unauthenticated") return "Sign in needed";
  if (!p.available || p.status === "error") return "Unavailable";
  if (!p.supervised) return "Supervised mode unavailable";
  if (p.status !== "ready" && p.status !== "warning") return "Status unknown";
  return "";
}

export function catalog(report) {
  check(Array.isArray(report?.providers), "The host did not report providers.");
  return report.providers.map((p) => {
    const models = p.models.map(({ slug, name, blocked }) => ({ slug, name, blocked }));
    const custom = p.incomplete || models.every((m) => m.slug === "default");
    const routing = [p.instanceId, p.driver, p.auth, p.endpoint, p.status, custom, models];
    return {
      instanceId: p.instanceId,
      driver: p.driver,
      auth: p.auth,
      endpoint: p.endpoint,
      checkedAt: p.checkedAt,
      blocked: reason(p),
      warning: p.status === "warning",
      models,
      custom,
      limits: p.limits,
      revision: digest(JSON.stringify(routing)),
    };
  });
}

// Re-read the catalog after consent. Never replace a missing destination with a default.
export function checkRoutes(run, requested, providers) {
  for (const [i, route] of run.routes.entries()) {
    const provider = providers.find((p) => p.instanceId === route.instanceId);
    check(provider && !provider.blocked, "Provider unavailable. Reload the provider list.");
    check(
      provider.revision === requested[i].revision,
      "Provider details changed. Reload the provider list and preview again.",
    );
    const choice = provider.models.find((m) => m.slug === route.model);
    check(
      choice ? !choice.blocked : provider.custom,
      "Model unavailable. Check the provider's model list.",
    );
  }
}

export function assignments(study) {
  return study.runs.reduce((count, run) => count + (run.routes?.length || 0), 0);
}

export function setLimit(study, limit) {
  check(
    limit === null || (Number.isSafeInteger(limit) && limit >= 0 && limit <= 10000),
    "Use a whole number between 0 and 10,000, or leave the limit blank.",
  );
  study.assignmentLimit = limit;
}

export function checkLimit(study, run) {
  check(
    study.assignmentLimit == null ||
      assignments(study) + run.routes.length <= study.assignmentLimit,
    "This run exceeds the study assignment limit. Check the limit in Agents.",
  );
}
