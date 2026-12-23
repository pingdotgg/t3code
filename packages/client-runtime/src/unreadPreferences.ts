/**
 * Adds `changes` saved while `stored` could not be read. A stored list or object with entries
 * stays: the change was built without seeing them, so it would drop them. A row layout's set time
 * goes with its layout, or a layout that was not applied would count as applied.
 */
export function addChangesToUnreadPreferences<Preferences extends object>(
  stored: Preferences,
  changes: Partial<Preferences>,
): Preferences {
  const added = Object.entries(changes).filter(([key]) => {
    const current: unknown = Reflect.get(
      stored,
      key === "threadRowLayoutSetAt" ? "threadRowLayout" : key,
    );
    return typeof current !== "object" || current === null || Object.keys(current).length === 0;
  });
  return added.length === 0 ? stored : { ...stored, ...Object.fromEntries(added) };
}
