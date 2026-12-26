/** The two pages people see: approving a connection, and the library (upload, open, delete). */
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { MediaListing } from "../../src/types.js";

export const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 960px; padding: 24px 16px 64px; background: light-dark(#faf9f5, #1f1e1d); color: light-dark(#141413, #faf9f5); font: 16px/1.5 system-ui, sans-serif; }
h1 { font-size: 24px; margin: 0 0 8px; } p { margin: 0 0 16px; }
.quiet { color: light-dark(#5e5d59, #b0aea5); font-size: 14px; }
.panel { padding: 16px; margin: 24px 0; border: 1px solid light-dark(#dedcd1, #40403c); border-radius: 12px; background: light-dark(#fff, #262624); }
.row { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
label { display: grid; gap: 4px; font-size: 14px; min-width: 0; max-width: 100%; }
input { width: 100%; }
input, button, .button { min-height: 44px; padding: 8px 14px; font: inherit; color: inherit; background: transparent; border: 1px solid light-dark(#b8b6aa, #5e5d59); border-radius: 8px; }
button, .button { cursor: pointer; text-decoration: none; display: inline-grid; place-items: center; }
.primary { background: light-dark(#141413, #faf9f5); color: light-dark(#fff, #141413); }
:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
ul { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 16px; }
li { display: grid; gap: 8px; align-content: start; min-width: 0; font-size: 14px; }
li a.view { display: grid; place-items: center; height: 160px; overflow: hidden; border-radius: 8px; background: light-dark(#f0eee6, #30302e); color: inherit; }
li img { width: 100%; height: 160px; object-fit: contain; }
li span { overflow-wrap: anywhere; } li div { display: flex; gap: 8px; } li button { padding: 4px 10px; font-size: 14px; }
`;

function page(title: string, body: string, opts: { status?: number; headers?: Headers; script?: string } = {}): Response {
  const nonce = crypto.randomUUID();
  const headers = opts.headers ?? new Headers();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  // No form-action: browsers apply it to the redirects after Allow too, which would block the way back to Claude.
  headers.set("content-security-policy", `default-src 'none'; img-src 'self'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style nonce="${nonce}">${CSS}</style></head><body><main>${body}</main>${opts.script ? `<script nonce="${nonce}">${opts.script}</script>` : ""}</body></html>`, { status: opts.status, headers });
}

export const messagePage = (title: string, text: string, status = 400): Response =>
  page(title, `<h1>${escape(title)}</h1><p>${escape(text)}</p><a class="button" href="/">Go to your library</a>`, { status });

export function consentPage(app: ConsentDescription, handle: string, headers: Headers): Response {
  const who = app.clientDomain ? `Published by <strong>${escape(app.clientDomain)}</strong>.` : "This app registered itself, so its name is not verified.";
  return page(`Connect ${app.clientName}`, `<div class="panel">
<h1>Let ${escape(app.clientName)} use Media MCP?</h1>
<p>It will be able to generate media on your Gemini key, up to your daily cap, and see your files.</p>
<p>${who} Access goes to <strong>${escape(app.redirectHost)}</strong>.${app.redirectIsLoopback ? " <strong>That is an app on your own computer. Continue only if you just started this from it.</strong>" : ""}</p>
<p class="quiet">Next, GitHub checks that it's you.</p>
<form method="post" class="row"><input type="hidden" name="handle" value="${escape(handle)}">
<button class="primary" name="decision" value="approve">Allow</button><button name="decision" value="deny">Don't allow</button></form></div>`, { headers });
}

export const signInPage = (): Response =>
  page("Media MCP", `<h1>Media MCP</h1><p>Your images, video and audio, made from Claude.</p><a class="button primary" href="/login">Sign in with GitHub</a>`);

const LIBRARY_SCRIPT = `
const status = document.getElementById("status");
document.getElementById("upload").addEventListener("submit", async (e) => {
  e.preventDefault();
  const files = [...document.getElementById("files").files], folder = document.getElementById("folder").value.trim();
  const button = e.target.querySelector("button"); button.disabled = true;
  try {
    for (const [i, file] of files.entries()) {
      status.textContent = "Uploading " + (i + 1) + " of " + files.length;
      const r = await fetch("/api/files?" + new URLSearchParams({ name: file.name, folder }), { method: "PUT", body: file });
      if (!r.ok) throw new Error(file.name + ": " + await r.text());
    }
    location.reload();
  } catch (err) { status.textContent = err.message; button.disabled = false; }
});
document.querySelector("ul")?.addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const path = b.closest("li").dataset.path;
  if (b.name === "copy") { await navigator.clipboard.writeText(path); b.textContent = "Copied"; return; }
  if (b.dataset.sure === undefined) { b.dataset.sure = ""; b.textContent = "Delete for good?"; return; }
  const r = await fetch("/api/files?" + new URLSearchParams({ path }), { method: "DELETE" });
  if (r.ok) b.closest("li").remove(); else b.textContent = "Couldn't delete";
});`;

export function libraryPage(files: (MediaListing & { url: string })[], usage: { used: string; warning?: string }): Response {
  const items = files.map((f) => `<li data-path="${escape(f.filePath)}">
<a class="view" href="${escape(f.url)}" target="_blank" rel="noopener">${f.kind === "image" ? `<img loading="lazy" src="${escape(f.url)}" alt="${escape(f.promptSnippet ?? f.filename)}">` : f.kind === "video" ? "Play video" : "Play audio"}</a>
<span>${escape(f.filePath)}</span><div><button name="copy">Copy path</button><button name="delete">Delete</button></div></li>`).join("");
  return page("Media library", `<h1>Media library</h1>
<p class="quiet">${escape(usage.used)}.${usage.warning ? ` ${escape(usage.warning)}` : ""}</p>
<form id="upload" class="panel"><p>Upload images or clips here, then tell Claude their path, or ask for "the image I just uploaded".</p>
<div class="row"><label>Files<input id="files" type="file" multiple required accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,audio/*,.json"></label>
<label>Reference folder (optional)<input id="folder" placeholder="such as my-mascot" maxlength="60"></label><button class="primary">Upload</button></div>
<p id="status" class="quiet" role="status"></p></form>
${items ? `<ul>${items}</ul>` : `<p>No files yet. Ask Claude to make something, or upload an image.</p>`}`, { script: LIBRARY_SCRIPT });
}
