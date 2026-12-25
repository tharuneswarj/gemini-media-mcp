/** The result card. Reads jobs through the server's app-only tools; never starts paid work itself. */
import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { CardAction, CardFile, CardJob } from "../src/tools/card.js";

const POLL_MS = 4_000;
const MAX_POLL_FAILURES = 5;
const CHUNKS = [500 * 1024, 90 * 1024]; // some hosts cap a tool result near 150,000 characters
const ASK_BEFORE_BYTES = 40 * 1024 * 1024;

const root = document.getElementById("root") as HTMLElement;
const app = new App({ name: "media-card", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const loaded = new Map<string, Promise<Blob>>();
const shown = new Map<string, string>(); // job id → last drawn state, so a poll doesn't restart playback
let generation = 0;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", "", label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 10_485_760 ? 1 : 0)} MB`;

async function readChunks(jobId: string, index: number, file: CardFile, chunk: number, onProgress: (share: number) => void): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  while (offset < file.size) {
    const r = await app.callServerTool({ name: "media_card_file", arguments: { job_id: jobId, index, offset, length: chunk } });
    const data = (r.structuredContent as { data?: string } | undefined)?.data;
    if (r.isError || !data) throw new Error("The file could not be read.");
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    parts.push(bytes);
    offset += bytes.length;
    onProgress(offset / file.size);
  }
  return new Blob(parts, { type: file.mimeType });
}

function load(jobId: string, index: number, file: CardFile, onProgress: (share: number) => void): Promise<Blob> {
  const key = `${jobId}/${index}`;
  let blob = loaded.get(key);
  if (!blob) {
    blob = readChunks(jobId, index, file, CHUNKS[0], onProgress).catch(() => readChunks(jobId, index, file, CHUNKS[1], onProgress));
    blob.catch(() => loaded.delete(key));
    loaded.set(key, blob);
  }
  return blob;
}

const asDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

function mediaBox(job: CardJob, index: number, file: CardFile): HTMLElement {
  const box = el("div", "media");
  const waiting = (text: string, busy = true) => el("div", `wait ${job.kind}${busy ? " busy" : ""}`, text);
  const failed = () => box.replaceChildren(waiting(`Can't show this here. The file is saved at ${file.filePath}`, false));

  const show = async () => {
    const note = waiting(`Loading ${megabytes(file.size)}`);
    box.replaceChildren(note);
    try {
      const blob = await load(job.job_id, index, file, (share) => { note.textContent = `Loading ${Math.round(share * 100)}%`; });
      const media = job.kind === "image" ? el("img") : el(job.kind);
      if (media instanceof HTMLImageElement) media.alt = job.prompt;
      else {
        media.controls = true;
        media.setAttribute("aria-label", job.prompt);
        if (media instanceof HTMLVideoElement) media.playsInline = true;
      }
      // Some hosts allow only data: here, others only blob:. Try the lighter one first.
      media.addEventListener("error", () => {
        media.addEventListener("error", failed, { once: true });
        asDataUrl(blob).then((url) => { media.src = url; }, failed);
      }, { once: true });
      media.src = URL.createObjectURL(blob);
      box.replaceChildren(media);
    } catch {
      failed();
    }
  };

  if (file.size > ASK_BEFORE_BYTES) {
    const ask = waiting("", false);
    ask.append(button(`Load ${megabytes(file.size)}`, () => void show()));
    box.append(ask);
  } else void show();
  return box;
}

function actions(job: CardJob): HTMLElement[] {
  const row = el("div", "actions");
  const note = el("p", "note");
  const ask = async (action: CardAction) => {
    row.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    const r = await app.sendMessage({ role: "user", content: [{ type: "text", text: action.message }] }).catch(() => ({ isError: true }));
    note.textContent = r.isError ? "That didn't reach the chat. You can type the request instead." : "Asked Claude in the chat.";
    if (r.isError) row.querySelectorAll("button").forEach((b) => { b.disabled = false; });
  };
  const main = () => {
    row.replaceChildren();
    const extend = job.extend;
    if (extend?.length) row.append(button("Extend", () => {
      row.replaceChildren(...extend.map((a) => button(a.label, () => void ask(a))), button("Back", main));
    }));
    const variants = job.variants;
    if (variants) row.append(button(variants.label, () => void ask(variants)));
    const edit = job.edit;
    if (edit) row.append(button("Edit", async () => {
      const ok = await app.updateModelContext({ content: [{ type: "text", text: edit.context }] }).then((r) => !(r as { isError?: boolean }).isError, () => false);
      note.textContent = ok ? edit.hint : "Tell Claude in the chat what to change.";
    }));
    if (job.kind !== "audio" && !root.classList.contains("many") && app.getHostContext()?.availableDisplayModes?.includes("fullscreen")) {
      const expand = button("Expand", async () => {
        const full = app.getHostContext()?.displayMode === "fullscreen";
        await app.requestDisplayMode({ mode: full ? "inline" : "fullscreen" }).catch(() => undefined);
      });
      expand.className = "expand";
      row.append(expand);
    }
  };
  main();
  return row.childElementCount ? [row, note] : [];
}

function draw(job: CardJob): HTMLElement {
  const card = el("article");
  card.dataset.job = job.job_id;
  if (job.error) card.append(el("p", "error", job.error));
  else if (job.state !== "complete") {
    const box = el("div", "media");
    box.append(el("div", `wait busy ${job.kind}`, job.state === "retrying" ? "Google is busy, trying again" : `Making your ${job.kind === "audio" ? "audio" : job.kind}`));
    card.append(box);
  }
  job.files.forEach((file, i) => card.append(mediaBox(job, i, file)));
  card.append(el("p", "prompt", job.prompt));
  const meta = el("p", "meta");
  meta.append(el("span", "", job.details));
  if (job.state !== "failed") meta.append(el("b", "", `About ${job.cost}`));
  card.append(meta);
  if (job.files.length) card.append(...actions(job));
  return card;
}

function render(jobs: CardJob[]): void {
  root.classList.toggle("many", jobs.length > 1);
  for (const job of jobs) {
    if (shown.get(job.job_id) === job.state) continue;
    shown.set(job.job_id, job.state);
    const next = draw(job);
    const old = root.querySelector(`[data-job="${CSS.escape(job.job_id)}"]`);
    if (old) old.replaceWith(next);
    else root.append(next);
  }
}

function message(text: string, className = "note"): void {
  shown.clear();
  root.replaceChildren(el("p", className, text));
}

async function follow(jobIds: string[]): Promise<void> {
  const mine = ++generation;
  shown.clear();
  let failures = 0;
  while (mine === generation) {
    try {
      const r = await app.callServerTool({ name: "media_card_state", arguments: { job_ids: jobIds } });
      const jobs = (r.structuredContent as { jobs?: CardJob[] } | undefined)?.jobs;
      if (r.isError || !jobs) throw new Error("no state");
      if (mine !== generation) return;
      failures = 0;
      if (!jobs.length) return message("This result is no longer in the media server's history.");
      if (!shown.size) root.replaceChildren();
      render(jobs);
      if (jobs.every((j) => j.state === "complete" || j.state === "failed")) return;
    } catch {
      if (++failures >= MAX_POLL_FAILURES) return message("Can't reach the media server. The file still saves to your media folder.", "error");
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

app.ontoolinput = () => message("Starting");
app.ontoolresult = (result) => {
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";
  if (result.isError) return message(text, "error");
  try {
    const { job_id, job_ids } = JSON.parse(text) as { job_id?: string; job_ids?: string[] };
    const ids = job_ids ?? (job_id ? [job_id] : []);
    if (ids.length) return void follow(ids);
  } catch { /* not a job result */ }
  message("Nothing to show for this result.");
};

function applyContext(ctx: McpUiHostContext): void {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.displayMode) document.body.classList.toggle("fullscreen", ctx.displayMode === "fullscreen");
  const s = ctx.safeAreaInsets;
  if (s) document.body.style.padding = `${s.top}px ${s.right}px ${s.bottom}px ${s.left}px`;
}
app.onhostcontextchanged = applyContext;

await app.connect();
applyContext(app.getHostContext() ?? {});
