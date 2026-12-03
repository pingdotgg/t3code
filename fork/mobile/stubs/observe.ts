// Stands in for expo-observe (fork/mobile/metro.cjs): nothing is recorded or sent.
export const Observe = {
  configure(_options: object) {},
  async dispatchEvents() {},
  reportError(_error: unknown) {},
};
