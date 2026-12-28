// SRP generator engine — unofficial fork addition.
// SRP (Smart Repository Protocol) created by Marcus Frossard Teixeira.
// Specification/documentation CC BY 4.0; schemas/validator Apache-2.0.
// This engine is deterministic and read-only until applyProposal is called
// with explicit human approval. It never executes target-repository code.
// Inference is not owner truth: generated contracts are candidates with
// compatibility "unknown" until the repository owner confirms consumers.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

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
}

export interface PreflightWarning {
  readonly contract: string;
  readonly changedPath: string;
  readonly evidence: string;
}

export interface PreflightResult {
  readonly status: "declared" | "no-declaration";
  readonly touchedContracts: readonly string[];
  readonly warnings: readonly PreflightWarning[];
  readonly coveredBy: readonly string[];
}

// ---------------------------------------------------------------- utilities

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

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

const listFiles = (dir: string, suffix: string): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .sort()
    .map((name) => join(dir, name));
};

const SECRET_PATTERN =
  /(api[_-]?key|client[_-]?secret|password|private[_-]?key|access[_-]?token)\s*[:=]\s*["'][^"'\s]{8,}["']/i;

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
        if (line === undefined || indentOf(line) !== indent || !line.trimStart().startsWith("- ")) break;
        items.push(scalar(line.trimStart().slice(2)));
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
      const key = (match[1] ?? "").trim();
      const rest = match[2];
      index += 1;
      if (rest === undefined || rest === "") {
        const next = lines[index];
        map[key] = next === undefined ? null : parseBlock(indentOf(next));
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

// ------------------------------------------------------------------- reader

const readJsonDir = (
  root: string,
  subdir: string,
  errors: string[],
): Record<string, unknown>[] => {
  const records: Record<string, unknown>[] = [];
  for (const file of listFiles(join(root, ".srp", subdir), ".json")) {
    try {
      const value = readJson(file);
      if (isRecord(value)) records.push({ ...value, __file: relative(root, file) });
      else errors.push(`${relative(root, file)}: record is not an object`);
    } catch (cause) {
      errors.push(`${relative(root, file)}: invalid JSON (${String(cause)})`);
    }
  }
  return records;
};

export const readSrp = (root: string): SrpReadResult => {
  const manifestPath = join(root, ".srp", "manifest.yaml");
  if (!existsSync(manifestPath)) {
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
    manifest = parseYamlSubset(readFileSync(manifestPath, "utf8"));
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
    paths: asStringArray(record["paths"]),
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
        id: `compatibility-${slug(contract.identity.split(":").at(-1) ?? contract.identity)}`,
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
        id: typeof record["id"] === "string" ? record["id"] : "unknown",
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
    unknowns,
    limits: [
      "Declared knowledge only: discovering a contract is not authorization to change it.",
      "Compatibility marked unknown must not be treated as compatible.",
    ],
    errors,
  };
};

// ---------------------------------------------------------------- validator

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

  const srpDir = join(root, ".srp");
  let filesChecked = 0;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        filesChecked += 1;
        const text = readFileSync(path, "utf8");
        if (SECRET_PATTERN.test(text)) {
          errors.push(`${relative(root, path)}: possible clear-text secret; secrets only by reference`);
        }
      }
    }
  };
  walk(srpDir);

  if (!read.repositoryId) errors.push(".srp/manifest.yaml: repository.id is missing");
  else if (!URN_PATTERN.test(read.repositoryId)) {
    errors.push(`.srp/manifest.yaml: repository.id is not a canonical SRP urn: ${read.repositoryId}`);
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
  for (const contract of read.contracts) {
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
      warnings.push(`${contract.file}: no paths declared; preflight cannot map diffs to this contract`);
    }
  }
  const contractIds = new Set(read.contracts.map((c) => c.identity));
  for (const change of read.changes) {
    for (const affected of asStringArray(change["affects"])) {
      if (!contractIds.has(affected)) {
        errors.push(`${String(change["__file"])}: affects reference does not resolve: ${affected}`);
      }
    }
  }
  const commands = isRecord(read.manifest?.["commands"]) ? read.manifest["commands"] : {};
  for (const [name, value] of Object.entries(commands)) {
    if (value === "unknown") warnings.push(`.srp/manifest.yaml: commands.${name} is explicit unknown`);
  }

  return { ok: errors.length === 0, errors, warnings, filesChecked };
};

// ---------------------------------------------------------- evidence collector

const readPackageJson = (dir: string): Record<string, unknown> | undefined => {
  const path = join(dir, "package.json");
  if (!existsSync(path)) return undefined;
  try {
    const value = readJson(path);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

export const collectEvidence = (root: string): Evidence => {
  const facts: EvidenceFact[] = [];
  const rootPackage = readPackageJson(root);
  const rootName =
    typeof rootPackage?.["name"] === "string" ? rootPackage["name"] : basename(root);
  if (rootPackage) {
    facts.push({ kind: "root-package", value: rootName, source: "package.json" });
  }

  const components: ComponentEvidence[] = [];
  for (const group of ["apps", "packages"]) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const name of readdirSync(groupDir).sort()) {
      const dir = join(groupDir, name);
      if (!statSync(dir).isDirectory()) continue;
      const pkg = readPackageJson(dir);
      if (!pkg) continue;
      const deps = {
        ...(isRecord(pkg["dependencies"]) ? pkg["dependencies"] : {}),
        ...(isRecord(pkg["devDependencies"]) ? pkg["devDependencies"] : {}),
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
    existsSync(join(root, name)),
  );
  for (const doc of agentDocs) facts.push({ kind: "agent-doc", value: doc, source: doc });

  const ciDir = join(root, ".github", "workflows");
  const ciFiles = existsSync(ciDir)
    ? readdirSync(ciDir)
        .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
        .sort()
        .map((name) => `.github/workflows/${name}`)
    : [];
  for (const ci of ciFiles) facts.push({ kind: "ci", value: ci, source: ci });

  const licenses = readdirSync(root)
    .filter((name) => /^LICEN[CS]E/i.test(name))
    .sort();
  for (const license of licenses) facts.push({ kind: "license", value: license, source: license });

  const scripts = isRecord(rootPackage?.["scripts"]) ? rootPackage["scripts"] : {};
  const commands: Record<string, string> = {};
  for (const name of ["build", "test", "lint", "check", "dev", "start"]) {
    const script = scripts[name];
    if (typeof script === "string") {
      commands[name] = script;
      facts.push({ kind: "command", value: `${name}: ${script}`, source: "package.json" });
    }
  }

  return { rootName, components, facts, commands, agentDocs, ciFiles, licenses };
};

// ----------------------------------------------------------------- generator

export interface GenerateOptions {
  readonly authority?: string;
  readonly repositoryName?: string;
}

export const generateProposal = (root: string, options: GenerateOptions = {}): Proposal => {
  const evidence = collectEvidence(root);
  const authority = options.authority ?? PROVISIONAL_AUTHORITY;
  const repoSlug = slug(options.repositoryName ?? evidence.rootName);
  const repositoryId = `urn:srp:${authority}:repository:${repoSlug}`;
  const componentId = (component: ComponentEvidence): string =>
    `urn:srp:${authority}:component:${repoSlug}/${slug(component.name)}`;

  const files: Record<string, string> = {};
  const unknowns: SrpUnknown[] = [];

  const build = evidence.commands["build"];
  const test = evidence.commands["test"];
  const lint = evidence.commands["lint"] ?? evidence.commands["check"];
  files[".srp/manifest.yaml"] = [
    "# Generated by srp-engine (SRP — Smart Repository Protocol, created by",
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
    `  build: ${build ? `"${build.replaceAll('"', "'")}"` : '"unknown"'}`,
    "  run: null",
    `  test: ${test ? `"${test.replaceAll('"', "'")}"` : '"unknown"'}`,
    `  lint: ${lint ? `"${lint.replaceAll('"', "'")}"` : "null"}`,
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
    files[`.srp/identity/${slug(component.name)}.json`] = stableJson({
      identity: componentId(component),
      name: component.packageName ?? component.name,
      description: `Component at ${component.path}, inferred from ${component.source}.`,
      generated_by: SRP_GENERATED_BY,
      provenance: { source: component.source, confidence: 0.9 },
    });
  }

  // Contract candidates: components other components depend on, plus any
  // component literally named *contracts*. Consumers come from declared
  // workspace dependencies — evidence, not a guess about external users.
  const byPackageName = new Map(
    evidence.components
      .filter((c) => c.packageName)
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
    const contractSlug = slug(component.name);
    files[`.srp/contracts/${contractSlug}.json`] = stableJson({
      identity: `urn:srp:${authority}:contract:${repoSlug}/${contractSlug}`,
      provider: componentId(component),
      consumers,
      compatibility: "unknown",
      paths: [`${component.path}/`],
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

  return { repositoryId, authority, files, unknowns, evidence };
};

// --------------------------------------------------------------------- apply

export interface ApplyOptions {
  /** Human approval gate: apply refuses to write without it. */
  readonly approved: boolean;
}

export const applyProposal = (root: string, proposal: Proposal, options: ApplyOptions): ApplyResult => {
  if (!options.approved) {
    throw new Error("srp_apply requires explicit human approval; proposal was not written");
  }
  const written: string[] = [];
  const unchanged: string[] = [];
  const conflicts: string[] = [];
  for (const [relativePath, content] of Object.entries(proposal.files).sort()) {
    const target = join(root, relativePath);
    if (existsSync(target)) {
      const existing = readFileSync(target, "utf8");
      if (existing === content) {
        unchanged.push(relativePath);
        continue;
      }
      // Preserve human edits: only engine-generated files may be updated.
      if (!existing.includes(SRP_GENERATED_BY)) {
        conflicts.push(relativePath);
        continue;
      }
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    written.push(relativePath);
  }
  return { written, unchanged, conflicts };
};

// ----------------------------------------------------------------- preflight

const isHypothetical = (change: Record<string, unknown>): boolean =>
  /hipot|hypothetical/i.test(
    `${String(change["title"] ?? "")} ${String(change["description"] ?? "")}`,
  );

export const preflight = (root: string, changedPaths: readonly string[]): PreflightResult => {
  const read = readSrp(root);
  if (read.status === "no-declaration") {
    return { status: "no-declaration", touchedContracts: [], warnings: [], coveredBy: [] };
  }
  const touched = new Set<string>();
  const warnings: PreflightWarning[] = [];
  const coveredBy = new Set<string>();
  for (const changedPath of changedPaths) {
    const normalized = changedPath.replace(/^\.\//, "");
    for (const contract of read.contracts) {
      const hit = contract.paths.some(
        (prefix) => normalized === prefix.replace(/\/$/, "") || normalized.startsWith(prefix),
      );
      if (!hit) continue;
      touched.add(contract.identity);
      const covering = read.changes.filter(
        (change) =>
          asStringArray(change["affects"]).includes(contract.identity) && !isHypothetical(change),
      );
      if (covering.length > 0) {
        for (const change of covering) {
          coveredBy.add(typeof change["identity"] === "string" ? change["identity"] : contract.file);
        }
      } else {
        warnings.push({
          contract: contract.identity,
          changedPath: normalized,
          evidence: `${normalized} is under a path declared by ${contract.file}; no System Change in .srp/changes/ covers ${contract.identity}. Warning only, not a block: declare the change or record why it is compatible.`,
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

// ------------------------------------------------------- operation surface
// The four operations the internal MCP tools wrap (srp_generate,
// srp_apply, srp_preflight, srp_validate). Keeping them transport-free
// lets the server service, MCP toolkit and CLI share one implementation.

export const srpGenerate = generateProposal;
export const srpApply = applyProposal;
export const srpPreflight = preflight;
export const srpValidate = validateSrp;
