// Nitrogen generates #nitro/<Name> runtime shims during `prepare:native`;
// each .nitro.ts spec provides its own `export declare class` types.
declare module "#nitro/*" {}
