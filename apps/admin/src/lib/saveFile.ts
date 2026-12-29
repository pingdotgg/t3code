/** A link cannot carry the session token, so the page fetches the file and hands it over. */
export const saveFile = (fileName: string, content: string, format: "csv" | "json") => {
  const type = format === "csv" ? "text/csv" : "application/json";
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
};
