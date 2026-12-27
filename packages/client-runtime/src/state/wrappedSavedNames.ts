import { WRAPPED_MODEL_NAMES_VERSION, type WrappedHistory } from "@t3tools/contracts/wrapped";
import { wrappedModelName } from "@t3tools/shared/wrappedReport";

type SpendItem = NonNullable<WrappedHistory["spend"]>["items"][number];

export const hasCurrentWrappedNames = (history: WrappedHistory) =>
  history.namesRetired === 1 && (history.modelNames ?? 0) >= WRAPPED_MODEL_NAMES_VERSION;

const hasEveryCost = ({ spend }: WrappedHistory) =>
  spend?.byDay !== undefined && spend.items.every(({ d }) => d !== undefined);

/** A year from the server's own history that only lacks names given to models since. */
export const isCompleteWrappedYear = (saved: WrappedHistory) =>
  saved.fromThreads !== 1 && saved.namesRetired === 1 && hasEveryCost(saved);

/** A saved year from the server's own history that another read could add nothing to. */
export const isFinishedWrappedYear = (saved: WrappedHistory) =>
  isCompleteWrappedYear(saved) && hasCurrentWrappedNames(saved);

const groupBy = <T>(entries: ReadonlyArray<T>, keyOf: (entry: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return groups;
};

/**
 * A complete saved year with the names a new read has for what it left unnamed. The saved year
 * stays whole: the server only knows the threads, providers and aliases it has now, so a new read
 * can lack threads deleted since, and names of a provider removed since.
 */
export function fillWrappedModelNames(saved: WrappedHistory, read: WrappedHistory): WrappedHistory {
  const models = [...saved.models];
  const indexes = new Map(models.map(({ name }, index) => [wrappedModelName(name), index]));
  const nameOf = (history: WrappedHistory, index: number | undefined) => {
    const model = index === undefined ? undefined : history.models[index];
    return model && wrappedModelName(model.name);
  };
  const take = (index: number | undefined) => {
    const model = index === undefined ? undefined : read.models[index];
    if (model === undefined) return undefined;
    const name = wrappedModelName(model.name);
    const known = indexes.get(name);
    if (known !== undefined) return known;
    indexes.set(name, models.length);
    return models.push(model) - 1;
  };
  const at = (history: WrappedHistory, entry: { readonly t: number; readonly at: number }) =>
    `${history.threads[entry.t]}\n${entry.at}`;
  // One machine can have two events at one moment, and then neither says which is which.
  const only = <T>(group: ReadonlyArray<T> | undefined) =>
    group?.length === 1 ? group[0] : undefined;

  const readPrompts = groupBy(read.prompts, (prompt) => at(read, prompt));
  const prompts = saved.prompts.map((prompt) => {
    if (prompt.m !== undefined) return prompt;
    const m = take(only(readPrompts.get(at(saved, prompt)))?.m);
    return m === undefined ? prompt : { ...prompt, f: models[m]!.family, m };
  });

  const readTasks = groupBy(read.tasks, (task) => at(read, task));
  const tasks = saved.tasks.map((task) => {
    if (task.from !== undefined && task.to !== undefined) return task;
    const named = only(readTasks.get(at(saved, task)));
    const from = task.from ?? take(named?.from);
    const to = task.to ?? take(named?.to);
    return {
      t: task.t,
      at: task.at,
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    };
  });

  // Unnamed spend is one sum per thread and provider. It is what the models named since cost,
  // but only when they add up to it: a read can lack turns it has no rate for any more.
  const provider = (history: WrappedHistory, item: SpendItem) =>
    `${history.threads[item.t]}\n${item.d ?? ""}`;
  const readSpend = groupBy(read.spend?.items ?? [], (item) => provider(read, item));
  const savedSpend = groupBy(saved.spend?.items ?? [], (item) => provider(saved, item));
  const items = Array.from(savedSpend).flatMap(([key, group]) => {
    const named = readSpend.get(key) ?? [];
    if (group.every(({ m }) => m !== undefined) || named.some(({ m }) => m === undefined)) {
      return group;
    }
    const known = new Set(group.map(({ m }) => nameOf(saved, m)));
    const added = named.filter(({ m }) => !known.has(nameOf(read, m)));
    const unnamedUsd = group.reduce((sum, { m, usd }) => (m === undefined ? sum + usd : sum), 0);
    const addedUsd = added.reduce((sum, { usd }) => sum + usd, 0);
    if (Math.round(addedUsd * 100) !== Math.round(unnamedUsd * 100)) return group;
    return [
      ...group.filter(({ m }) => m !== undefined),
      ...added.map(({ m, usd }) => ({ ...group[0]!, m: take(m)!, usd })),
    ];
  });

  return {
    ...saved,
    models,
    prompts,
    tasks,
    ...(saved.spend === undefined ? {} : { spend: { ...saved.spend, items } }),
    // A read without the rates has no costs to name, so the next one tries again.
    ...(read.modelNames === undefined || (saved.spend !== undefined && read.spend === undefined)
      ? {}
      : { modelNames: read.modelNames }),
  };
}
