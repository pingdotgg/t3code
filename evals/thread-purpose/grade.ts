export function passes(samples: readonly boolean[]) {
  return samples.filter(Boolean).length > samples.length / 2;
}
