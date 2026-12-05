export function mobileBuildLabel(
  extra:
    | {
        readonly mtalkBuild?: { readonly commit?: string | null; readonly builtAt?: string | null };
      }
    | undefined,
  development: boolean,
) {
  const commit = development ? null : extra?.mtalkBuild?.commit;
  return {
    commit: commit ? commit.slice(0, 12) : "dev",
    builtAt: commit ? (extra?.mtalkBuild?.builtAt ?? null) : null,
  };
}

export function mobileVersionWithCommit(version: string | undefined, commit: string) {
  return `${version ?? "0.0.0"} (${commit})`;
}
