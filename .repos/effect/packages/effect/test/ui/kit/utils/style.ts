export const declared = (style: string | undefined): Record<string, string> => {
  const values: Record<string, string> = {}
  for (const declaration of (style ?? "").split(";")) {
    const colon = declaration.indexOf(":")
    if (colon > 0) {
      values[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1)
        .trim()
    }
  }
  return values
}
