export function configureLinuxArchives(env: NodeJS.ProcessEnv, target: string): void {
  // fpm uses system xz through tar; threading cuts compression time on many-core runners.
  env.XZ_DEFAULTS = "-T0";
  // AppImage release builds also produce a deb. Give fpm a stable archive order.
  if (target === "AppImage" || target === "deb") {
    env.TAR_OPTIONS = [env.TAR_OPTIONS, "--sort=name"].filter(Boolean).join(" ");
  }
}
