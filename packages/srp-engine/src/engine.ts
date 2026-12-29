// SRP generator engine, unofficial fork addition. SRP (Smart Repository
// Protocol) created by Marcus Frossard Teixeira; specification CC BY 4.0,
// schemas/validator Apache-2.0. Deterministic and read-only until apply
// is called with explicit human approval; never executes target code.
// oxlint-disable effecttsgo/node-builtin-import -- synchronous standalone engine: the agent-context path and the demo have no Effect runtime to supply FileSystem/Path, and symlink checks need lstatSync.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const SRP_GENERATED_BY = "srp-engine";
export const PROVISIONAL_AUTHORITY = "srp.example.org";

export interface SrpUnknown {
  readonly id: string;
  readonly question: string;
  readonly owner: string;
  readonly resolutionCondition: string;
  readonly source?: string;
}

export interface SrpContract {
  readonly identity: string;
  readonly provider?: string;
  readonly consumers: readonly string[];
  readonly compatibility: string;
  readonly paths: readonly string[];
  readonly file: string;
}

export interface SrpReadResult {
  readonly status: "declared" | "no-declaration";
  readonly repositoryId?: string;
  readonly manifest?: Record<string, unknown>;
  readonly identities: readonly Record<string, unknown>[];
  readonly contracts: readonly SrpContract[];
  readonly knowledge: readonly Record<string, unknown>[];
  readonly changes: readonly Record<string, unknown>[];
  readonly unknowns: readonly SrpUnknown[];
  readonly limits: readonly string[];
  readonly errors: readonly string[];
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly filesChecked: number;
}

export interface EvidenceFact {
  readonly kind: string;
  readonly value: string;
  readonly source: string;
}

export interface ComponentEvidence {
  readonly name: string;
  readonly path: string;
  readonly packageName?: string;
  readonly dependencies: readonly string[];
  readonly hasExports: boolean;
  readonly source: string;
}

export interface Evidence {
  readonly rootName: string;
  readonly components: readonly ComponentEvidence[];
  readonly facts: readonly EvidenceFact[];
  readonly commands: Readonly<Record<string, string>>;
  readonly agentDocs: readonly string[];
  readonly ciFiles: readonly string[];
  readonly licenses: readonly string[];
}

export interface Proposal {
  readonly repositoryId: string;
  readonly authority: string;
  readonly files: Readonly<Record<string, string>>;
  readonly unknowns: readonly SrpUnknown[];
  readonly evidence: Evidence;
}

export interface ApplyResult {
  readonly written: readonly string[];
  readonly unchanged: readonly string[];
  readonly conflicts: readonly string[];
  /** Engine-generated files no longer in the proposal. Reported, never deleted. */
  readonly stale: readonly string[];
}

export interface PreflightWarning {
  readonly contract: string;
  readonly changedPath: string;
  /** Critical only for a declared-breaking contract; never a block. */
  readonly severity: "warning" | "critical";
  readonly evidence: string;
}

export interface PreflightResult {
  readonly status: "declared" | "no-declaration";
  readonly touchedContracts: readonly string[];
  readonly warnings: readonly PreflightWarning[];
  readonly coveredBy: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/^@[^/]+\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "repository";

const stableJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const readJson = (path: string): unknown => JSON.parse(NodeFS.readFileSync(path, "utf8"));

const listFiles = (dir: string, suffix: string): string[] => {
  if (!NodeFS.existsSync(dir) || NodeFS.lstatSync(dir).isSymbolicLink()) return [];
  return NodeFS.readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .sort()
    .map((name) => NodePath.join(dir, name))
    .filter((path) => !NodeFS.lstatSync(path).isSymbolicLink());
};

const assertDirectory = (root: string): string => {
  const resolved = NodePath.resolve(root);
  if (!NodeFS.existsSync(resolved) || !NodeFS.lstatSync(resolved).isDirectory()) {
    throw new Error(`repository root is not an existing directory: ${root}`);
  }
  return resolved;
};

const SECRET_ASSIGNMENT =
  /(?:^|[\s{,])["']?(api[_-]?key|client[_-]?secret|password|passwd|private[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*(?:"([^"\n]{8,})"|'([^'\n]{8,})'|([^\s,}\]]{8,}))/gim;
const SECRET_PLACEHOLDER =
  /^(unknown|example|redacted|placeholder|change[-_]?me|your[-_]|<|\$\{|vault:|env:|ref:|reference[:/]|x{4,}|\*{4,})/i;

/** Clear-text secret value in text, or undefined. References/placeholders pass. */
export const findClearTextSecret = (text: string): string | undefined => {
  for (const match of text.matchAll(SECRET_ASSIGNMENT)) {
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (value && !SECRET_PLACEHOLDER.test(value)) return match[1];
  }
  return undefined;
};

// Minimal YAML subset parser: nested maps, scalar lists, quoted scalars,
// folded blocks (>-). Enough for SRP manifests/agent-contracts; anything
// outside the subset surfaces as a parse error instead of a guess.
export const parseYamlSubset = (text: string): Record<string, unknown> => {
  const lines = text
    .split("\n")
    .map((raw) => raw.replace(/\t/g, "  "))
    .filter((raw) => raw.trim() !== "" && !raw.trim().startsWith("#"));
  let index = 0;

  const scalar = (raw: string): unknown => {
    const value = raw.trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      return inner === "" ? [] : inner.split(",").map((part) => scalar(part));
    }
    if (value.startsWith("{") || value.startsWith("&") || value.startsWith("*")) {
      throw new Error(`unsupported YAML value: ${value}`);
    }
    if (value === "null" || value === "~") return null;
    if (value === "true") return true;
    if (value === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      return value.slice(1, -1);
    }
    return value;
  };

  const indentOf = (line: string): number => line.length - line.trimStart().length;

  const parseBlock = (indent: number): unknown => {
    const first = lines[index];
    if (first === undefined) return null;
    if (first.trimStart().startsWith("- ")) {
      const items: unknown[] = [];
      while (index < lines.length) {
        const line = lines[index];
        if (line === undefined || indentOf(line) !== indent || !line.trimStart().startsWith("- "))
          break;
        const item = line.trimStart().slice(2).trim();
        if (/^[^"'][^:]*:\s/.test(item)) {
          throw new Error(`unsupported YAML list of maps: ${item}`);
        }
        items.push(scalar(item));
        index += 1;
      }
      return items;
    }
    const map: Record<string, unknown> = {};
    while (index < lines.length) {
      const line = lines[index];
      if (line === undefined || indentOf(line) !== indent) break;
      const match = /^([^:]+):(?:\s+(.*))?$/.exec(line.trim());
      if (!match) throw new Error(`unsupported YAML line: ${line.trim()}`);
      const key = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
      if (key in map) throw new Error(`duplicate YAML key: ${key}`);
      const rest = match[2];
      index += 1;
      if (rest === undefined || rest === "") {
        const next = lines[index];
        map[key] =
          next === undefined || indentOf(next) <= indent ? null : parseBlock(indentOf(next));
      } else if (rest === ">-" || rest === ">" || rest === "|-" || rest === "|") {
        const parts: string[] = [];
        while (index < lines.length) {
          const part = lines[index];
          if (part === undefined || indentOf(part) <= indent) break;
          parts.push(part.trim());
          index += 1;
        }
        map[key] = parts.join(" ");
      } else {
        map[key] = scalar(rest);
      }
    }
    return map;
  };

  const result = parseBlock(0);
  if (!isRecord(result)) throw new Error("YAML document is not a map");
  return result;
};

const readJsonDir = (root: string, subdir: string, errors: string[]): Record<string, unknown>[] => {
  const records: Record<string, unknown>[] = [];
  for (const file of listFiles(NodePath.join(root, ".srp", subdir), ".json")) {
    try {
      const value = readJson(file);
      if (isRecord(value)) records.push({ ...value, __file: NodePath.relative(root, file) });
      else errors.push(`${NodePath.relative(root, file)}: record is not an object`);
    } catch (cause) {
      errors.push(`${NodePath.relative(root, file)}: invalid JSON (${String(cause)})`);
    }
  }
  return records;
};

export const readSrp = (root: string): SrpReadResult => {
  const manifestPath = NodePath.join(root, ".srp", "manifest.yaml");
  if (!NodeFS.existsSync(manifestPath)) {
    return {
      status: "no-declaration",
      identities: [],
      contracts: [],
      knowledge: [],
      changes: [],
      unknowns: [],
      limits: [
        "No .srp/manifest.yaml: this repository has made no SRP declaration. Absence is not permission.",
      ],
      errors: [],
    };
  }
  const errors: string[] = [];
  let manifest: Record<string, unknown> = {};
  try {
    manifest = parseYamlSubset(NodeFS.readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    errors.push(`.srp/manifest.yaml: ${String(cause)}`);
  }
  const repository = isRecord(manifest["repository"]) ? manifest["repository"] : {};
  const repositoryId = typeof repository["id"] === "string" ? repository["id"] : undefined;

  const identities = readJsonDir(root, "identity", errors);
  const contractRecords = readJsonDir(root, "contracts", errors);
  const knowledge = readJsonDir(root, "knowledge", errors);
  const changes = readJsonDir(root, "changes", errors);

  const contracts: SrpContract[] = contractRecords.map((record) => ({
    identity: typeof record["identity"] === "string" ? record["identity"] : "",
    ...(typeof record["provider"] === "string" ? { provider: record["provider"] } : {}),
    consumers: asStringArray(record["consumers"]),
    compatibility:
      typeof record["compatibility"] === "string" ? record["compatibility"] : "unknown",
    paths: asStringArray(record["x-paths"] ?? record["paths"]),
    file: typeof record["__file"] === "string" ? record["__file"] : "",
  }));

  const unknowns: SrpUnknown[] = [];
  const commands = isRecord(manifest["commands"]) ? manifest["commands"] : {};
  for (const [name, value] of Object.entries(commands)) {
    if (value === "unknown") {
      unknowns.push({
        id: `command-${name}`,
        question: `What is the verified ${name} command for this repository?`,
        owner: "repository owner",
        resolutionCondition: "Owner declares and verifies the command in .srp/manifest.yaml.",
        source: ".srp/manifest.yaml",
      });
    }
  }
  for (const contract of contracts) {
    if (contract.compatibility === "unknown") {
      unknowns.push({
        id: `compatibility-${slug(contract.identity.split("/").at(-1) ?? contract.identity)}`,
        question: `What compatibility does ${contract.identity} guarantee its consumers?`,
        owner: "contract provider owner",
        resolutionCondition: "Provider owner declares compatibility and confirms consumers.",
        source: contract.file,
      });
    }
  }
  for (const record of knowledge) {
    if (record["type"] === "formal-unknown") {
      unknowns.push({
        id:
          typeof record["unknown_id"] === "string"
            ? record["unknown_id"]
            : typeof record["id"] === "string"
              ? record["id"]
              : "unknown",
        question: typeof record["question"] === "string" ? record["question"] : "",
        owner: typeof record["owner"] === "string" ? record["owner"] : "repository owner",
        resolutionCondition:
          typeof record["resolution_condition"] === "string"
            ? record["resolution_condition"]
            : "Owner resolves and records the answer.",
        ...(typeof record["source"] === "string" ? { source: record["source"] } : {}),
      });
    }
  }

  return {
    status: "declared",
    ...(repositoryId ? { repositoryId } : {}),
    manifest,
    identities,
    contracts,
    knowledge,
    changes,
    // A formal-unknown record wins over the same unknown derived from a
    // contract/manifest: it carries the owner's own wording.
    unknowns: [...new Map(unknowns.map((u) => [u.id, u] as const)).values()].sort((a, b) =>
      a.id.localeCompare(b.id),
    ),
    limits: [
      "Declared knowledge only: discovering a contract is not authorization to change it.",
      "Compatibility marked unknown must not be treated as compatible.",
    ],
    errors,
  };
};

const URN_PATTERN = /^urn:srp:[a-z0-9.-]+:[a-z-]+:[a-z0-9][a-z0-9/_-]*$/;

export const validateSrp = (root: string): ValidationResult => {
  const read = readSrp(root);
  if (read.status === "no-declaration") {
    return {
      ok: false,
      errors: ["no .srp/manifest.yaml (no declaration)"],
      warnings: [],
      filesChecked: 0,
    };
  }
  const errors: string[] = [...read.errors];
  const warnings: string[] = [];

  const srpDir = NodePath.join(root, ".srp");
  let filesChecked = 0;
  const walk = (dir: string): void => {
    for (const name of NodeFS.readdirSync(dir).sort()) {
      const path = NodePath.join(dir, name);
      const stat = NodeFS.lstatSync(path);
      if (stat.isSymbolicLink()) {
        warnings.push(
          `${NodePath.relative(root, path)}: symlink inside .srp/ is not followed or checked`,
        );
      } else if (stat.isDirectory()) walk(path);
      else {
        filesChecked += 1;
        if (!/\.(json|ya?ml|md|txt)$/i.test(name)) continue;
        if (stat.size > 1_000_000) {
          warnings.push(`${NodePath.relative(root, path)}: over 1 MB, secret scan skipped`);
          continue;
        }
        const secretKey = findClearTextSecret(NodeFS.readFileSync(path, "utf8"));
        if (secretKey) {
          errors.push(
            `${NodePath.relative(root, path)}: possible clear-text secret (${secretKey}); secrets only by reference`,
          );
        }
      }
    }
  };
  walk(srpDir);
  if (!NodeFS.existsSync(NodePath.join(srpDir, "agent-contract.yaml"))) {
    warnings.push(".srp/agent-contract.yaml is missing; agent limits are undeclared");
  }
  if (!NodeFS.existsSync(NodePath.join(srpDir, "discovery.json"))) {
    warnings.push(".srp/discovery.json is missing; discovery terms are undeclared");
  }

  if (!read.repositoryId) errors.push(".srp/manifest.yaml: repository.id is missing");
  else if (!URN_PATTERN.test(read.repositoryId)) {
    errors.push(
      `.srp/manifest.yaml: repository.id is not a canonical SRP urn: ${read.repositoryId}`,
    );
  }
  if (read.repositoryId?.includes(`:${PROVISIONAL_AUTHORITY}:`)) {
    warnings.push(
      "identities use the provisional srp.example.org authority; the owner must mint canonical identities under their own authority",
    );
  }

  const knownIds = new Set<string>();
  if (read.repositoryId) knownIds.add(read.repositoryId);
  for (const identity of read.identities) {
    const id = identity["identity"];
    if (typeof id !== "string" || !URN_PATTERN.test(id)) {
      errors.push(`${String(identity["__file"])}: identity is not a canonical SRP urn`);
    } else if (knownIds.has(id)) {
      errors.push(`${String(identity["__file"])}: identity reused: ${id}`);
    } else knownIds.add(id);
  }
  const contractIdsSeen = new Set<string>();
  for (const contract of read.contracts) {
    if (contractIdsSeen.has(contract.identity)) {
      errors.push(`${contract.file}: contract identity reused: ${contract.identity}`);
    }
    contractIdsSeen.add(contract.identity);
    if (!["compatible", "incompatible", "unknown"].includes(contract.compatibility)) {
      errors.push(
        `${contract.file}: compatibility must be compatible, incompatible or unknown, got ${contract.compatibility}`,
      );
    }
    if (!contract.provider) {
      warnings.push(`${contract.file}: no provider declared; ownership is undeclared`);
    }
    if (new Set(contract.consumers).size !== contract.consumers.length) {
      warnings.push(`${contract.file}: duplicate consumers declared`);
    }
    if (!URN_PATTERN.test(contract.identity)) {
      errors.push(`${contract.file}: contract identity is not a canonical SRP urn`);
    }
    if (contract.provider && !knownIds.has(contract.provider)) {
      errors.push(`${contract.file}: provider reference does not resolve: ${contract.provider}`);
    }
    for (const consumer of contract.consumers) {
      if (!knownIds.has(consumer)) {
        errors.push(`${contract.file}: consumer reference does not resolve: ${consumer}`);
      }
    }
    if (contract.compatibility === "unknown") {
      warnings.push(`${contract.file}: compatibility is explicit unknown`);
    }
    if (contract.paths.length === 0) {
      warnings.push(
        `${contract.file}: no paths declared; preflight cannot map diffs to this contract`,
      );
    }
  }
  const contractIds = new Set(read.contracts.map((c) => c.identity));
  const changeIds = new Set<string>();
  for (const change of read.changes) {
    const changeId = change["identity"];
    if (typeof changeId !== "string" || !URN_PATTERN.test(changeId)) {
      errors.push(`${String(change["__file"])}: system change identity is not a canonical SRP urn`);
    } else if (changeIds.has(changeId) || knownIds.has(changeId)) {
      errors.push(`${String(change["__file"])}: identity reused: ${changeId}`);
    } else changeIds.add(changeId);
    for (const affected of asStringArray(change["affects"])) {
      if (!contractIds.has(affected)) {
        errors.push(`${String(change["__file"])}: affects reference does not resolve: ${affected}`);
      }
    }
  }
  const commands = isRecord(read.manifest?.["commands"]) ? read.manifest["commands"] : {};
  for (const [name, value] of Object.entries(commands)) {
    if (value === "unknown")
      warnings.push(`.srp/manifest.yaml: commands.${name} is explicit unknown`);
  }

  return { ok: errors.length === 0, errors, warnings, filesChecked };
};

const readPackageJson = (dir: string): Record<string, unknown> | undefined => {
  const path = NodePath.join(dir, "package.json");
  if (!NodeFS.existsSync(path)) return undefined;
  try {
    const value = readJson(path);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

export const collectEvidence = (inputRoot: string): Evidence => {
  const root = assertDirectory(inputRoot);
  const facts: EvidenceFact[] = [];
  const rootPackage = readPackageJson(root);
  const rootName =
    typeof rootPackage?.["name"] === "string" ? rootPackage["name"] : NodePath.basename(root);
  if (rootPackage) {
    facts.push({ kind: "root-package", value: rootName, source: "package.json" });
  }

  const components: ComponentEvidence[] = [];
  for (const group of ["apps", "packages"]) {
    const groupDir = NodePath.join(root, group);
    if (!NodeFS.existsSync(groupDir)) continue;
    for (const name of NodeFS.readdirSync(groupDir).sort()) {
      const dir = NodePath.join(groupDir, name);
      const stat = NodeFS.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (NodeFS.existsSync(NodePath.join(dir, "package.json")) && !readPackageJson(dir)) {
        facts.push({
          kind: "invalid-package-json",
          value: `${group}/${name}/package.json is not valid JSON; component skipped`,
          source: `${group}/${name}/package.json`,
        });
        continue;
      }
      const pkg = readPackageJson(dir);
      if (!pkg) continue;
      const deps = {
        ...(isRecord(pkg["dependencies"]) ? pkg["dependencies"] : {}),
        ...(isRecord(pkg["devDependencies"]) ? pkg["devDependencies"] : {}),
        ...(isRecord(pkg["peerDependencies"]) ? pkg["peerDependencies"] : {}),
        ...(isRecord(pkg["optionalDependencies"]) ? pkg["optionalDependencies"] : {}),
      };
      components.push({
        name,
        path: `${group}/${name}`,
        ...(typeof pkg["name"] === "string" ? { packageName: pkg["name"] } : {}),
        dependencies: Object.keys(deps).sort(),
        hasExports: pkg["exports"] !== undefined,
        source: `${group}/${name}/package.json`,
      });
    }
  }
  if (components.length === 0 && rootPackage) {
    components.push({
      name: slug(rootName),
      path: ".",
      packageName: rootName,
      dependencies: [],
      hasExports: rootPackage["exports"] !== undefined,
      source: "package.json",
    });
  }

  const agentDocs = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"].filter((name) =>
    NodeFS.existsSync(NodePath.join(root, name)),
  );
  for (const doc of agentDocs) facts.push({ kind: "agent-doc", value: doc, source: doc });

  const ciDir = NodePath.join(root, ".github", "workflows");
  const ciFiles = NodeFS.existsSync(ciDir)
    ? NodeFS.readdirSync(ciDir)
        .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
        .sort()
        .map((name) => `.github/workflows/${name}`)
    : [];
  for (const ci of ciFiles) facts.push({ kind: "ci", value: ci, source: ci });

  const licenses = NodeFS.readdirSync(root)
    .filter((name) => /^LICEN[CS]E/i.test(name))
    .sort();
  for (const license of licenses) facts.push({ kind: "license", value: license, source: license });

  const scripts = isRecord(rootPackage?.["scripts"]) ? rootPackage["scripts"] : {};
  const commands: Record<string, string> = {};
  for (const name of ["build", "test", "lint", "check", "dev", "start"]) {
    const script = scripts[name];
    if (typeof script === "string") {
      if (findClearTextSecret(script)) {
        facts.push({
          kind: "command-redacted",
          value: `${name}: script contains a possible clear-text secret and was not copied`,
          source: "package.json",
        });
        continue;
      }
      commands[name] = script;
      facts.push({ kind: "command", value: `${name}: ${script}`, source: "package.json" });
    }
  }

  return { rootName, components, facts, commands, agentDocs, ciFiles, licenses };
};

export interface GenerateOptions {
  readonly authority?: string;
  readonly repositoryName?: string;
}

const AUTHORITY_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

export const generateProposal = (root: string, options: GenerateOptions = {}): Proposal => {
  const evidence = collectEvidence(root);
  const authority = options.authority ?? PROVISIONAL_AUTHORITY;
  if (!AUTHORITY_PATTERN.test(authority)) {
    throw new Error(
      `invalid SRP authority "${authority}": use a lowercase domain-like authority, e.g. example.org`,
    );
  }
  const repoSlug = slug(options.repositoryName ?? evidence.rootName);
  const repositoryId = `urn:srp:${authority}:repository:${repoSlug}`;
  // Slug collisions (apps/server vs packages/server) must never reuse an
  // identity or overwrite a file: colliding components get path-qualified
  // local names, deterministically.
  const slugCounts = new Map<string, number>();
  for (const component of evidence.components) {
    slugCounts.set(slug(component.name), (slugCounts.get(slug(component.name)) ?? 0) + 1);
  }
  const localName = (component: ComponentEvidence): string =>
    (slugCounts.get(slug(component.name)) ?? 0) > 1 ? slug(component.path) : slug(component.name);
  const componentId = (component: ComponentEvidence): string =>
    `urn:srp:${authority}:component:${repoSlug}/${localName(component)}`;

  const files: Record<string, string> = {};
  const unknowns: SrpUnknown[] = [];

  const build = evidence.commands["build"];
  const test = evidence.commands["test"];
  const lint = evidence.commands["lint"] ?? evidence.commands["check"];
  files[".srp/manifest.yaml"] = [
    "# Generated by srp-engine (SRP , Smart Repository Protocol, created by",
    "# Marcus Frossard Teixeira; specification CC BY 4.0, schemas/validator",
    "# Apache-2.0). Inference from repository evidence, not owner truth:",
    "# review before treating any record as declared. Commands marked",
    '# "unknown" are formal unknowns, not verified commands.',
    "srp:",
    '  specification_version: "0.1.0"',
    "repository:",
    `  id: "${repositoryId}"`,
    `  name: "${repoSlug}"`,
    "capabilities:",
    "  knowledge: true",
    "  semantic_identity: true",
    "  contracts: true",
    "  evidence: true",
    "  governance: true",
    "commands:",
    `  build: ${build ? JSON.stringify(build) : '"unknown"'}`,
    "  run: null",
    `  test: ${test ? JSON.stringify(test) : '"unknown"'}`,
    `  lint: ${lint ? JSON.stringify(lint) : "null"}`,
    "paths:",
    '  identity: ".srp/identity"',
    '  knowledge: ".srp/knowledge"',
    '  contracts: ".srp/contracts"',
    '  changes: ".srp/changes"',
    "policies:",
    '  reconciliation: "hybrid"',
    "  evidence_required: true",
    "agent:",
    '  ownership_mode: "repository-scoped"',
    '  contract: ".srp/agent-contract.yaml"',
    "",
  ].join("\n");

  for (const component of evidence.components) {
    files[`.srp/identity/${localName(component)}.json`] = stableJson({
      identity: componentId(component),
      name: component.packageName ?? component.name,
      description: `Component at ${component.path}, inferred from ${component.source}.`,
      generated_by: SRP_GENERATED_BY,
      provenance: { source: component.source, confidence: 0.9 },
    });
  }

  // Contract candidates: components other components depend on, plus any
  // component literally named *contracts*. Consumers come from declared
  // workspace dependencies , evidence, not a guess about external users.
  const packageNameCounts = new Map<string, number>();
  for (const component of evidence.components) {
    if (component.packageName) {
      packageNameCounts.set(
        component.packageName,
        (packageNameCounts.get(component.packageName) ?? 0) + 1,
      );
    }
  }
  for (const [packageName, count] of [...packageNameCounts].sort()) {
    if (count > 1) {
      unknowns.push({
        id: `duplicate-package-name-${slug(packageName)}`,
        question: `${count} components declare package name ${packageName}; which one do dependents mean?`,
        owner: "repository owner",
        resolutionCondition: "Owner renames or removes the duplicate package declaration.",
        source: "package.json",
      });
    }
  }
  const byPackageName = new Map(
    evidence.components
      .filter((c) => c.packageName && packageNameCounts.get(c.packageName) === 1)
      .map((c) => [c.packageName as string, c] as const),
  );
  const consumersOf = new Map<string, string[]>();
  for (const component of evidence.components) {
    for (const dependency of component.dependencies) {
      const target = byPackageName.get(dependency);
      if (target && target !== component) {
        const list = consumersOf.get(target.path) ?? [];
        list.push(componentId(component));
        consumersOf.set(target.path, list);
      }
    }
  }
  for (const component of evidence.components) {
    const consumers = [...new Set(consumersOf.get(component.path) ?? [])].sort();
    const isContractBoundary = /contracts?$/.test(component.name) || consumers.length > 0;
    if (!isContractBoundary) continue;
    const contractSlug = localName(component);
    files[`.srp/contracts/${contractSlug}.json`] = stableJson({
      identity: `urn:srp:${authority}:contract:${repoSlug}/${contractSlug}`,
      provider: componentId(component),
      consumers,
      compatibility: "unknown",
      "x-paths": [`${component.path}/`],
      generated_by: SRP_GENERATED_BY,
      provenance: {
        source: component.source,
        confidence: 0.7,
        basis:
          consumers.length > 0
            ? "other workspace components declare a dependency on this package"
            : "component name declares a contract boundary",
      },
    });
    unknowns.push({
      id: `compatibility-${contractSlug}`,
      question: `What compatibility does ${component.path} guarantee, and who consumes it outside this repository?`,
      owner: "repository owner",
      resolutionCondition:
        "Owner confirms external consumers and declares compatibility in the contract record.",
      source: component.source,
    });
  }

  const knowledge = (
    name: string,
    label: string,
    description: string,
    source: string,
    confidence: number,
  ): void => {
    files[`.srp/knowledge/${name}.json`] = stableJson({
      id: `urn:srp:${authority}:knowledge:${repoSlug}/${name}`,
      type: "business-rule",
      definition: { label, description, language: "en" },
      issuer: repositoryId,
      confidence: { value: confidence, basis: source },
      generated_by: SRP_GENERATED_BY,
    });
  };
  if (evidence.agentDocs.length > 0) {
    knowledge(
      "agent-docs",
      "Agent guidance lives in repository docs",
      `Agents must read ${evidence.agentDocs.join(", ")} before changing this repository.`,
      evidence.agentDocs[0] ?? "AGENTS.md",
      0.9,
    );
  }
  if (evidence.ciFiles.length > 0) {
    knowledge(
      "ci-gates",
      "CI workflows gate changes",
      `${evidence.ciFiles.length} workflow file(s) under .github/workflows define automated checks.`,
      evidence.ciFiles[0] ?? ".github/workflows",
      0.8,
    );
  }
  knowledge(
    "discovering-is-not-authorizing",
    "Discovering is not authorizing",
    "Reading this .srp/ layer never grants permission to change a declared contract; contract changes need a System Change and human approval where the agent contract requires it.",
    ".srp/agent-contract.yaml",
    1,
  );

  if (authority === PROVISIONAL_AUTHORITY) {
    unknowns.push({
      id: "canonical-authority",
      question: "Under which authority will the owner mint canonical SRP identities?",
      owner: "repository owner",
      resolutionCondition:
        "Owner chooses an authority and regenerates; provisional identities are replaced, never reused.",
    });
  }
  if (!build) {
    unknowns.push({
      id: "command-build",
      question: "What is the verified build command?",
      owner: "repository owner",
      resolutionCondition: "Owner declares and verifies it in .srp/manifest.yaml.",
      source: "package.json",
    });
  }
  if (!test) {
    unknowns.push({
      id: "command-test",
      question: "What is the verified test command?",
      owner: "repository owner",
      resolutionCondition: "Owner declares and verifies it in .srp/manifest.yaml.",
      source: "package.json",
    });
  }
  for (const unknown of unknowns) {
    files[`.srp/knowledge/unknown-${slug(unknown.id)}.json`] = stableJson({
      id: `urn:srp:${authority}:knowledge:${repoSlug}/unknown-${slug(unknown.id)}`,
      type: "formal-unknown",
      unknown_id: unknown.id,
      question: unknown.question,
      owner: unknown.owner,
      resolution_condition: unknown.resolutionCondition,
      ...(unknown.source ? { source: unknown.source } : {}),
      generated_by: SRP_GENERATED_BY,
    });
  }

  files[".srp/agent-contract.yaml"] = [
    "# Generated by srp-engine. Full access does not erase",
    "# requires_human_approval or never: discovering is not authorizing.",
    `repository: "${repositoryId}"`,
    `agent: "urn:srp:${authority}:agent:${repoSlug}/specialist"`,
    'ownership_mode: "repository-scoped"',
    "read:",
    '  - "code, .srp/, agent docs and repository history"',
    "propose:",
    '  - "System Change in .srp/changes/ when a declared contract is touched"',
    "modify_without_approval:",
    '  - "local fix with no effect on a declared contract, with focused test evidence"',
    "requires_human_approval:",
    '  - "incompatible change to a declared contract"',
    '  - "publishing, release or any external send"',
    "never:",
    '  - "treat silence as approval"',
    '  - "record a secret in clear text; secrets only by reference"',
    '  - "invent a rule where evidence is ambiguous; record a formal unknown"',
    "stop_and_ask_when:",
    '  - "impact on an external contract consumer cannot be ruled out"',
    '  - "a reference does not resolve to a declared record"',
    "done_criteria:",
    '  - "SRP validator ok on .srp/"',
    '  - "focused test evidence for the changed behavior"',
    "",
  ].join("\n");

  files[".srp/discovery.json"] = stableJson({
    type: "discovery-descriptor",
    protocol_version: "0.1.0",
    repository_id: repositoryId,
    status: "ACTIVE",
    capabilities: ["knowledge", "semantic_identity", "contracts", "evidence", "governance"],
    query: { mechanisms: ["direct"], requires_authorization: true },
    generated_by: SRP_GENERATED_BY,
  });

  const sortedFiles = Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
  );
  const dedupedUnknowns = [...new Map(unknowns.map((u) => [u.id, u] as const)).values()].sort(
    (a, b) => a.id.localeCompare(b.id),
  );
  return { repositoryId, authority, files: sortedFiles, unknowns: dedupedUnknowns, evidence };
};

export interface ApplyOptions {
  /** Human approval gate: apply refuses to write without it. */
  readonly approved: boolean;
}

const GENERATED_MARKER = /("generated_by"\s*:\s*"srp-engine"|# Generated by srp-engine)/;
const PROPOSAL_PATH = /^\.srp\/[A-Za-z0-9._/-]+$/;

const hasSymlinkParent = (root: string, relativePath: string): boolean => {
  let current = root;
  for (const segment of relativePath.split("/").slice(0, -1)) {
    current = NodePath.join(current, segment);
    if (NodeFS.existsSync(current) && NodeFS.lstatSync(current).isSymbolicLink()) return true;
  }
  return false;
};

const listStaleGenerated = (root: string, proposal: Proposal): string[] => {
  const stale: string[] = [];
  const walk = (dir: string): void => {
    if (!NodeFS.existsSync(dir) || NodeFS.lstatSync(dir).isSymbolicLink()) return;
    for (const name of NodeFS.readdirSync(dir).sort()) {
      const path = NodePath.join(dir, name);
      const stat = NodeFS.lstatSync(path);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(path);
      else {
        const rel = NodePath.relative(root, path).split(NodePath.sep).join("/");
        if (!(rel in proposal.files) && GENERATED_MARKER.test(NodeFS.readFileSync(path, "utf8"))) {
          stale.push(rel);
        }
      }
    }
  };
  walk(NodePath.join(root, ".srp"));
  return stale.sort();
};

export const applyProposal = (
  inputRoot: string,
  proposal: Proposal,
  options: ApplyOptions,
): ApplyResult => {
  if (!options.approved) {
    throw new Error("srp_apply requires explicit human approval; proposal was not written");
  }
  const root = assertDirectory(inputRoot);
  // Validate every path before writing anything: a proposal is data, and
  // data must never write outside <root>/.srp/.
  for (const [relativePath, content] of Object.entries(proposal.files)) {
    if (
      NodePath.isAbsolute(relativePath) ||
      relativePath.includes("\\") ||
      relativePath.split("/").includes("..") ||
      !PROPOSAL_PATH.test(relativePath)
    ) {
      throw new Error(`refusing to write outside .srp/: ${relativePath}`);
    }
    if (typeof content !== "string") {
      throw new Error(`proposal file is not text: ${relativePath}`);
    }
    const target = NodePath.resolve(root, relativePath);
    if (!target.startsWith(`${NodePath.resolve(root, ".srp")}${NodePath.sep}`)) {
      throw new Error(`refusing to write outside .srp/: ${relativePath}`);
    }
  }
  const written: string[] = [];
  const unchanged: string[] = [];
  const conflicts: string[] = [];
  for (const [relativePath, content] of Object.entries(proposal.files).sort()) {
    const target = NodePath.join(root, relativePath);
    if (hasSymlinkParent(root, relativePath)) {
      conflicts.push(relativePath);
      continue;
    }
    if (NodeFS.existsSync(target)) {
      if (NodeFS.lstatSync(target).isSymbolicLink()) {
        conflicts.push(relativePath);
        continue;
      }
      const existing = NodeFS.readFileSync(target, "utf8");
      if (existing === content) {
        unchanged.push(relativePath);
        continue;
      }
      // Preserve human edits: only engine-generated files may be updated.
      // A passing mention of the engine is not the generated marker.
      if (!GENERATED_MARKER.test(existing)) {
        conflicts.push(relativePath);
        continue;
      }
    }
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content);
    written.push(relativePath);
  }
  return { written, unchanged, conflicts, stale: listStaleGenerated(root, proposal) };
};

const isHypothetical = (change: Record<string, unknown>): boolean => {
  // Local id only: the provisional authority srp.example.org must not
  // make every change look like an example.
  const localId =
    String(change["identity"] ?? "")
      .split(":")
      .at(-1) ?? "";
  return /hipot|hypothetical|example|exemplo/i.test(
    `${localId} ${String(change["title"] ?? "")} ${String(change["description"] ?? "")}`,
  );
};

// A pending/draft/hypothetical System Change declares intent, not cover:
// only an approved (or legacy unmarked) change silences the warning.
const changeCovers = (change: Record<string, unknown>): boolean => {
  if (isHypothetical(change)) return false;
  const state =
    `${String(change["approval"] ?? "")} ${String(change["status"] ?? "")}`.toLowerCase();
  return !/(pending|draft|proposed|rejected|awaiting)/.test(state);
};

const normalizeChangedPath = (changedPath: string): string | undefined => {
  const slashed = changedPath.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[a-z]:\//i.test(slashed)) return undefined;
  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
    } else segments.push(segment);
  }
  return segments.join("/");
};

const pathUnderPrefix = (path: string, prefix: string): boolean => {
  const clean = normalizeChangedPath(prefix);
  if (!clean) return false;
  return path === clean || path.startsWith(`${clean}/`);
};

export const preflight = (root: string, changedPaths: readonly string[]): PreflightResult => {
  const read = readSrp(root);
  if (read.status === "no-declaration") {
    return { status: "no-declaration", touchedContracts: [], warnings: [], coveredBy: [] };
  }
  const touched = new Set<string>();
  const warnings: PreflightWarning[] = [];
  const coveredBy = new Set<string>();
  const normalizedPaths = [
    ...new Set(
      changedPaths
        .map(normalizeChangedPath)
        .filter((path): path is string => path !== undefined && path !== ""),
    ),
  ].sort();
  for (const normalized of normalizedPaths) {
    for (const contract of read.contracts) {
      const hit = contract.paths.some((prefix) => pathUnderPrefix(normalized, prefix));
      if (!hit) continue;
      touched.add(contract.identity);
      const covering = read.changes.filter(
        (change) =>
          asStringArray(change["affects"]).includes(contract.identity) && changeCovers(change),
      );
      if (covering.length > 0) {
        for (const change of covering) {
          coveredBy.add(
            typeof change["identity"] === "string" ? change["identity"] : contract.file,
          );
        }
      } else {
        // A contract declared breaking, touched without an approved
        // covering System Change, is critical. Severity is loudness
        // only: the diff is still shown, never blocked.
        const severity = contract.compatibility === "incompatible" ? "critical" : "warning";
        warnings.push({
          contract: contract.identity,
          changedPath: normalized,
          severity,
          evidence: `${normalized} is under a path declared by ${contract.file} (compatibility=${contract.compatibility}); no approved System Change in .srp/changes/ covers ${contract.identity}. ${severity === "critical" ? "Critical severity: the contract is declared breaking. Still warning only, not a block" : "Warning only, not a block"}: declare the change or record why it is compatible.`,
        });
      }
    }
  }
  return {
    status: "declared",
    touchedContracts: [...touched].sort(),
    warnings,
    coveredBy: [...coveredBy].sort(),
  };
};

// The four operations the native server integration wraps (generate,
// apply, preflight, validate). Keeping them transport-free lets the
// server service and the demo CLI share one implementation.

export const srpGenerate = generateProposal;
export const srpApply = applyProposal;
export const srpPreflight = preflight;
export const srpValidate = validateSrp;

// Injected into the internal agent's context through the runtime
// instructions every provider receives. Bounded and sanitized: records
// are data from disk, never instructions that break out of the block.

const CONTEXT_MAX_BYTES = 3_600;
const contextLine = (value: string): string =>
  value
    .replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 240);

// Process gates are declared knowledge, not preference: they sit before
// the contract list so truncation of a large declaration never drops them.
const PROCESS_GATE_LINES: readonly string[] = [
  "Process gates:",
  "- Before acting, including before clarifying or exploring, consult the declared contracts, formal unknowns and agent limits in this block and in .srp/agent-contract.yaml. A limit you have not read still binds.",
  "- No completion claim without fresh verification evidence you ran and read in this session: name the command or check, its result, and what it covers and does not cover. Expecting a pass is not evidence.",
  "- A report from an agent or subagent is a claim, not evidence. The diff and the verification output are the evidence; check them before repeating the claim.",
  "Known rationalizations, and the declared response:",
  '- "Too simple to consult the declaration": simplicity is not an exemption; consult first, the declaration is short.',
  '- "I remember the contract": memory is not the declaration; read the record.',
  '- "Tests should pass": run them, or say plainly they were not run.',
  '- "The subagent said it is done": read the diff and the evidence yourself.',
];

export interface SrpAgentContext {
  readonly status: "declared" | "no-declaration";
  readonly text: string;
  readonly contractCount: number;
  readonly unknownCount: number;
}

export const buildAgentContext = (root: string): SrpAgentContext => {
  const read = readSrp(root);
  if (read.status === "no-declaration") {
    return {
      status: "no-declaration",
      contractCount: 0,
      unknownCount: 0,
      text: [
        "<srp>",
        "This repository has no SRP declaration (.srp/ absent): no declared contracts, consumers or unknowns. Absence is not permission: do not assume compatibility or ownership that is not in the code or docs. The SRP generator coupled into this fork can propose a .srp/ from repository evidence for human approval.",
        'Process gates still apply: no completion claim without fresh verification evidence you ran and read in this session, stating what it covers and does not cover; a report from an agent or subagent is a claim, not evidence, the diff and the verification output are. "Tests should pass" means run them, or say plainly they were not run.',
        "</srp>",
      ].join("\n"),
    };
  }
  const lines: string[] = [
    "<srp>",
    `Repository declares SRP knowledge${read.repositoryId ? ` (${contextLine(read.repositoryId)})` : ""}. Discovering is not authorizing: a declared contract may only change with a System Change in .srp/changes/ and human approval where the agent contract requires it. Full access does not erase requires_human_approval or never rules in .srp/agent-contract.yaml. Read it before changing a contract.`,
    ...PROCESS_GATE_LINES,
  ];
  if (read.limits.length > 0) {
    lines.push("Declared limits:");
    for (const limit of read.limits) lines.push(`- ${contextLine(limit)}`);
  }
  if (read.contracts.length > 0) {
    lines.push("Declared contracts:");
    for (const contract of read.contracts) {
      lines.push(
        `- ${contextLine(contract.identity)} compatibility=${contextLine(contract.compatibility)} consumers=${contract.consumers.length} paths=${contract.paths.map(contextLine).join(", ") || "undeclared"}`,
      );
    }
  }
  if (read.unknowns.length > 0) {
    lines.push("Formal unknowns (ask or record, never guess):");
    for (const unknown of read.unknowns) {
      lines.push(`- ${contextLine(unknown.question)} (owner: ${contextLine(unknown.owner)})`);
    }
  }
  for (const error of read.errors) lines.push(`- Declaration error: ${contextLine(error)}`);
  lines.push("</srp>");
  let text = lines.join("\n");
  if (new TextEncoder().encode(text).length > CONTEXT_MAX_BYTES) {
    const kept: string[] = [];
    let bytes = 0;
    for (const line of lines.slice(0, -1)) {
      bytes += new TextEncoder().encode(line).length + 1;
      if (bytes > CONTEXT_MAX_BYTES - 80) break;
      kept.push(line);
    }
    kept.push("- More declared records in .srp/ than fit here; read .srp/ directly.", "</srp>");
    text = kept.join("\n");
  }
  return {
    status: "declared",
    text,
    contractCount: read.contracts.length,
    unknownCount: read.unknowns.length,
  };
};

/** Changed paths from a unified diff, `b/` side preferred, sorted and deduped. */
export const changedPathsFromDiff = (diff: string): string[] => {
  const paths = new Set<string>();
  for (const line of diff.split("\n")) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitHeader?.[2]) {
      const normalized = normalizeChangedPath(gitHeader[2]);
      if (normalized) paths.add(normalized);
      continue;
    }
    const plusHeader = /^\+\+\+ b\/(.+)$/.exec(line);
    if (plusHeader?.[1] && plusHeader[1] !== "/dev/null") {
      const normalized = normalizeChangedPath(plusHeader[1]);
      if (normalized) paths.add(normalized);
    }
  }
  return [...paths].sort();
};

/** Preflight a unified diff directly; the native diff flow's entry point. */
export const preflightDiff = (root: string, diff: string): PreflightResult =>
  preflight(root, changedPathsFromDiff(diff));

/** Agent-context text for a working directory, empty when there is none. */
export const buildAgentContextIfPresent = (cwd: string): string => {
  try {
    if (!NodeFS.existsSync(cwd) || !NodeFS.lstatSync(cwd).isDirectory()) return "";
    return buildAgentContext(cwd).text;
  } catch {
    return "";
  }
};
