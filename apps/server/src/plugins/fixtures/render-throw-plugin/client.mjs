export const slots = {
  sidebar: () => null,
  main: () => {
    throw new Error("Simulated main slot render crash");
  },
};
