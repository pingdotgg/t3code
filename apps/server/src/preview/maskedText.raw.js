(() => {
  const values = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot);
      const field = element.localName === "input" || element.localName === "textarea";
      if (!field && !element.isContentEditable) continue;
      const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
      if (element.type !== "password" && (dots === "none" || dots === "")) continue;
      // Raw as page text shows it, and normalized as the tree does.
      for (const value of field
        ? [element.value, element.defaultValue]
        : [element.textContent ?? ""])
        values.push(
          value,
          value
            .replace(/[\u200b\u00ad]/g, "")
            .trim()
            .replace(/\s+/g, " "),
        );
    }
  };
  visit(document);
  return [...new Set(values.filter((value) => value.trim()))];
})();
