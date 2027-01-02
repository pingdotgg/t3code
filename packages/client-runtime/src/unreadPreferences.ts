/**
 * Adds `changes` saved while `stored` could not be read. A stored list or object with entries
 * stays: the change was built without seeing them, so it would drop them. A row layout and its set
 * time go together, and only over an older one: the app may have applied an agent's layout again
 * that a later edit or reset had already replaced.
 */
export function addChangesToUnreadPreferences<Preferences extends object>(
  stored: Preferences,
  changes: Partial<Preferences>,
): Preferences {
  const layoutSetAt = (from: object) => String(Reflect.get(from, "threadRowLayoutSetAt") ?? "");
  const added = Object.entries(changes).filter(([key]) => {
    const isLayout = key === "threadRowLayout" || key === "threadRowLayoutSetAt";
    if (isLayout && layoutSetAt(changes) <= layoutSetAt(stored)) return false;
    const current: unknown = Reflect.get(stored, isLayout ? "threadRowLayout" : key);
    return typeof current !== "object" || current === null || Object.keys(current).length === 0;
  });
  return added.length === 0 ? stored : { ...stored, ...Object.fromEntries(added) };
}
