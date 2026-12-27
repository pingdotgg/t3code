import { WRAPPED_MODEL_NAMES_VERSION, type WrappedHistory } from "@t3tools/contracts/wrapped";
import { wrappedModelName } from "@t3tools/shared/wrappedReport";

export const hasCurrentWrappedNames = (history: WrappedHistory) =>
  history.namesRetired === 1 && (history.modelNames ?? 0) >= WRAPPED_MODEL_NAMES_VERSION;

const hasEveryCost = ({ spend }: WrappedHistory) =>
  spend?.byDay !== undefined && spend.items.every(({ d }) => d !== undefined);

/** A saved year from the server's own history that another read could add nothing to. */
export const isFinishedWrappedYear = (saved: WrappedHistory) =>
  saved.fromThreads !== 1 && hasCurrentWrappedNames(saved) && hasEveryCost(saved);

/**
 * What a new read of a saved year leaves the client with. A read without the rates has no costs,
 * so it does not replace a saved year that has them, and the next read tries again.
 */
export const refreshWrappedYear = (history: WrappedHistory, saved: WrappedHistory) =>
  hasEveryCost(saved) && !hasEveryCost(history) ? saved : keepWrappedModelNames(history, saved);

/** One value per key, or none for a key whose entries disagree. */
function unambiguous<T, V>(
  entries: ReadonlyArray<T>,
  keyOf: (entry: T) => string,
  valueOf: (entry: T) => V,
  isSame: (a: V, b: V) => boolean,
) {
  const byKey = new Map<string, { readonly value: V } | null>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const value = valueOf(entry);
    const known = byKey.get(key);
    const agrees = known === undefined || (known !== null && isSame(known.value, value));
    byKey.set(key, agrees ? { value } : null);
  }
  return (key: string) => byKey.get(key)?.value;
}

/**
 * A year read again, with the model names its saved copy had and the new read lacks. A server
 * names models from the providers and aliases it has now, so a provider removed since the year
 * was saved would otherwise take its models' names with it.
 */
function keepWrappedModelNames(history: WrappedHistory, saved: WrappedHistory): WrappedHistory {
  const models = [...history.models];
  const indexes = new Map(models.map(({ name }, index) => [wrappedModelName(name), index]));
  const keep = (index: number | undefined) => {
    const model = index === undefined ? undefined : saved.models[index];
    if (model === undefined) return undefined;
    const name = wrappedModelName(model.name);
    const known = indexes.get(name);
    if (known !== undefined) return known;
    indexes.set(name, models.length);
    return models.push(model) - 1;
  };
  const at = (threads: ReadonlyArray<string>, entry: { readonly t: number; readonly at: number }) =>
    `${threads[entry.t]}\n${entry.at}`;

  const savedPrompt = unambiguous(
    saved.prompts,
    (prompt) => at(saved.threads, prompt),
    (prompt) => prompt.m,
    (a, b) => a === b,
  );
  const prompts = history.prompts.map((prompt) => {
    if (prompt.m !== undefined) return prompt;
    const m = keep(savedPrompt(at(history.threads, prompt)));
    return m === undefined ? prompt : { ...prompt, f: models[m]!.family, m };
  });

  const savedTask = unambiguous(
    saved.tasks,
    (task) => at(saved.threads, task),
    (task) => task,
    (a, b) => a.from === b.from && a.to === b.to,
  );
  const tasks = history.tasks.map((task) => {
    if (task.from !== undefined && task.to !== undefined) return task;
    const old = savedTask(at(history.threads, task));
    const from = task.from ?? keep(old?.from);
    const to = task.to ?? keep(old?.to);
    return {
      t: task.t,
      at: task.at,
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    };
  });

  // Spend is a sum per thread, model and provider. An unnamed sum takes the saved name only when
  // everything that provider ran in the thread had that one name.
  const provider = (threads: ReadonlyArray<string>, item: { readonly t: number; d?: string }) =>
    `${threads[item.t]}\n${item.d ?? ""}`;
  const savedSpend = unambiguous(
    saved.spend?.items ?? [],
    (item) => provider(saved.threads, item),
    (item) => item.m,
    (a, b) => a === b,
  );
  const items = new Map<string, NonNullable<WrappedHistory["spend"]>["items"][number]>();
  for (const item of history.spend?.items ?? []) {
    const m = item.m ?? keep(savedSpend(provider(history.threads, item)));
    const key = `${item.t}\n${m ?? ""}\n${item.d ?? ""}`;
    const known = items.get(key);
    items.set(key, {
      ...item,
      ...(m === undefined ? {} : { m }),
      usd: known === undefined ? item.usd : Math.round((known.usd + item.usd) * 100) / 100,
    });
  }

  return {
    ...history,
    models,
    prompts,
    tasks,
    ...(history.spend === undefined
      ? {}
      : { spend: { ...history.spend, items: Array.from(items.values()) } }),
  };
}
