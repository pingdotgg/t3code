// Release preflights run inside actions/github-script before `vp install`, so every module in
// scripts/release may import only node:* built-ins and relative files that Node can type-strip.
export type Environment = Readonly<Record<string, string | undefined>>;

/** The parts of github-script's `core` the preflights use. */
export interface ActionsCore {
  setOutput(name: string, value: string | boolean): void;
  notice(message: string): void;
}
