import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import type { TeamRelayPersonCard } from "@t3tools/contracts/teamRelayPeople";

export function pingDirectory(
  overview: TeamRelayChatOverview,
  cards: readonly TeamRelayPersonCard[] = [],
) {
  const byKey = new Map(cards.map((card) => [card.pubkey, card]));
  const people = overview.people
    .filter((person) => !person.bot && !person.sameAs)
    .map((person) => {
      const card = byKey.get(person.pubkey);
      const title = card?.title ?? "";
      const department = card?.department?.name ?? "";
      const name = card?.preferredName || card?.name || person.displayName;
      return {
        pubkey: person.pubkey,
        name,
        title,
        department,
        search: [name, person.displayName, card?.name, title, department].join(" ").toLowerCase(),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const values = (key: "department" | "title") =>
    [...new Set(people.map((p) => p[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return { people, departments: values("department"), titles: values("title") };
}

export function matchingPeople(
  directory: ReturnType<typeof pingDirectory>,
  query: string,
  department: string,
  title: string,
) {
  const words = query.trim().toLowerCase().replace(/^@/u, "").split(/\s+/u);
  return directory.people.filter(
    (p) =>
      (!department || department === p.department) &&
      (!title || title === p.title) &&
      words.every((w) => p.search.includes(w)),
  );
}
