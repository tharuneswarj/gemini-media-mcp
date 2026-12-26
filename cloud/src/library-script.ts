/** What runs in the browser on the library page. Its elements are in libraryPage(). */
export const LIBRARY_SCRIPT = String.raw`
const $ = (id) => document.getElementById(id);
const grid = document.querySelector(".grid"), viewer = $("viewer"), mover = $("mover"), upload = $("upload");
const cards = () => [...(grid?.children ?? [])];
const picked = () => cards().filter((li) => li.querySelector("input").checked);
const change = async (method, paths, folder) => {
  for (let i = 0; i < paths.length; i += 100) {
    const r = await fetch("/api/files", { method, headers: { "content-type": "application/json" }, body: JSON.stringify({ paths: paths.slice(i, i + 100), folder }) });
    if (!r.ok) throw new Error(await r.text());
  }
};
for (const b of document.querySelectorAll("[data-close]")) b.addEventListener("click", () => b.closest("dialog").close());

/* Deleting asks once more on the button itself. */
const sureThen = (button, act) => {
  const label = button.querySelector("span");
  let timer;
  const reset = () => { clearTimeout(timer); button.classList.remove("bad"); label.textContent = "Delete"; };
  button.addEventListener("click", async () => {
    if (!button.classList.contains("bad")) { button.classList.add("bad"); label.textContent = "Delete for good?"; timer = setTimeout(reset, 4000); return; }
    reset(); button.disabled = true;
    try { await act(); } catch { label.textContent = "Couldn't delete"; } finally { button.disabled = false; }
  });
  return reset;
};

/* Selecting */
const showBar = () => {
  const n = picked().length;
  $("bar").hidden = !n; $("count").textContent = n + " selected"; grid?.classList.toggle("picking", !!n);
};
grid?.addEventListener("change", showBar);
$("clear").addEventListener("click", () => { for (const li of cards()) li.querySelector("input").checked = false; showBar(); });
$("all").addEventListener("click", () => { for (const li of cards()) li.querySelector("input").checked = true; showBar(); });
sureThen($("remove"), async () => { await change("DELETE", picked().map((li) => li.dataset.path)); location.reload(); });

/* Moving */
let moving = [];
const askMove = (paths) => { moving = paths; $("target").value = ""; $("move-status").textContent = ""; mover.showModal(); };
const doMove = async (folder) => { try { await change("PATCH", moving, folder); location.reload(); } catch (err) { $("move-status").textContent = err.message; } };
$("move").addEventListener("click", () => askMove(picked().map((li) => li.dataset.path)));
$("out")?.addEventListener("click", () => doMove(""));
mover.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); const name = $("target").value.trim(); if (name) doMove(name); else $("target").focus(); });

/* The preview */
let current;
const resetDelete = sureThen($("v-remove"), async () => {
  const gone = current, neighbour = gone.nextElementSibling ?? gone.previousElementSibling;
  await change("DELETE", [gone.dataset.path]);
  gone.remove(); showBar();
  if (neighbour) show(neighbour); else location.reload();
});
const show = (li) => {
  current = li;
  const { kind, url, name, about, path } = li.dataset, media = document.createElement(kind === "image" ? "img" : kind);
  if (kind === "image") media.alt = name; else { media.controls = true; media.autoplay = true; media.playsInline = true; }
  media.src = url;
  $("stage").replaceChildren(media);
  $("v-name").textContent = name; $("v-about").textContent = about;
  $("v-open").href = url; $("v-download").href = url; $("v-download").download = path.split("/").at(-1);
  $("back").disabled = !li.previousElementSibling; $("next").disabled = !li.nextElementSibling;
  resetDelete();
  const after = li.nextElementSibling;
  if (after?.dataset.kind === "image") new Image().src = after.dataset.url;
};
const step = (way) => { const li = way < 0 ? current.previousElementSibling : current.nextElementSibling; if (li) show(li); };
grid?.addEventListener("click", (e) => {
  const view = e.target.closest(".view"); if (!view) return;
  show(view.closest("li")); viewer.showModal(); history.pushState({ viewer: true }, "");
});
/* The browser's Back button closes the preview, as people expect on a phone. */
viewer.addEventListener("close", () => { $("stage").replaceChildren(); if (history.state?.viewer) history.back(); current?.querySelector(".view").focus(); });
addEventListener("popstate", () => { if (viewer.open) viewer.close(); });
$("close").addEventListener("click", () => viewer.close());
$("back").addEventListener("click", () => step(-1));
$("next").addEventListener("click", () => step(1));
viewer.addEventListener("keydown", (e) => {
  if (e.target.matches("video, audio")) return; // there the arrows seek
  if (e.key === "ArrowLeft") step(-1); else if (e.key === "ArrowRight") step(1);
});
let from;
$("stage").addEventListener("touchstart", (e) => { from = e.touches.length === 1 ? e.touches[0] : undefined; }, { passive: true });
$("stage").addEventListener("touchend", (e) => {
  const to = e.changedTouches[0], x = from && to.clientX - from.clientX;
  if (from && (visualViewport?.scale ?? 1) < 1.05 && Math.abs(x) > 50 && Math.abs(x) > Math.abs(to.clientY - from.clientY)) step(x > 0 ? -1 : 1);
}, { passive: true });
$("v-copy").addEventListener("click", async () => {
  const label = $("v-copy").querySelector("span");
  await navigator.clipboard.writeText(current.dataset.path);
  label.textContent = "Copied"; setTimeout(() => { label.textContent = "Copy path"; }, 1500);
});
$("v-move").addEventListener("click", () => askMove([current.dataset.path]));

/* Uploading */
const input = $("files"), drop = $("drop"), send = $("send"), status = $("status");
const chosen = () => { const n = input.files.length; $("chosen").textContent = !n ? "Choose files or drop them here" : n === 1 ? input.files[0].name : n + " files"; send.disabled = !n; };
for (const b of document.querySelectorAll("[data-upload]")) b.addEventListener("click", () => upload.showModal());
input.addEventListener("change", chosen);
addEventListener("dragover", (e) => {
  if (!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  if (!document.querySelector("dialog[open]")) upload.showModal();
  drop.classList.add("over");
});
addEventListener("dragleave", (e) => { if (!e.relatedTarget) drop.classList.remove("over"); });
addEventListener("drop", (e) => {
  if (!e.dataTransfer.files.length) return;
  e.preventDefault(); drop.classList.remove("over");
  if (upload.open) { input.files = e.dataTransfer.files; chosen(); }
});
upload.querySelector("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const files = [...input.files], folder = $("folder").value.trim();
  send.disabled = true;
  try {
    for (const [i, file] of files.entries()) {
      status.textContent = "Uploading " + (i + 1) + " of " + files.length;
      const r = await fetch("/api/files?" + new URLSearchParams({ name: file.name, folder }), { method: "PUT", body: file });
      if (!r.ok) throw new Error(file.name + ": " + await r.text());
    }
    location.href = folder ? "/?" + new URLSearchParams({ folder }) : "/";
  } catch (err) { status.textContent = err.message; send.disabled = false; }
});
`;
