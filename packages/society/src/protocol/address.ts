import { isId } from "./ids.ts";

/**
 * Addresses are the human-readable handles agents use for each other:
 * `human`, `system`, `master`, `<project>`, `<project>/<specialist>`, and for specialists
 * spawned outside any project, `master/<specialist>`. Internally every agent also has a stable
 * `agt_` id, so an address can be renamed without losing history.
 */

/** Top-level words that can never be a project slug, because they name fixed participants. */
export const RESERVED_ADDRESSES = ["human", "system", "master"] as const;
export type ReservedAddress = (typeof RESERVED_ADDRESSES)[number];

/** Reserved words that can own specialists directly, when those specialists have no project. */
export const SPECIALIST_OWNERS = ["master"] as const;
export type SpecialistOwner = (typeof SPECIALIST_OWNERS)[number];

export function isSpecialistOwner(value: string): value is SpecialistOwner {
  return (SPECIALIST_OWNERS as readonly string[]).includes(value);
}

// Slugs are lowercase words joined by single hyphens; that keeps addresses typeable, URL-safe
// once encoded, and usable unchanged in branch names and worktree folders.
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MAX_LENGTH = 48;

export function isValidSlug(value: string): boolean {
  return value.length > 0 && value.length <= SLUG_MAX_LENGTH && SLUG.test(value);
}

export function isReservedAddress(value: string): value is ReservedAddress {
  return (RESERVED_ADDRESSES as readonly string[]).includes(value);
}

/** A slug that can name a project: valid, and not one of the reserved top-level words. */
export function isValidProjectSlug(value: string): boolean {
  return isValidSlug(value) && !isReservedAddress(value);
}

/**
 * Turns free text (a project name, a task title) into a valid slug, for deriving addresses.
 * Returns null when nothing usable is left, so callers choose their own fallback.
 * Uniqueness is the registry's job, not this function's.
 */
export function slugify(text: string): string | null {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : null;
}

export type ParsedAddress =
  | { kind: "human"; address: "human" }
  | { kind: "system"; address: "system" }
  | { kind: "master"; address: "master" }
  | { kind: "project"; address: string; project: string }
  | {
      kind: "specialist";
      address: string;
      /** The first segment: a project slug, or `master` for a project-less specialist. */
      namespace: string;
      /** The project slug, or null when the namespace is `master`. */
      project: string | null;
      specialist: string;
    };

export class AddressError extends Error {
  override name = "AddressError";
}

/** Parses an address, or returns null if it is not well formed. */
export function tryParseAddress(value: string): ParsedAddress | null {
  if (value === "human") return { kind: "human", address: "human" };
  if (value === "system") return { kind: "system", address: "system" };
  if (value === "master") return { kind: "master", address: "master" };

  const parts = value.split("/");
  if (parts.length === 1) {
    const project = parts[0] ?? "";
    return isValidProjectSlug(project) ? { kind: "project", address: value, project } : null;
  }
  if (parts.length === 2) {
    const namespace = parts[0] ?? "";
    const specialist = parts[1] ?? "";
    // Reserved words only matter at the top level; `my-project/master` is unambiguous.
    if (!isValidSlug(specialist)) return null;
    if (isSpecialistOwner(namespace)) {
      return { kind: "specialist", address: value, namespace, project: null, specialist };
    }
    if (!isValidProjectSlug(namespace)) return null;
    return { kind: "specialist", address: value, namespace, project: namespace, specialist };
  }
  return null;
}

export function parseAddress(value: string): ParsedAddress {
  const parsed = tryParseAddress(value);
  if (!parsed) throw new AddressError(`Not a valid address: ${JSON.stringify(value)}`);
  return parsed;
}

export function isValidAddress(value: string): boolean {
  return tryParseAddress(value) !== null;
}

export function projectAddress(projectSlug: string): string {
  if (!isValidProjectSlug(projectSlug)) {
    throw new AddressError(`Not a valid project slug: ${projectSlug}`);
  }
  return projectSlug;
}

/**
 * A specialist's address under `namespace`: its project's slug, or `master` when the specialist
 * was spawned by the master outside any project.
 */
export function specialistAddress(namespace: string, specialistSlug: string): string {
  if (!isSpecialistOwner(namespace) && !isValidProjectSlug(namespace)) {
    throw new AddressError(`Not a valid project slug or specialist owner: ${namespace}`);
  }
  if (!isValidSlug(specialistSlug)) {
    throw new AddressError(`Not a valid specialist slug: ${specialistSlug}`);
  }
  return `${namespace}/${specialistSlug}`;
}

/**
 * Whether `value` names an agent: a valid agent address (`master`, a project, a specialist) or
 * an `agt_` id. `human` and `system` are not agents.
 */
export function isAgentRef(value: string): boolean {
  if (isId("agent", value)) return true;
  if (value === "human" || value === "system") return false;
  return isValidAddress(value);
}

/**
 * Whether `value` can be the recipient of `send`: agent-to-agent only. Valid agent addresses
 * and `agt_` ids pass; `human` and `system` are strictly rejected (use `notify_human` for the
 * user, and `system` only ever sends).
 */
export function isAgentRecipient(value: string): boolean {
  if (isId("agent", value)) return true;
  if (value === "human" || value === "system") return false;
  return isValidAddress(value);
}
