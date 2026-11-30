// @effect-diagnostics nodeBuiltinImport:off - Knip loads preprocessors as plain Node modules.
import * as NodePath from "node:path";
import type { Preprocessor } from "knip";

import dropSchemas from "./knip-schemas.ts";

// knip:check reports files and dependencies everywhere, but unused exports only
// in these workspaces. One knip run builds the module graph once for both.
const EXPORT_WORKSPACES = [
  "apps/server",
  "apps/desktop",
  "apps/web",
  "packages/client-runtime",
  "packages/contracts",
  "packages/effect-acp",
  "packages/effect-codex-app-server",
  "packages/shared",
  "packages/ssh",
  "packages/tailscale",
  "packages/provider-core",
  "packages/provider-acp",
  "packages/provider-acp-registry",
  "packages/provider-testing",
  "packages/provider-pi",
  "packages/provider-muse",
  "packages/provider-opencode",
  "packages/provider-cursor",
  "packages/provider-fx",
  "packages/provider-grok",
  "packages/provider-kiro",
  "packages/secret-provider-core",
  "packages/secret-provider-definitions",
  "packages/secret-provider-onepassword",
  "packages/source-control-core",
  "packages/source-control-cursor-origin",
  "packages/source-control-definitions",
  "packages/source-control-azure-devops",
  "packages/source-control-bitbucket",
  "packages/source-control-forgejo",
  "packages/source-control-gitcafe",
  "packages/source-control-github",
  "packages/source-control-gitlab",
  "packages/source-control-tanstack-source",
  "packages/source-control-testing",
];

const EXPORT_CATEGORIES = [
  "exports",
  "nsExports",
  "types",
  "nsTypes",
  "enumMembers",
  "namespaceMembers",
  "duplicates",
] as const;

const preprocess = (options: Parameters<Preprocessor>[0]) => {
  for (const category of EXPORT_CATEGORIES) {
    for (const [filePath, issues] of Object.entries(options.issues[category])) {
      const relative = NodePath.relative(options.cwd, NodePath.resolve(options.cwd, filePath))
        .split(NodePath.sep)
        .join("/");
      if (EXPORT_WORKSPACES.some((dir) => relative.startsWith(`${dir}/`))) continue;
      options.counters[category] -= Object.keys(issues).length;
      delete options.issues[category][filePath];
    }
  }
  return dropSchemas(options);
};

export default preprocess;
