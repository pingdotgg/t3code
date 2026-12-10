export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  const kbText = kb.toFixed(kb < 10 ? 1 : 0);
  if (Number(kbText) < 1024) return `${kbText} KB`;
  const mb = bytes / (1024 * 1024);
  const mbText = mb.toFixed(mb < 10 ? 1 : 0);
  if (Number(mbText) < 1024) return `${mbText} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
