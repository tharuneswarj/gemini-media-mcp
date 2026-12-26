/**
 * The pages people see: signing in, approving a connection, and the library.
 * They wear the look of the owner's own tools: near-black on white, hairlines, one blue, Geist.
 */
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { MediaKind } from "../../src/types.js";
import { LIBRARY_SCRIPT } from "./library-script.js";
import type { LibraryFile } from "./storage.js";

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
@font-face { font-family: Geist; font-weight: 400; font-display: swap; src: url(/fonts/geist-400.woff2) format("woff2"); }
@font-face { font-family: Geist; font-weight: 500; font-display: swap; src: url(/fonts/geist-500.woff2) format("woff2"); }
@font-face { font-family: Geist; font-weight: 600; font-display: swap; src: url(/fonts/geist-600.woff2) format("woff2"); }
:root {
  color-scheme: light dark;
  --ground: light-dark(#fafafa, #0a0a0b); --surface: light-dark(#fff, #141416); --fill: light-dark(#f1f1f3, #212125);
  --hairline: light-dark(#e8e8ea, #27272b); --line: light-dark(#d2d2d7, #3a3a41);
  --ink: light-dark(#111113, #f4f4f5); --ink-2: light-dark(#63636b, #a1a1aa); --on-ink: light-dark(#fff, #111113);
  --blue: light-dark(#1d4fd7, #86a8ff); --blue-soft: light-dark(#edf2ff, #17213d);
  --bad: light-dark(#bf251d, #ff8a82); --warn: light-dark(#8a5200, #f0b54d); --warn-fill: light-dark(#fff4de, #2b200c);
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--ground); color: var(--ink); font: 400 14px/20px Geist, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
h1 { margin: 0; font-size: 28px; line-height: 34px; font-weight: 600; letter-spacing: -0.9px; }
h2 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; letter-spacing: -0.2px; }
p { margin: 0; } strong { font-weight: 600; }
a { color: inherit; text-decoration: none; }
button, input { font: inherit; color: inherit; margin: 0; }
svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
[hidden] { display: none !important; }
.quiet { color: var(--ink-2); font-size: 13px; line-height: 18px; }
.button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 36px; padding: 0 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font-weight: 500; white-space: nowrap; cursor: pointer; }
.button:hover { background: var(--fill); }
.button.solid { background: var(--ink); border-color: var(--ink); color: var(--on-ink); }
.button.solid:hover { opacity: 0.88; }
.button.flat { border-color: transparent; background: none; color: var(--ink-2); padding: 0 10px; }
.button.flat:hover { background: var(--fill); color: var(--ink); }
.button.bad { color: var(--bad); }
.button:disabled { opacity: 0.5; cursor: default; }

.door { min-height: 100dvh; display: grid; place-items: center; padding: 24px 16px; }
.door > div { width: 100%; max-width: 380px; padding: 24px; display: grid; gap: 20px; background: var(--surface); border: 1px solid var(--hairline); border-radius: 12px; }
.door .mark { width: 44px; height: 44px; display: grid; place-items: center; border-radius: 8px; background: var(--fill); }
.door .mark svg { width: 22px; height: 22px; }
.door .words { display: grid; gap: 6px; }
.door .button { height: 44px; width: 100%; }
.door form { display: grid; gap: 8px; }
.facts { margin: 0; border-top: 1px solid var(--hairline); }
.facts div { display: flex; justify-content: space-between; gap: 16px; padding: 11px 0; border-bottom: 1px solid var(--hairline); }
.facts dt { color: var(--ink-2); } .facts dd { margin: 0; font-weight: 500; text-align: right; overflow-wrap: anywhere; }
.warning { padding: 10px 12px; border-radius: 8px; background: var(--warn-fill); color: var(--warn); }

.page { max-width: 1240px; margin: 0 auto; padding: 32px 40px 80px; display: grid; gap: 20px; }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.head > div { flex: 1; min-width: 180px; }
.up { color: var(--ink-2); } a.up:hover { color: var(--ink); }
.segments { justify-self: start; display: flex; padding: 3px; gap: 2px; border-radius: 9px; background: var(--fill); }
.segments a { display: grid; place-items: center; height: 30px; padding: 0 12px; border-radius: 6px; color: var(--ink-2); font-weight: 500; }
.segments [aria-current] { background: var(--surface); color: var(--ink); box-shadow: 0 0 0 1px var(--line); }
.folders, .grid { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
.folders a { display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 0 14px; background: var(--surface); border: 1px solid var(--hairline); border-radius: 12px; }
.folders a:hover { background: var(--fill); } .folders svg { color: var(--ink-2); }
.folders .name { flex: 1; -webkit-line-clamp: 1; }
.grid li { position: relative; min-width: 0; background: var(--surface); border: 1px solid var(--hairline); border-radius: 12px; overflow: hidden; }
.grid li:has(:checked) { border-color: var(--blue); box-shadow: 0 0 0 1px var(--blue); }
.view { position: relative; display: grid; place-items: center; width: 100%; padding: 0; border: 0; aspect-ratio: 4 / 3; background: var(--fill); color: var(--ink-2); overflow: hidden; cursor: pointer; }
.view:focus-visible { outline-offset: -2px; border-radius: 12px; }
.view img, .view video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.view > svg { width: 28px; height: 28px; }
.play { position: relative; display: grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; background: var(--surface); color: var(--ink); }
.pick { position: absolute; top: 0; left: 0; display: grid; place-items: center; width: 44px; height: 44px; cursor: pointer; }
.pick input { width: 18px; height: 18px; accent-color: var(--blue); cursor: pointer; }
@media (hover: hover) { .pick { opacity: 0; } li:hover .pick, .pick:focus-within, .picking .pick { opacity: 1; } }
.about { padding: 12px 14px; display: grid; gap: 2px; }
.name { font-weight: 500; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; }
.round { width: 44px; height: 44px; padding: 0; border-radius: 50%; }
.bar { position: fixed; left: 50%; bottom: max(16px, env(safe-area-inset-bottom)); translate: -50% 0; max-width: calc(100vw - 16px); display: flex; align-items: center; gap: 6px; padding: 8px 8px 8px 16px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
.bar strong { white-space: nowrap; margin-right: 6px; }
#viewer { width: 100vw; height: 100dvh; max-width: none; max-height: none; padding: 0; border: 0; border-radius: 0; background: var(--ground); overflow: hidden; }
#viewer[open] { display: grid; grid-template-rows: minmax(0, 1fr) auto; }
.stage { display: grid; place-items: center; min-height: 0; padding: 16px 76px; }
.stage > * { max-width: 100%; max-height: 100%; min-width: 0; min-height: 0; object-fit: contain; }
.stage audio { width: min(520px, 100%); }
#close, #back, #next { position: absolute; } #close { top: 16px; right: 16px; }
#back, #next { top: calc(50% - 60px); } #back { left: 16px; } #next { right: 16px; }
.details { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 24px; padding: 14px 20px max(14px, env(safe-area-inset-bottom)); background: var(--surface); border-top: 1px solid var(--hairline); }
.details > div:first-child { flex: 1; min-width: 260px; }
#v-name { font-weight: 500; max-height: 60px; overflow: auto; overflow-wrap: anywhere; }
.acts { display: flex; flex-wrap: wrap; gap: 8px; }
.empty { padding: 64px 16px; display: grid; gap: 12px; justify-items: center; text-align: center; border: 1px solid var(--hairline); border-radius: 12px; background: var(--surface); }
.sheet { width: min(440px, calc(100vw - 32px)); padding: 20px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); color: inherit; }
.sheet::backdrop { background: rgba(10, 10, 11, 0.45); }
.sheet form { display: grid; gap: 16px; }
.drop { display: grid; place-items: center; gap: 6px; min-height: 132px; padding: 16px; border: 1px dashed var(--line); border-radius: 8px; text-align: center; cursor: pointer; overflow-wrap: anywhere; }
.drop:hover, .drop.over { background: var(--blue-soft); border-color: var(--blue); }
.drop:focus-within { outline: 2px solid var(--blue); outline-offset: 2px; }
.drop input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.field { display: grid; gap: 6px; font-weight: 500; font-size: 13px; }
.field input { width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--ground); font-size: 14px; font-weight: 400; }
.ends { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
@media (max-width: 640px) {
  .page { padding: 20px 16px 64px; gap: 16px; }
  .button, .segments a { height: 44px; }
  .field input { height: 44px; font-size: 16px; }
  .grid, .folders { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .wide { display: none; }
  .about { padding: 10px; }
  .stage { padding: 68px 0 8px; } #back { left: 8px; } #next { right: 8px; }
  .details { padding-inline: 12px; } .acts .button, .bar .button { padding: 0 11px; } .bar { gap: 2px; padding-left: 12px; } .bar .round { padding: 0; }
  .bar .button:not(.round) svg, #v-copy svg, #v-move svg { display: none; }
}
`;

const ICONS = {
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  audio: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  upload: '<path d="M12 3v12M17 8l-5-5-5 5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
  leave: '<path d="m16 17 5-5-5-5M21 12H9M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>',
  copy: '<rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/>',
  open: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  download: '<path d="M12 15V3M7 10l5 5 5-5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  play: '<path d="M7 4v16l13-8z"/>',
  trash: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>',
};
const icon = (name: keyof typeof ICONS) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

function page(title: string, body: string, opts: { status?: number; headers?: Headers; script?: string } = {}): Response {
  const nonce = crypto.randomUUID();
  const headers = opts.headers ?? new Headers();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  // No form-action: browsers apply it to the redirects after Allow too, which would block the way back to Claude.
  headers.set("content-security-policy", `default-src 'none'; img-src 'self'; media-src 'self'; font-src 'self'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style nonce="${nonce}">${CSS}</style></head><body>${body}${opts.script ? `<script nonce="${nonce}">${opts.script}</script>` : ""}</body></html>`, { status: opts.status, headers });
}

/** A single card in the middle of the page. */
const door = (title: string, body: string, opts?: Parameters<typeof page>[2]) =>
  page(title, `<main class="door"><div><span class="mark">${icon("image")}</span>${body}</div></main>`, opts);

export const messagePage = (title: string, text: string, status = 400): Response =>
  door(title, `<div class="words"><h2>${escape(title)}</h2><p class="quiet">${escape(text)}</p></div><a class="button" href="/">Go to Media</a>`, { status });

export const signInPage = (): Response =>
  door("Media", `<div class="words"><h1>Media</h1><p class="quiet">Images, video and audio made with Claude</p></div><a class="button solid" href="/login">Sign in with Google</a>`);

export function consentPage(app: ConsentDescription, handle: string, headers: Headers): Response {
  return door(`Connect ${app.clientName}`, `<div class="words"><h2>Connect ${escape(app.clientName)} to Media?</h2>
<p class="quiet">It can make media on your Gemini key, up to your daily cap, and see your files.</p></div>
<dl class="facts"><div><dt>Published by</dt><dd>${app.clientDomain ? escape(app.clientDomain) : "Not verified"}</dd></div><div><dt>Access goes to</dt><dd>${escape(app.redirectHost)}</dd></div></dl>
${app.redirectIsLoopback ? `<p class="warning">That is an app on your own computer. Continue only if you just started this from it.</p>` : ""}
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
<button class="button solid" name="decision" value="approve">Allow and sign in with Google</button><button class="button flat" name="decision" value="deny">Don't allow</button></form>`, { headers });
}

const size = (bytes: number) => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

interface Library {
  files: LibraryFile[]; folders: { name: string; count: number }[]; usage: { used: string; warning?: string };
  /** The open folder, or "" for the top, which shows the folders and the files in none of them. */
  folder: string; kind?: MediaKind; more?: number; timeZone: string;
}

export function libraryPage({ files, folders, usage, folder, kind, more, timeZone }: Library): Response {
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone });
  const href = (query: Record<string, string | number | undefined>) => {
    const set = Object.entries(query).filter(([, v]) => v).map(([k, v]) => [k, String(v)]);
    return escape(set.length ? `/?${new URLSearchParams(set)}` : "/");
  };
  const preview = (f: LibraryFile) =>
    f.kind === "image" ? `<img loading="lazy" src="${escape(f.thumbnail)}" alt="">` : f.kind === "video" ? `<video preload="metadata" muted playsinline tabindex="-1" src="${escape(f.url)}#t=0.1"></video><span class="play">${icon("play")}</span>` : icon("audio");
  const items = files.map((f) => {
    const filename = f.path.split("/").at(-1) ?? f.path, name = f.prompt || filename, about = `${day.format(f.created)} · ${size(f.size)}`;
    return `<li data-path="${escape(f.path)}" data-kind="${f.kind}" data-url="${escape(f.url)}" data-name="${escape(name)}" data-about="${escape([about, f.model].filter(Boolean).join(" · "))}">
<button class="view" name="view" aria-label="Preview ${escape(name.slice(0, 100))}">${preview(f)}</button>
<label class="pick"><input type="checkbox" aria-label="Select ${escape(filename)}"></label>
<div class="about"><p class="name" title="${escape(filename)}">${escape(name)}</p><p class="quiet">${escape(about)}</p></div></li>`;
  }).join("");
  const tabs: [MediaKind | undefined, string][] = [[undefined, "All"], ["image", "Images"], ["video", "Videos"], ["audio", "Audio"]];
  return page(folder || "Media", `<main class="page">
<header class="head"><div><h1>${folder ? `<a class="up" href="${href({ kind })}">Media</a> <span class="up">/</span> ${escape(folder)}` : "Media"}</h1><p class="quiet">${escape(usage.used)}</p></div>
<button class="button solid" data-upload>${icon("upload")}Upload</button>
<form method="post" action="/logout"><button class="button" aria-label="Log out">${icon("leave")}<span class="wide">Log out</span></button></form></header>
${usage.warning ? `<p class="warning">${escape(usage.warning)}</p>` : ""}
<nav class="segments" aria-label="Kind">${tabs.map(([k, label]) => `<a href="${href({ folder, kind: k })}"${k === kind ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav>
${!folder && folders.length ? `<ul class="folders">${folders.map((f) => `<li><a href="${href({ folder: f.name, kind })}">${icon("folder")}<span class="name">${escape(f.name)}</span><span class="quiet">${f.count}</span></a></li>`).join("")}</ul>` : ""}
${items ? `<ul class="grid">${items}</ul>` : `<div class="empty"><h2>${kind || (!folder && folders.length) ? "Nothing here" : "No files yet"}</h2><button class="button" data-upload>Upload a file</button></div>`}
${more ? `<a class="button" href="${href({ folder, kind, show: more })}">Show older files</a>` : ""}
</main>
<div class="bar" id="bar" hidden><strong id="count"></strong><button class="button flat" id="all">Select all</button><button class="button" id="move">${icon("folder")}Move</button><button class="button" id="remove">${icon("trash")}<span>Delete</span></button><button class="button flat round" id="clear" aria-label="Clear selection">${icon("close")}</button></div>
<dialog id="viewer" aria-label="Preview"><div class="stage" id="stage"></div>
<button class="button round" id="close" aria-label="Close">${icon("close")}</button><button class="button round" id="back" aria-label="Previous">${icon("left")}</button><button class="button round" id="next" aria-label="Next">${icon("right")}</button>
<div class="details"><div><p id="v-name"></p><p class="quiet" id="v-about"></p></div><div class="acts"><a class="button solid" id="v-download">${icon("download")}Download</a><a class="button" id="v-open" target="_blank" rel="noopener">${icon("open")}Open</a><button class="button" id="v-copy">${icon("copy")}<span>Copy path</span></button><button class="button" id="v-move">${icon("folder")}Move</button><button class="button" id="v-remove">${icon("trash")}<span>Delete</span></button></div></div></dialog>
<dialog id="mover" class="sheet" aria-labelledby="mover-title"><form method="dialog"><h2 id="mover-title">Move to a folder</h2>
<label class="field">Folder<input id="target" list="folder-names" maxlength="60" autocomplete="off" placeholder="Choose one or type a new name"></label>
<p class="quiet" id="move-status" role="status"></p><div class="ends">${folder ? `<button class="button flat" type="button" id="out">Take out of ${escape(folder)}</button>` : ""}<button class="button flat" type="button" data-close>Cancel</button><button class="button solid" id="do-move">Move</button></div></form></dialog>
<dialog id="upload" class="sheet" aria-labelledby="upload-title"><form method="dialog"><h2 id="upload-title">Upload</h2>
<label class="drop" id="drop">${icon("upload")}<span id="chosen">Choose files or drop them here</span><input id="files" type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,audio/*,.json"></label>
<label class="field">Folder, optional<input id="folder" list="folder-names" value="${escape(folder)}" maxlength="60" autocomplete="off"></label>
<p id="status" class="quiet" role="status"></p>
<div class="ends"><button class="button flat" type="button" data-close>Cancel</button><button class="button solid" id="send" disabled>Upload</button></div></form></dialog>
<datalist id="folder-names">${folders.map((f) => `<option value="${escape(f.name)}"></option>`).join("")}</datalist>`, { script: LIBRARY_SCRIPT });
}
