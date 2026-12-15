// Nitrogen generates #nitro/<Name> runtime shims during `prepare:native`;
// each .nitro.ts spec provides its own `export declare class` types.
declare module "#nitro/*" {}

// Rolldown turns a `require` of an ES module into a lazy init, so screens load on first render.
declare function require(id: string): unknown;
