// @effect-diagnostics nodeBuiltinImport:off - Pure name helpers ported from LS Manager; hashing and path math only.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { LabServantRefusal } from "@t3tools/contracts";

const PREFIX = "labservant.";

const invalid = () => new LabServantRefusal({ reason: "invalid-name" });

/** A checkout folder name: lowercase letters, numbers, dots or hyphens, starting with a letter. */
export function environmentName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(value) ||
    value.length > 48
  )
    throw invalid();
  return value;
}

/** Accepts `haarlem` or `labservant.haarlem` and returns `labservant.haarlem`. */
export function canonicalEnvironmentName(value: unknown): string {
  const input = environmentName(value);
  const city = input.startsWith(PREFIX) ? input.slice(PREFIX.length) : input;
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(city)) throw invalid();
  return environmentName(PREFIX + city);
}

export function shortName(name: string): string {
  return name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name;
}

export function branchName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/#-]*$/.test(value) ||
    value.includes("..") ||
    value.endsWith("/") ||
    value.endsWith(".lock") ||
    value.length > 160
  )
    throw new LabServantRefusal({ reason: "invalid-branch" });
  return value;
}

/** The only place an environment checkout may live: directly inside the managed root. */
export function managedPath(root: string, name: string): string {
  const path = NodePath.resolve(root, environmentName(name));
  if (NodePath.dirname(path) !== NodePath.resolve(root)) throw invalid();
  return path;
}

/** Every database LabServant creates starts with this prefix and an ownership hash. */
export function databaseName(name: string, id: string, suffix = ""): string {
  const base = `lsm_${environmentName(name).replace(/[.-]/g, "_").slice(0, 25)}_${NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 10)}`;
  const result = base + suffix;
  if (!/^[a-z0-9_]+$/.test(result) || result.length > 64) throw invalid();
  return result;
}

/** True when a database name belongs to this environment record. */
export function ownsDatabase(name: string, id: string, database: string): boolean {
  const base = databaseName(name, id);
  return (database === base || database.startsWith(`${base}_`)) && /^[a-z0-9_]+$/.test(database);
}

const cities = [
  "amsterdam",
  "antwerp",
  "athens",
  "auckland",
  "austin",
  "barcelona",
  "basel",
  "berlin",
  "bern",
  "bilbao",
  "bologna",
  "bordeaux",
  "boston",
  "braga",
  "bristol",
  "bruges",
  "brussels",
  "budapest",
  "cairo",
  "cambridge",
  "chicago",
  "cologne",
  "copenhagen",
  "delft",
  "denver",
  "dublin",
  "edinburgh",
  "eindhoven",
  "florence",
  "geneva",
  "ghent",
  "glasgow",
  "gothenburg",
  "groningen",
  "hamburg",
  "helsinki",
  "istanbul",
  "kyoto",
  "leiden",
  "lisbon",
  "ljubljana",
  "london",
  "lyon",
  "madrid",
  "malmo",
  "melbourne",
  "milan",
  "montreal",
  "munich",
  "nantes",
  "naples",
  "nice",
  "oslo",
  "oxford",
  "palermo",
  "paris",
  "porto",
  "prague",
  "reykjavik",
  "riga",
  "rome",
  "rotterdam",
  "salzburg",
  "seattle",
  "seoul",
  "seville",
  "singapore",
  "stockholm",
  "sydney",
  "tallinn",
  "tokyo",
  "toronto",
  "turin",
  "utrecht",
  "valencia",
  "vancouver",
  "venice",
  "vienna",
  "vilnius",
  "warsaw",
  "york",
  "zurich",
];

/** A free city name; past the list, a city with a short random suffix. */
export function generateName(used: Iterable<string>): string {
  const taken = new Set(used);
  const available = cities.map((city) => PREFIX + city).filter((name) => !taken.has(name));
  if (available.length > 0) return available[NodeCrypto.randomInt(available.length)]!;
  let name: string;
  do
    name = `${PREFIX}${cities[NodeCrypto.randomInt(cities.length)]}-${NodeCrypto.randomUUID().slice(0, 4)}`;
  while (taken.has(name));
  return name;
}
