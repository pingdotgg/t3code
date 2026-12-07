import type { LanGroupId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

// Groups that alert only when someone @s me; kept on this machine.
const MENTIONS_ONLY_KEY = "t3code:lan-group:mentions-only";
const MentionsOnlyGroups = Schema.Array(Schema.String);
const NONE: ReadonlyArray<string> = [];

export function isMentionsOnly(groupId: LanGroupId): boolean {
  return readLocalStorageValue(MENTIONS_ONLY_KEY, NONE, MentionsOnlyGroups).includes(groupId);
}

export function useMentionsOnly(groupId: LanGroupId): [boolean, (on: boolean) => void] {
  const [groups, setGroups] = useLocalStorage(MENTIONS_ONLY_KEY, NONE, MentionsOnlyGroups);
  const set = (on: boolean) =>
    setGroups((current) => [...current.filter((id) => id !== groupId), ...(on ? [groupId] : [])]);
  return [groups.includes(groupId), set];
}
