[...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")].map(
  (timing) => ({
    url: timing.name,
    initiator: timing.initiatorType,
    status: timing.responseStatus,
    endedAt: performance.timeOrigin + timing.startTime + timing.duration,
  }),
);
