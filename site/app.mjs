import { apiUrl, selectDownloads, macCopy, releasePageUrl } from "./releases.mjs";

function updateRelease(release) {
  const downloads = selectDownloads(release);
  document.querySelectorAll("[data-download]").forEach((link) => {
    const url = downloads[link.dataset.download];
    if (url) {
      link.href = url;
      link.removeAttribute("aria-disabled");
    } else {
      link.removeAttribute("href");
      link.setAttribute("aria-disabled", "true");
    }
  });
  document.querySelectorAll("[data-version]").forEach((label) => {
    label.textContent = release.tag_name;
  });
  document.querySelectorAll("[data-release]").forEach((link) => {
    link.href = releasePageUrl(release);
  });
  const mac = macCopy(downloads);
  document.querySelector('[data-availability="windows"]').textContent = downloads.windows
    ? "PREVIEW AVAILABLE"
    : "NOT IN THIS RELEASE YET";
  document.querySelector('[data-availability="mac"]').textContent = mac.status;
  document.querySelector("[data-mac-note]").textContent = mac.note;
  document.querySelector("[data-mac-faq]").textContent = mac.faq;
}

// The generated page already contains verified links when GitHub is unavailable or rate-limited.
fetch(apiUrl, {
  signal: AbortSignal.timeout(5000),
  headers: { Accept: "application/vnd.github+json" },
})
  .then((response) => {
    if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
    return response.json();
  })
  .then(updateRelease)
  .catch(() => {});
