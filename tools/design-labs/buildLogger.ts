import { createLogger } from "vite";

// Both design labs serve their production assets from dist, with no runtime asset server.
export function buildLogger() {
  const logger = createLogger();
  const warnOnce = logger.warnOnce;
  logger.warnOnce = (message, options) => {
    if (message.includes("it will remain unchanged to be resolved at runtime")) {
      throw new Error(message.trim());
    }
    warnOnce(message, options);
  };
  return logger;
}
