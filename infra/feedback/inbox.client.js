const inbox = document.querySelector("#inbox");
if (inbox) {
  const body = inbox.querySelector("tbody");
  const rows = Array.from(body.rows);
  const query = inbox.querySelector("input");
  const platform = inbox.querySelector("select");
  const sections = inbox.querySelectorAll("[data-section]");
  const sort = inbox.querySelector("#sort");
  const empty = inbox.querySelector(".empty");
  const reset = inbox.querySelector("#reset");
  const previous = inbox.querySelector("#prev");
  const next = inbox.querySelector("#next");
  const dialog = document.querySelector("#request");
  const size = 20;
  const view = new URLSearchParams(location.search).get("view");
  let section = [...sections].some((button) => button.dataset.section === view)
    ? view
    : inbox.dataset.start;
  function inboxUrl() {
    return "/review?view=" + section;
  }
  let descending = true;
  let page = 0;
  const formats = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  function localize(container) {
    for (const time of container.querySelectorAll("time")) {
      const date = new Date(time.dateTime);
      time.title = date.toLocaleString();
      time.textContent = formats.format(date);
    }
  }
  localize(document);

  function indexRows() {
    return new Map(
      rows.map((row) => {
        const link = row.querySelector("a");
        return [
          row,
          [
            link.textContent,
            row.querySelector(".submitter")?.textContent,
            link.pathname.split("/").pop(),
            row.dataset.commit,
          ]
            .join(" ")
            .toLowerCase(),
        ];
      }),
    );
  }
  let searchIndex = indexRows();
  const emptyText = {
    open: ["You’re all caught up", "New feedback will appear here."],
    review: ["No changes need review", "Verified changes appear here when they’re ready."],
    closed: ["No closed requests", "Completed and cancelled requests appear here."],
    tests: ["No deployment tests", "Deployment checks are kept separate from feedback."],
  };
  function render() {
    for (const button of sections) {
      button.setAttribute("aria-pressed", String(button.dataset.section === section));
    }
    inbox.querySelector(".refresh").href = inboxUrl();
    inbox.querySelector(".test-info").hidden = section !== "tests";
    const word = query.value.trim().toLowerCase();
    const filtering = Boolean(word || platform.value);
    let count = 0;
    const start = page * size;
    for (const row of rows) {
      const group = row.dataset.group;
      const match =
        (group === section || (section === "open" && group === "review")) &&
        (!platform.value || row.dataset.platform === platform.value) &&
        (!word || searchIndex.get(row).includes(word));
      row.hidden = !match || count < start || count >= start + size;
      if (match) count++;
    }
    empty.hidden = count !== 0;
    if (!count) {
      const [title, info] = filtering
        ? ["No matches", "Try a different search or platform."]
        : emptyText[section];
      empty.querySelector("h2").textContent = title;
      empty.querySelector("p").textContent = info;
      reset.hidden = !filtering;
    }
    previous.disabled = page === 0;
    next.disabled = count <= start + size;
    inbox.querySelector(".pager").hidden = count <= size;
    const range = count > size ? `${start + 1}–${Math.min(count, start + size)} of ` : "";
    const noun = section === "tests" ? "test" : "request";
    inbox.querySelector("#count").textContent = `${range}${count} ${noun}${count === 1 ? "" : "s"}`;
  }

  function firstPage() {
    page = 0;
    render();
  }
  function order() {
    rows.sort(
      (a, b) => (descending ? -1 : 1) * (Number(a.dataset.updated) - Number(b.dataset.updated)),
    );
    body.replaceChildren(...rows);
    sort.parentElement.setAttribute("aria-sort", descending ? "descending" : "ascending");
    firstPage();
  }
  order();
  for (const button of sections) {
    button.addEventListener("click", () => {
      section = button.dataset.section;
      history.replaceState(null, "", inboxUrl());
      firstPage();
    });
  }
  query.addEventListener("input", firstPage);
  platform.addEventListener("change", firstPage);
  reset.addEventListener("click", () => {
    query.value = platform.value = "";
    firstPage();
    query.focus();
  });
  for (const button of [previous, next]) {
    button.addEventListener("click", () => {
      page += button === next ? 1 : -1;
      render();
      inbox.querySelector("h1").scrollIntoView({ block: "start" });
    });
  }
  sort.addEventListener("click", () => {
    descending = !descending;
    order();
  });

  function closeOnBackdrop(modal) {
    modal.addEventListener("click", (event) => {
      if (event.target !== modal) return;
      const rect = modal.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        modal.close();
    });
  }
  function showRequest() {
    const close = dialog.querySelector("[data-close]");
    close.addEventListener("click", (event) => {
      event.preventDefault();
      dialog.close();
    });
    dialog.querySelector("[data-copy]").addEventListener("click", async () => {
      const toast = dialog.querySelector(".toast");
      try {
        await navigator.clipboard.writeText(location.href);
        toast.textContent = "Link copied";
      } catch {
        toast.textContent = "Copy the address in your browser";
      }
      toast.hidden = false;
      setTimeout(() => {
        toast.hidden = true;
      }, 2200);
    });
    const confirm = dialog.querySelector(".confirm");
    if (confirm) {
      closeOnBackdrop(confirm);
      const back = confirm.querySelector("[data-back]");
      back.addEventListener("click", () => confirm.close());
      confirm.querySelector("[data-preview]")?.addEventListener("click", () => confirm.close());
      const decline = confirm.querySelector('[value="decline"]');
      const preview = confirm.querySelector("[data-preview]");
      for (const button of dialog.querySelectorAll("[data-action]")) {
        button.addEventListener("click", () => {
          const rejecting = button.dataset.action === "decline";
          confirm.querySelector("h2").textContent = rejecting
            ? decline.textContent + "?"
            : "Approval preview";
          if (preview) {
            confirm.querySelector('[data-choice="approve"]').hidden = rejecting;
            preview.hidden = rejecting;
          }
          confirm.querySelector('[data-choice="decline"]').hidden = !rejecting;
          decline.hidden = !rejecting;
          back.hidden = !rejecting;
          confirm.showModal();
          (rejecting ? back : preview).focus();
        });
      }
    }
    for (const form of dialog.querySelectorAll("form")) {
      form.addEventListener("submit", (event) => {
        if (!event.submitter || event.submitter.hidden || dialog.hasAttribute("aria-busy")) {
          event.preventDefault();
          return;
        }
        dialog.setAttribute("aria-busy", "true");
        event.submitter.textContent =
          event.submitter.value === "publish" ? "Approving…" : "Saving…";
      });
    }
    if (!dialog.open) dialog.showModal();
    close.focus();
  }

  closeOnBackdrop(dialog);
  let pending;
  let opener;
  async function openRequest(path, push) {
    pending?.abort();
    const request = new AbortController();
    pending = request;
    body.setAttribute("aria-busy", "true");
    try {
      const response = await fetch(path + "?panel=1", {
        signal: request.signal,
        redirect: "error",
        cache: "no-store",
      });
      if (request.signal.aborted) return;
      if (!response.ok || !response.headers.has("x-feedback-panel")) {
        location.assign(path);
        return;
      }
      const html = await response.text();
      if (request.signal.aborted) return;
      // Only the authenticated same-origin route returns this header and escaped fragment.
      dialog.innerHTML = html;
      localize(dialog);
      if (push) history.pushState({ fromInbox: true }, "", path);
      showRequest();
    } catch {
      if (!request.signal.aborted) location.assign(path);
    } finally {
      if (pending === request) body.removeAttribute("aria-busy");
    }
  }

  body.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    const link = event.target.closest("tr")?.querySelector("a");
    if (!link || !window.getSelection().isCollapsed) return;
    event.preventDefault();
    opener = link;
    openRequest(link.pathname, true);
  });
  dialog.addEventListener("close", () => {
    dialog.replaceChildren();
    if (location.pathname !== "/review") {
      if (history.state?.fromInbox) history.back();
      else history.replaceState(null, "", inboxUrl());
    }
    opener?.focus({ preventScroll: true });
  });
  window.addEventListener("popstate", () => {
    pending?.abort();
    if (location.pathname === "/review") dialog.close();
    else openRequest(location.pathname, false);
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  let refreshing = false;
  async function refreshProgress() {
    const panel = dialog.querySelector(".panel-head");
    if (
      document.hidden ||
      refreshing ||
      body.hasAttribute("aria-busy") ||
      dialog.hasAttribute("aria-busy")
    )
      return;
    if (
      panel
        ? !panel.hasAttribute("data-waiting")
        : !rows.some((row) =>
            ["queued", "working", "verifying", "publishing"].includes(row.dataset.status),
          )
    )
      return;
    const path = location.pathname;
    refreshing = true;
    try {
      const response = await fetch(path + "?since=" + inbox.dataset.version, {
        redirect: "error",
        cache: "no-store",
      });
      if (response.status === 204 || !response.ok) return;
      const updated = new DOMParser().parseFromString(await response.text(), "text/html");
      if (location.pathname !== path || panel !== dialog.querySelector(".panel-head")) return;
      const list = updated.querySelector("#inbox");
      if (!list) {
        location.reload();
        return;
      }
      inbox.dataset.version = list.dataset.version;
      for (const tab of sections) {
        tab.querySelector("span").textContent = list.querySelector(
          `[data-section="${tab.dataset.section}"] span`,
        ).textContent;
      }
      rows.splice(0, rows.length, ...list.querySelectorAll("tbody tr"));
      searchIndex = indexRows();
      localize(list);
      const oldPage = page;
      order();
      if (oldPage > 0) {
        page = oldPage;
        render();
        if (!rows.some((row) => !row.hidden)) firstPage();
      }
      const replacement = updated.querySelector("#request");
      if (
        panel &&
        replacement.querySelector(".panel-head")?.dataset.updated !== panel.dataset.updated
      ) {
        const scroll = dialog.querySelector(".scroll").scrollTop;
        dialog.replaceChildren(...replacement.childNodes);
        localize(dialog);
        showRequest();
        dialog.querySelector(".scroll").scrollTop = scroll;
      }
    } catch {
      // A temporary outage should leave the current diff readable.
    } finally {
      refreshing = false;
    }
  }
  setInterval(refreshProgress, 10000);
  document.addEventListener("visibilitychange", refreshProgress);
  if (dialog.hasAttribute("data-active")) showRequest();
}
