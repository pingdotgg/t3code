import data from "emojibase-data/en/compact.json" with { type: "json" };

export const emojiOptions = data
  .filter((entry) => entry.order !== undefined)
  .sort((a, b) => a.order! - b.order!)
  .map(({ unicode, label, tags, group }) => ({
    group,
    value: unicode,
    label,
    search: [unicode, label, ...(tags ?? [])].join(" ").toLowerCase(),
  }));
