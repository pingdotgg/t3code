// oxlint-disable effecttsgo/node-builtin-import -- The build plugin reads the installed dependency tree from disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type { RsbuildPlugin } from "@rslib/core";

type Manifest = {
  readonly version: string;
  readonly license?: string;
  readonly dependencies?: Record<string, string>;
};

/**
 * Emits THIRD-PARTY-LICENSES.txt into the build output from the runtime
 * dependency closure that actually gets bundled. Upstream packages keep their
 * MIT notice only in a LICENSE file the bundler never sees, so the artifact
 * has to carry it.
 */
export function pluginThirdPartyLicenses(): RsbuildPlugin {
  return {
    name: "pr-lens:third-party-licenses",
    setup(api) {
      api.onAfterBuild(({ environments }) => {
        const root = process.cwd();
        const require = NodeModule.createRequire(NodePath.join(root, "package.json"));
        const pkg = JSON.parse(
          NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"),
        ) as Manifest;
        const bundled = Object.keys(pkg.dependencies ?? {});
        const packages = new Map<string, { readonly dir: string } & Manifest>();
        const visit = (name: string, fromDir: string): void => {
          if (packages.has(name)) return;
          const manifestPath = require.resolve(`${name}/package.json`, { paths: [fromDir] });
          const dir = NodePath.dirname(manifestPath);
          const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as Manifest;
          packages.set(name, { dir, ...manifest });
          for (const dependency of Object.keys(manifest.dependencies ?? {})) visit(dependency, dir);
        };
        for (const dependency of bundled) visit(dependency, root);

        const sections = [...packages]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, { dir, version, license }]) => {
            const notice = NodeFS.readdirSync(dir).find((entry) =>
              /^licen[cs]e(\.txt|\.md)?$/i.test(entry),
            );
            const text = notice
              ? NodeFS.readFileSync(NodePath.join(dir, notice), "utf8").trimEnd()
              : "";
            return [
              `${name}@${version}`,
              `License: ${license ?? "UNKNOWN"}`,
              "",
              text || "No license text was published with this package.",
              "",
              "-".repeat(78),
              "",
            ].join("\n");
          });

        for (const environment of Object.values(environments)) {
          NodeFS.writeFileSync(
            NodePath.resolve(environment.distPath, "THIRD-PARTY-LICENSES.txt"),
            [
              "Third-party notices for @t3tools/plugin-pr-lens",
              "",
              "This artifact bundles the packages listed below. Each license text is",
              "reproduced as the package published it.",
              "",
              "-".repeat(78),
              "",
              ...sections,
            ].join("\n"),
          );
        }
      });
    },
  };
}
