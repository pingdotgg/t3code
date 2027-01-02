/** React Native's task queue, which Node does not have. */
Object.assign(globalThis, {
  nativeRuntimeScheduler: {
    unstable_NormalPriority: 3,
    unstable_LowPriority: 4,
    unstable_scheduleCallback: (_priority: number, task: () => void) => setTimeout(task, 0),
  },
});
