/** Says MALLOC_ARENA_MAX is T3's own default, which the server keeps from its own children. */
export const MALLOC_ARENA_DEFAULT_ENV = "T3_MALLOC_ARENA_DEFAULT";
// glibc gives threads their own malloc arenas, up to eight per CPU, and rarely returns freed
// arena memory; the file index runs a thread per two CPUs. glibc reads the cap only at process
// start, so whatever starts the server sets it: the service launcher, the desktop app, or the
// server's own entry point when it is started directly.
/** Empty when the cap does not apply or the environment already sets one. */
export function serverArenaEnvironment(
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  return platform !== "linux" || environment.MALLOC_ARENA_MAX !== undefined
    ? {}
    : { MALLOC_ARENA_MAX: "8", [MALLOC_ARENA_DEFAULT_ENV]: "1" };
}
