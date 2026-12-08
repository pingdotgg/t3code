import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const ContainerPathMapRule = Schema.Struct({ from: Schema.String, to: Schema.String });
export type ContainerPathMapRule = typeof ContainerPathMapRule.Type;

export const ContainerPathMap = Schema.Struct({ rules: Schema.Array(ContainerPathMapRule) });
export type ContainerPathMap = typeof ContainerPathMap.Type;

export class ContainerPathMapReadError extends Schema.TaggedError<ContainerPathMapReadError>()(
  "ContainerPathMapReadError",
  { file: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read the path map '${this.file}'. It must be JSON shaped like { "rules": [ { "from": "...", "to": "..." } ] }.`;
  }
}

export class ContainerPathMapInvalidError extends Schema.TaggedError<ContainerPathMapInvalidError>()(
  "ContainerPathMapInvalidError",
  { file: Schema.String, problems: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The path map '${this.file}' is invalid:\n${this.problems.map((problem) => `  - ${problem}`).join("\n")}`;
  }
}

export const ContainerMigrationGuardRole = Schema.Literals([
  "snapshot",
  "mac",
  "plan-out",
  "out",
  "attachments-out",
  "staging",
  "worktree-target",
  "db",
  "report",
  "backup",
]);
export type ContainerMigrationGuardRole = typeof ContainerMigrationGuardRole.Type;

export class ContainerMigrationSharedHomeError extends Schema.TaggedError<ContainerMigrationSharedHomeError>()(
  "ContainerMigrationSharedHomeError",
  { role: ContainerMigrationGuardRole, path: Schema.String },
) {
  override get message(): string {
    return `Refusing ${this.role} '${this.path}': it is inside ~/.t3, the live T3 install. Use a path outside it; pass a snapshot copy, never the live database.`;
  }
}

export const isUnder = (candidate: string, prefix: string): boolean =>
  candidate === prefix || candidate.startsWith(`${prefix}/`);

export const isInside = (path: Path.Path, parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

export const describeRule = (rule: ContainerPathMapRule) => `rule ${rule.from} -> ${rule.to}`;

// An identity rule marks a folder mounted at the same path on the Mac and in the container.
export const isIdentityRule = (rule: ContainerPathMapRule) => rule.from === rule.to;

const absolutePosixProblem = (value: string): string | undefined => {
  if (!value.startsWith("/")) return "is not an absolute path";
  if (value === "/") return "must not be '/'";
  if (value.endsWith("/")) return "has a trailing '/'";
  const segments = value.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "has an empty, '.' or '..' segment";
  }
  return undefined;
};

export const validateContainerPathMap = (
  rules: ReadonlyArray<ContainerPathMapRule>,
): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  if (rules.length === 0) problems.push("the map has no rules");

  const wellFormed: Array<ContainerPathMapRule> = [];
  for (const rule of rules) {
    let valid = true;
    for (const side of ["from", "to"] as const) {
      const problem = absolutePosixProblem(rule[side]);
      if (problem !== undefined) {
        problems.push(`${describeRule(rule)}: '${side}' ${problem}`);
        valid = false;
      }
    }
    if (valid) wellFormed.push(rule);
  }

  const seenFrom = new Set<string>();
  for (const rule of wellFormed) {
    if (seenFrom.has(rule.from)) {
      problems.push(`${describeRule(rule)}: another rule already maps from '${rule.from}'`);
    }
    seenFrom.add(rule.from);
  }

  // A rewritten path that another rule can match again would be rewritten twice. Identity rules
  // never rewrite, so they can neither feed nor be fed by another rule.
  const rewriting = wellFormed.filter((rule) => !isIdentityRule(rule));
  for (const rule of rewriting) {
    for (const other of rewriting) {
      if (isUnder(rule.to, other.from)) {
        problems.push(
          `${describeRule(rule)}: 'to' lies under the 'from' of ${describeRule(other)}, so one rewrite could feed another`,
        );
      } else if (isUnder(other.from, rule.to)) {
        problems.push(
          `${describeRule(rule)}: 'to' is a parent of the 'from' of ${describeRule(other)}, so one rewrite could feed another`,
        );
      }
    }
  }
  for (const identity of wellFormed.filter(isIdentityRule)) {
    const shadowing = rewriting.find((other) => isUnder(identity.from, other.from));
    if (shadowing !== undefined) {
      problems.push(
        `${describeRule(identity)}: the path lies under the 'from' of ${describeRule(shadowing)}, which rewrites it, so this rule has no effect`,
      );
    }
  }
  return problems;
};

export const rewriteContainerPath = (
  rules: ReadonlyArray<ContainerPathMapRule>,
  value: string,
): { readonly rule: ContainerPathMapRule; readonly rewritten: string } | undefined => {
  let best: ContainerPathMapRule | undefined;
  for (const rule of rules) {
    if (
      !isIdentityRule(rule) &&
      isUnder(value, rule.from) &&
      (best === undefined || rule.from.length > best.from.length)
    ) {
      best = rule;
    }
  }
  return best === undefined
    ? undefined
    : { rule: best, rewritten: best.to + value.slice(best.from.length) };
};

// A stored value already under a 'to' is a Mac path, so it is matched and kept as it is.
export const mapStoredPath = (rules: ReadonlyArray<ContainerPathMapRule>, value: string) => {
  const hit = rewriteContainerPath(rules, value);
  if (hit !== undefined) return hit;
  let best: ContainerPathMapRule | undefined;
  for (const rule of rules) {
    if (isUnder(value, rule.to) && (best === undefined || rule.to.length > best.to.length)) {
      best = rule;
    }
  }
  return best === undefined ? undefined : { rule: best, rewritten: value };
};

const decodeContainerPathMap = Schema.decodeEffect(Schema.fromJsonString(ContainerPathMap));

export const loadContainerPathMap = Effect.fn("loadContainerPathMap")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const map = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeContainerPathMap),
    Effect.mapError((cause) => new ContainerPathMapReadError({ file, cause })),
  );
  const problems = validateContainerPathMap(map.rules);
  if (problems.length > 0) {
    return yield* new ContainerPathMapInvalidError({ file, problems });
  }
  return map.rules;
});

// A symlinked ancestor can lead somewhere else even when the target does not exist yet, so this
// resolves the nearest existing ancestor and appends the missing segments.
export const resolveThroughSymlinks = Effect.fn("resolveThroughSymlinks")(function* (
  candidate: string,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.realPath(candidate).pipe(
    Effect.catch(() => {
      const parent = path.dirname(candidate);
      return parent === candidate
        ? Effect.succeed(candidate)
        : Effect.map(resolveThroughSymlinks(parent), (real) =>
            path.join(real, path.basename(candidate)),
          );
    }),
  );
});

export const ensureOutsideSharedHome = Effect.fn("ensureOutsideSharedHome")(function* (
  target: string,
  options: {
    readonly role: ContainerMigrationGuardRole;
    readonly sharedHome?: string | undefined;
  },
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;

  const comparable = (resolved: string) =>
    platform === "linux" ? resolved : resolved.toLowerCase();

  const sharedHome = yield* resolveThroughSymlinks(
    path.resolve(options.sharedHome ?? path.join(home, ".t3")),
  );
  const resolvedTarget = yield* resolveThroughSymlinks(path.resolve(target));
  if (isInside(path, comparable(sharedHome), comparable(resolvedTarget))) {
    return yield* new ContainerMigrationSharedHomeError({
      role: options.role,
      path: resolvedTarget,
    });
  }
});
