export const CGROUP_ROOT = "/sys/fs/cgroup";

export const unescapeMountField = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

/**
 * Where `/proc/self/mountinfo` mounts cgroup v2. systemd's hybrid layout keeps the v1 controllers
 * under `/sys/fs/cgroup` and mounts v2 at `/sys/fs/cgroup/unified`.
 */
export function cgroup2MountPoint(mountInfo: string): string {
  const mounts = [...mountInfo.matchAll(/^(?:\S+ ){4}(\S+) .* - cgroup2 /gm)].map((match) =>
    unescapeMountField(match[1]!),
  );
  return mounts.includes(CGROUP_ROOT) ? CGROUP_ROOT : (mounts[0] ?? CGROUP_ROOT);
}
