/**
 * What SCIM 2.0 (RFC 7643 and 7644) puts on the wire, as Okta and Microsoft Entra ID speak it.
 * Attributes this server has no place for are ignored: both send dozens that nobody mapped away.
 */
import { CabriCodeSsoMappedRole } from "@t3tools/contracts/cabricodeAdmin";
import * as Schema from "effect/Schema";

export const SCIM_PATH = "/v1/scim/v2";
export const scimBaseUrl = (publicOrigin: string) => `${publicOrigin}${SCIM_PATH}`;

export const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
/** Holds `mappedRole`: what the group makes its members in the organization. */
export const GROUP_ROLE_SCHEMA = "urn:cabricode:params:scim:schemas:extension:role:1.0:Group";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

export class ScimError extends Schema.TaggedError<ScimError>()("ScimError", {
  status: Schema.Int,
  detail: Schema.String,
  scimType: Schema.optional(
    Schema.Literals([
      "invalidFilter",
      "invalidPath",
      "invalidSyntax",
      "invalidValue",
      "noTarget",
      "uniqueness",
    ]),
  ),
}) {
  override get message(): string {
    return this.detail;
  }
}
export const isScimError = Schema.is(ScimError);

type ScimType = NonNullable<ScimError["scimType"]>;
const invalid = (scimType: ScimType, detail: string) =>
  new ScimError({ status: 400, scimType, detail });
export const invalidValue = (detail: string) => invalid("invalidValue", detail);
export const notFound = (what: string) =>
  new ScimError({ status: 404, detail: `${what} not found.` });

export const errorBody = ({ status, scimType, detail }: ScimError) => ({
  schemas: [ERROR_SCHEMA],
  // A string, by RFC 7644.
  status: String(status),
  ...(scimType && { scimType }),
  detail,
});

// Lists

export const MAX_RESULTS = 200;

export interface Page {
  readonly startIndex: number;
  readonly count: number;
}

const wholeNumber = (text: string | null, fallback: number) => {
  if (text === null) return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw invalidValue("startIndex and count are whole numbers.");
  return value;
};
export const readPage = (query: URLSearchParams): Page => ({
  // The RFC reads anything lower as these.
  startIndex: Math.max(1, wholeNumber(query.get("startIndex"), 1)),
  count: Math.min(MAX_RESULTS, Math.max(0, wholeNumber(query.get("count"), MAX_RESULTS))),
});

export const listBody = (
  resources: ReadonlyArray<object>,
  { totalResults, startIndex }: { readonly totalResults: number; readonly startIndex: number },
) => ({
  schemas: [LIST_SCHEMA],
  totalResults,
  startIndex,
  itemsPerPage: resources.length,
  Resources: resources,
});

const EQUALS = /^\s*([\w.$]+(?:\[type eq "work"\]\.value)?)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/iu;

/** The one comparison a filter makes, which is all that Okta and Entra ID look people up with. */
export const readFilter = <Name extends string>(
  query: URLSearchParams,
  names: ReadonlyArray<Name>,
): { readonly name: Name; readonly value: string } | undefined => {
  const filter = query.get("filter");
  if (filter === null) return undefined;
  const [, attribute = "", literal = ""] = EQUALS.exec(filter) ?? [];
  const wanted = attribute.toLowerCase().replace('[type eq "work"]', "");
  const name = names.find((candidate) => candidate.toLowerCase() === wanted);
  const value = parseJson(literal);
  if (name === undefined || typeof value !== "string" || UNSTORABLE.test(value)) {
    throw invalid("invalidFilter", `Supported filters: ${names.join(", ")}, each with eq "...".`);
  }
  return { name, value };
};

// Values

/** PostgreSQL keeps no NUL, and no name has a line break. */
const UNSTORABLE = /\p{Cc}/u;
export const isStorable = (text: string) => !UNSTORABLE.test(text);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const parseBody = (text: string): Readonly<Record<string, unknown>> => {
  const body = parseJson(text);
  if (!isRecord(body)) throw invalid("invalidSyntax", "The body has to be a JSON object.");
  return body;
};

const readText = (value: unknown, what: string, maxLength: number): string => {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "" || text.length > maxLength || !isStorable(text)) {
    throw invalidValue(`${what} has to be a text of at most ${maxLength} characters.`);
  }
  return text;
};
const isBlank = (value: unknown) =>
  value == null || (typeof value === "string" && value.trim() === "");
const readExternalId = (value: unknown) =>
  isBlank(value) ? null : readText(value, "externalId", 512);

/** Entra ID sends "True" and "False" unless its application was told otherwise. */
const readActive = (value: unknown): boolean => {
  const text = String(value).toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  throw invalidValue("active has to be true or false.");
};

const readUserName = (value: unknown): string => {
  const address = readText(value, "userName", 320).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(address)) {
    throw invalidValue("userName has to be the person's email address.");
  }
  return address;
};

// Operations

type Attribute = readonly [name: string, value: unknown];
type Resource = Readonly<Record<string, unknown>>;

/** Names compare without their case, and may carry the schema they are from. */
const attributeName = (path: string) =>
  path
    .trim()
    .toLowerCase()
    .replace(/^urn:ietf:params:scim:schemas:core:2\.0:(user|group):/u, "");

const ROLE_ATTRIBUTE = `${GROUP_ROLE_SCHEMA}:mappedRole`.toLowerCase();
/** What may come as an object, and what then joins its name to those inside. */
const NESTED: Readonly<Record<string, string>> = {
  name: ".",
  [GROUP_ROLE_SCHEMA.toLowerCase()]: ":",
};

const attributesOf = (value: unknown, path?: string): ReadonlyArray<Attribute> => {
  if (path === undefined) {
    if (!isRecord(value))
      throw invalid("invalidSyntax", "An operation without a path sets an object.");
    return Object.entries(value).flatMap(([name, child]) => attributesOf(child, name));
  }
  const name = attributeName(path);
  const separator = Object.hasOwn(NESTED, name) ? NESTED[name] : undefined;
  return separator !== undefined && isRecord(value)
    ? Object.entries(value).map(([key, child]) => [
        `${name}${separator}${key.toLowerCase()}`,
        child,
      ])
    : [[name, value]];
};

export interface Operation {
  readonly op: "add" | "replace" | "remove";
  readonly path?: string;
  readonly value: unknown;
}
const isOp = Schema.is(Schema.Literals(["add", "replace", "remove"]));

/** What creating or replacing something with this body does. */
export const replaceWith = (body: Resource): ReadonlyArray<Operation> => [
  { op: "replace", value: body },
];

export const readOperations = (body: Resource): ReadonlyArray<Operation> => {
  const sent = Object.entries(body).find(([name]) => name.toLowerCase() === "operations")?.[1];
  if (!Array.isArray(sent) || sent.length === 0) {
    throw invalid("invalidSyntax", "Operations has to list what to change.");
  }
  return sent.map((entry: unknown): Operation => {
    const { op, path, value } = isRecord(entry) ? entry : {};
    const kind = typeof op === "string" ? op.toLowerCase() : op;
    if (!isOp(kind)) throw invalid("invalidSyntax", "op has to be add, replace or remove.");
    if (path != null && typeof path !== "string") {
      throw invalid("invalidPath", "path has to be a text.");
    }
    if (isBlank(path)) {
      if (kind === "remove") throw invalid("noTarget", "remove needs a path.");
      return { op: kind, value };
    }
    return { op: kind, path: path!, value };
  });
};

// Users

/** What is absent stays as it is. */
export interface UserChanges {
  readonly active?: boolean;
  readonly userName?: string;
  readonly externalId?: string | null;
  /** From the name the account has now. */
  readonly rename?: (current: string) => string;
}

const MAX_NAME_LENGTH = 200;
/** Only the whole name is stored: its first word counts as the given name. */
export const splitName = (name: string) => {
  const [givenName = "", ...rest] = name.trim().split(/\s+/u);
  return { givenName, familyName: rest.join(" ") };
};

export const readUserChanges = (operations: ReadonlyArray<Operation>): UserChanges => {
  const sent = new Map(
    operations.flatMap(({ op, path, value }) =>
      op === "remove" ? [[attributeName(path!), null] as const] : attributesOf(value, path),
    ),
  );
  const nameOf = (attribute: string) => {
    const value = sent.get(attribute);
    return isBlank(value) ? undefined : readText(value, attribute, MAX_NAME_LENGTH);
  };
  const whole = nameOf("displayname") ?? nameOf("name.formatted");
  const [givenName, familyName] = [nameOf("name.givenname"), nameOf("name.familyname")];
  const active = sent.get("active");
  return {
    ...(active != null && { active: readActive(active) }),
    ...(sent.has("username") && { userName: readUserName(sent.get("username")) }),
    ...(sent.has("externalid") && { externalId: readExternalId(sent.get("externalid")) }),
    ...(whole !== undefined
      ? { rename: () => whole }
      : (givenName !== undefined || familyName !== undefined) && {
          rename: (current: string) => {
            const parts = splitName(current);
            return `${givenName ?? parts.givenName} ${familyName ?? parts.familyName}`.trim();
          },
        }),
  };
};

// Groups

export interface GroupState {
  readonly displayName: string;
  readonly externalId: string | null;
  readonly mappedRole: CabriCodeSsoMappedRole;
  readonly memberIds: ReadonlySet<string>;
}
export const NEW_GROUP: GroupState = {
  displayName: "",
  externalId: null,
  mappedRole: "member",
  memberIds: new Set(),
};

const readMemberIds = (value: unknown): ReadonlyArray<string> =>
  [value].flat().map((entry: unknown) => {
    const id = isRecord(entry) ? entry.value : entry;
    if (typeof id !== "string" || id === "" || !isStorable(id)) {
      throw invalidValue("A member needs the id of a user as its value.");
    }
    return id;
  });

const isMappedRole = Schema.is(CabriCodeSsoMappedRole);
const readMappedRole = (value: unknown): CabriCodeSsoMappedRole => {
  if (value == null) return "member";
  if (isMappedRole(value)) return value;
  throw invalidValue("mappedRole has to be admin, member or viewer.");
};

const ONE_MEMBER = /^members\[\s*value\s+eq\s+("(?:[^"\\]|\\.)*")\s*\]$/iu;

const changeMembers = (
  held: ReadonlySet<string>,
  op: Operation["op"],
  value: unknown,
): ReadonlySet<string> => {
  if (op === "remove") {
    return value == null ? new Set() : held.difference(new Set(readMemberIds(value)));
  }
  const named = new Set(readMemberIds(value ?? []));
  return op === "add" ? held.union(named) : named;
};

const setGroupAttribute = (
  group: GroupState,
  op: Operation["op"],
  [name, value]: Attribute,
): GroupState => {
  switch (name) {
    case "displayname":
      return { ...group, displayName: readText(value, "displayName", 256) };
    case "externalid":
      return { ...group, externalId: readExternalId(value) };
    case "members":
      return { ...group, memberIds: changeMembers(group.memberIds, op, value) };
    case ROLE_ATTRIBUTE:
      return { ...group, mappedRole: readMappedRole(value) };
    default:
      // Passing over this one would report someone as removed who is not.
      if (name.startsWith("members")) {
        throw invalid("invalidPath", 'Members are named with members[value eq "..."].');
      }
      return group;
  }
};

export const changeGroup = (
  group: GroupState,
  operations: ReadonlyArray<Operation>,
): GroupState => {
  let next = group;
  for (const { op, path, value } of operations) {
    const one = path === undefined ? undefined : ONE_MEMBER.exec(path.trim())?.[1];
    if (one !== undefined) {
      if (op !== "remove")
        throw invalid("invalidPath", "Only remove takes a single member's path.");
      next = setGroupAttribute(next, op, ["members", [parseJson(one)]]);
      continue;
    }
    const attributes: ReadonlyArray<Attribute> =
      op === "remove" ? [[attributeName(path!), value]] : attributesOf(value, path);
    for (const attribute of attributes) next = setGroupAttribute(next, op, attribute);
  }
  if (next.displayName === "") throw invalidValue("A group needs a displayName.");
  return next;
};
