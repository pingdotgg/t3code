import { rspack, type RequestHandler, type RsbuildPlugin, type Rspack } from "@rsbuild/core";

import { generateThirdPartyLicenseManifest } from "../../../scripts/lib/third-party-licenses";

const FILE_NAME = "third-party-licenses.json";

const options = {
  bundleName: "web",
  configFile: new URL("../../../third-party-licenses.config.json", import.meta.url),
  packageManifests: [
    { bundle: "web", path: new URL("../package.json", import.meta.url) },
    { bundle: "server", path: new URL("../../server/package.json", import.meta.url) },
    { bundle: "desktop", path: new URL("../../desktop/package.json", import.meta.url) },
  ],
};

function collectResources(modules: Iterable<Rspack.Module>, into: Set<string>) {
  for (const module of modules) {
    if (module instanceof rspack.ConcatenatedModule) collectResources(module.modules, into);
    else if (module instanceof rspack.NormalModule) into.add(module.resource);
  }
}

export function pluginThirdPartyLicenses(): RsbuildPlugin {
  return {
    name: "t3code:third-party-licenses",
    setup(api) {
      if (api.context.action !== "build") return;
      api.processAssets({ stage: "additional" }, async ({ compilation, sources }) => {
        if (compilation.compiler.isChild()) return;
        const bundledModuleIds = new Set<string>();
        collectResources(compilation.modules, bundledModuleIds);
        const manifest = await generateThirdPartyLicenseManifest({
          ...options,
          bundledModuleIds: [...bundledModuleIds],
        });
        compilation.emitAsset(FILE_NAME, new sources.RawSource(`${JSON.stringify(manifest)}\n`));
      });
    },
  };
}

// The dev server never emits the build's manifest, so it answers the same URL on demand.
export function thirdPartyLicensesMiddleware(): RequestHandler {
  let licenses: Promise<string> | undefined;
  return (req, res, next) => {
    if (req.url?.split("?", 1)[0] !== `/${FILE_NAME}`) return next();
    licenses ??= generateThirdPartyLicenseManifest(options).then(
      (manifest) => `${JSON.stringify(manifest)}\n`,
    );
    licenses.then(
      (body) => {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(body);
      },
      (error: unknown) => {
        licenses = undefined;
        next(error instanceof Error ? error : new Error(String(error)));
      },
    );
  };
}
