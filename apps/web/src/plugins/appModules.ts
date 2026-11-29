// One lazy chunk behind host.modules.load. A lazy glob instead makes every module its own dynamic
// entry, which splits ~190 chunks out of the startup graph. Keep in sync with MODULE_ROOTS in
// scripts/plugin-catalog.ts, which writes the id list (appModuleIds.json) the host reads eagerly.
const modules = import.meta.glob<Record<string, unknown>>(
  [
    "../{state,hooks}/**/*.ts",
    "../../../../packages/client-runtime/src/state/*.ts",
    // Most of @t3tools/shared is server-only, so only browser-safe helpers plugins ask for.
    "../../../../packages/shared/src/{Array,String,Struct,fileLinks,keybindings,model,path,projectScripts,searchRanking,semver,terminalLabels,threadLinks,toolActivity,usageFormat,usageLimits,usageMerge}.ts",
    "!../**/*.test.ts",
    "!../**/testUtils/**",
    "!../../../../packages/client-runtime/src/state/*.test.ts",
  ],
  { eager: true },
);

const moduleId = (path: string) =>
  path
    .replace(/^(\.\.\/){4}packages\/shared\/src\//, "@t3tools/shared/")
    .replace(/^(\.\.\/){4}packages\/client-runtime\/src\//, "@t3tools/client-runtime/")
    .replace(/^\.\.\//, "")
    .replace(/\.ts$/, "");

export const appModules: ReadonlyMap<string, Record<string, unknown>> = new Map(
  Object.entries(modules).map(([path, module]) => [moduleId(path), module]),
);
