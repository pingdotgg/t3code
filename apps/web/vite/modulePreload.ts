// Preloading the full chat graph queues the environment request behind every script.
// Fetch the layout and ChatView together and let the browser follow their imports.
export function resolveModulePreloads(filename: string, deps: string[]): string[] {
  if (!filename.startsWith("assets/_chat-")) return deps;
  const chatView = deps.find((dep) => dep.startsWith("assets/ChatView-"));
  return chatView ? [filename, chatView] : deps;
}
