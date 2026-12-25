/**
 * The full-screen image editor: paint an area or sketch on the image, say what to change, pick a
 * shape or a transparent background, press Apply, and go again on the result.
 */
import type { CardJob } from "../src/tools/card.js";
import { app, button, el, finished, load, MAX_POLL_FAILURES, pause, readJobs } from "./shared.js";

type Size = "1K" | "2K" | "4K";
type Tool = "area" | "sketch";
interface Stroke { tool: Tool; width: number; points: [number, number][] } // all as shares of the image's width and height

const POLL_MS = 2_000;
// Google's limits for a hard mask's base image. Anything else goes as a red-marked copy instead.
const MASK_MIN_SIDE = 512, MASK_MAX_SIDE = 2048, MASK_MAX_RATIO = 8;
const MARKED_MAX_SIDE = 1536;
const RED = "#ff2d2d";

export function strokePath(g: CanvasRenderingContext2D, s: Stroke, w: number, h: number): void {
  g.lineCap = g.lineJoin = "round";
  g.lineWidth = s.width * w;
  g.beginPath();
  s.points.forEach(([x, y], i) => (i ? g.lineTo(x * w, y * h) : g.moveTo(x * w, y * h)));
  if (s.points.length === 1) g.lineTo(s.points[0][0] * w + 0.01, s.points[0][1] * h);
  g.stroke();
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = el("canvas");
  c.width = Math.round(w);
  c.height = Math.round(h);
  return [c, c.getContext("2d") as CanvasRenderingContext2D];
}

/** Areas are drawn on their own layer first, so crossing strokes don't get darker. */
function drawMarks(g: CanvasRenderingContext2D, strokes: Stroke[], w: number, h: number): void {
  const areas = strokes.filter((s) => s.tool === "area");
  if (areas.length) {
    const [layer, lg] = canvas(w, h);
    lg.strokeStyle = RED;
    areas.forEach((s) => strokePath(lg, s, w, h));
    g.globalAlpha = 0.45;
    g.drawImage(layer, 0, 0);
    g.globalAlpha = 1;
  }
  g.strokeStyle = RED;
  strokes.filter((s) => s.tool === "sketch").forEach((s) => strokePath(g, s, w, h));
}

function markup(image: ImageBitmap, strokes: Stroke[], shapeChanges: boolean): { mask?: string; marked?: string } {
  if (!strokes.length) return {};
  const { width: w, height: h } = image;
  const [short, long] = [Math.min(w, h), Math.max(w, h)];
  const maskable = short >= MASK_MIN_SIDE && long <= MASK_MAX_SIDE && long / short <= MASK_MAX_RATIO;
  if (maskable && !shapeChanges && strokes.every((s) => s.tool === "area")) {
    const [c, g] = canvas(w, h);
    g.fillRect(0, 0, w, h);
    g.strokeStyle = "#fff";
    strokes.forEach((s) => strokePath(g, s, w, h));
    return { mask: c.toDataURL("image/png").split(",")[1] };
  }
  const scale = Math.min(1, MARKED_MAX_SIDE / long);
  const [c, g] = canvas(w * scale, h * scale);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(image, 0, 0, c.width, c.height);
  drawMarks(g, strokes, c.width, c.height);
  return { marked: c.toDataURL("image/jpeg", 0.88).split(",")[1] };
}

function hasTransparency(image: ImageBitmap): boolean {
  const [, g] = canvas(64, 64);
  g.drawImage(image, 0, 0, 64, 64);
  return g.getImageData(0, 0, 64, 64).data.some((v, i) => i % 4 === 3 && v < 16);
}

function choice(label: string, options: [value: string, text: string][]): [HTMLElement, HTMLSelectElement] {
  const wrap = el("label", "choice", label);
  const select = el("select");
  for (const [value, text] of options) {
    const o = el("option", "", text);
    o.value = value;
    select.append(o);
  }
  wrap.append(select);
  return [wrap, select];
}

/** Opens the editor, and resolves with the id of the job to show once the user goes back. */
export async function openEditor(start: CardJob): Promise<string> {
  const setup = start.editor;
  if (!setup) return start.job_id;
  const versions: CardJob[] = [start];
  let current = 0, image: ImageBitmap | undefined, sourceTransparent = false, busy = false;
  let running: string | undefined; // the edit in flight, shown in the card if the user leaves early
  let strokes: Stroke[] = [], tool: Tool = "area", showing = 0;

  const view = el("section", "editor");
  view.setAttribute("aria-label", "Image editor");
  const stage = el("div", "stage");
  const [board] = canvas(1, 1);
  board.setAttribute("role", "img");
  const status = el("p", "status");
  status.setAttribute("role", "status");
  stage.append(board);

  const back = button("Back to chat", () => void app.requestDisplayMode({ mode: "inline" }).catch(() => undefined).then(() => close()));
  const history = el("div", "versions");
  const top = el("div", "bar");
  top.append(back, history);

  const tools = { area: button("Paint area", () => setTool("area")), sketch: button("Sketch", () => setTool("sketch")) };
  const brush = el("input");
  Object.assign(brush, { type: "range", min: "2", max: "25", value: "8" });
  brush.setAttribute("aria-label", "Brush size");
  const undo = button("Undo", () => { strokes.pop(); refresh(); });
  const clear = button("Clear", () => { strokes = []; refresh(); });
  const drawing = el("div", "bar");
  drawing.append(tools.area, tools.sketch, brush, undo, clear);

  const text = el("textarea");
  text.rows = 2;
  text.maxLength = 4000;
  text.setAttribute("aria-label", "What to change");
  text.addEventListener("input", () => refresh());
  const [shapeBox, shape] = choice("Shape", [["", "Same"], ...setup.shapes.map((s): [string, string] => [s, s])]);
  const [sizeBox, size] = choice("Size", Object.keys(setup.prices).map((s) => [s, s]));
  const clearBox = el("label", "check");
  const transparent = el("input");
  transparent.type = "checkbox";
  clearBox.append(transparent, "Transparent background");
  for (const input of [shape, size, transparent]) input.addEventListener("change", () => refresh());
  const apply = button("Apply", () => void run());
  apply.className = "primary";
  const options = el("div", "bar");
  options.append(shapeBox, sizeBox, clearBox, apply);
  const panel = el("div", "panel");
  panel.append(drawing, text, options, status);
  view.append(top, stage, panel);

  function setTool(next: Tool): void {
    tool = next;
    refresh();
  }

  function paint(): void {
    if (!image) return;
    const ratio = window.devicePixelRatio || 1;
    const fit = Math.min(stage.clientWidth / image.width, stage.clientHeight / image.height);
    const w = Math.max(1, image.width * fit), h = Math.max(1, image.height * fit);
    board.style.width = `${w}px`;
    board.style.height = `${h}px`;
    if (board.width !== Math.round(w * ratio) || board.height !== Math.round(h * ratio)) {
      board.width = Math.round(w * ratio);
      board.height = Math.round(h * ratio);
    }
    const g = board.getContext("2d") as CanvasRenderingContext2D;
    g.clearRect(0, 0, board.width, board.height);
    g.imageSmoothingQuality = "high";
    g.drawImage(image, 0, 0, board.width, board.height);
    drawMarks(g, strokes, board.width, board.height);
  }

  function refresh(): void {
    const ready = !busy && !!image;
    const cutOut = transparent.checked && !sourceTransparent;
    for (const [name, b] of Object.entries(tools)) b.setAttribute("aria-pressed", String(name === tool));
    for (const b of [...Object.values(tools), brush, text, shape, size, transparent]) b.disabled = !ready;
    undo.disabled = clear.disabled = !ready || !strokes.length;
    text.placeholder = strokes.length ? "What should change in the marked area?" : "What should change?";
    apply.textContent = `Apply · ${setup?.prices[size.value as Size] ?? ""}`;
    apply.disabled = !ready || !(text.value.trim() || (!strokes.length && (shape.value || cutOut)));
    history.replaceChildren(...(versions.length < 2 ? [] : versions.map((_, i) => {
      const b = button(i ? `Edit ${i}` : "Original", () => void show(i));
      b.setAttribute("aria-pressed", String(i === current));
      b.disabled = busy;
      return b;
    })));
    paint();
  }

  async function show(index: number): Promise<void> {
    const mine = ++showing;
    const job = versions[index];
    current = index;
    image = undefined;
    strokes = [];
    status.textContent = "Loading the image";
    refresh();
    try {
      const bitmap = await createImageBitmap(await load(job.job_id, 0, job.files[0], () => undefined));
      if (mine !== showing) return;
      image = bitmap;
      board.setAttribute("aria-label", job.prompt);
      const long = Math.max(bitmap.width, bitmap.height);
      size.value = long > 3000 ? "4K" : long > 1500 ? "2K" : "1K";
      shape.value = "";
      transparent.checked = sourceTransparent = hasTransparency(bitmap);
      status.textContent = "";
    } catch {
      if (mine === showing) status.textContent = "The image could not be loaded.";
    }
    refresh();
  }

  async function run(): Promise<void> {
    if (!image || busy) return;
    const source = versions[current];
    busy = true;
    status.classList.remove("error");
    status.textContent = "Making your edit";
    stage.classList.add("busy");
    refresh();
    try {
      const r = await app.callServerTool({
        name: "media_card_edit",
        arguments: {
          job_id: source.job_id, index: 0, resolution: size.value,
          ...(text.value.trim() ? { instruction: text.value.trim() } : {}),
          ...(shape.value ? { aspect_ratio: shape.value } : {}),
          ...(transparent.checked ? { transparent: true, remove_background: !sourceTransparent } : {}),
          ...markup(image, strokes, !!shape.value),
        },
      });
      const reply = r.content?.find((c) => c.type === "text")?.text ?? "";
      if (r.isError) throw new Error(reply.replace(/^Error: /, ""));
      running = (JSON.parse(reply) as { job_id: string }).job_id;
      const job = await wait(running);
      if (job.error || !job.files.length) throw new Error(job.error ?? "The edit made no image.");
      versions.push(job);
      text.value = "";
      busy = false;
      void app.updateModelContext({ content: [{ type: "text", text: `The user edited an image in the editor (${job.prompt}). The latest version is ${job.files[0].filePath}. Use it when they refer to this image.` }] }).catch(() => undefined);
      await show(versions.length - 1);
    } catch (e) {
      // The marks and the text stay, so the user can adjust and try again.
      status.classList.add("error");
      status.textContent = e instanceof Error ? e.message : "The edit didn't go through.";
    }
    busy = false;
    running = undefined;
    stage.classList.remove("busy");
    refresh();
  }

  async function wait(jobId: string): Promise<CardJob> {
    for (let failures = 0; ;) {
      try {
        const [job] = await readJobs([jobId]);
        failures = 0;
        if (!job) throw new Error("gone");
        if (finished(job)) return job;
      } catch {
        if (++failures >= MAX_POLL_FAILURES) throw new Error("Can't reach the media server. If the edit finishes, it still saves to your media folder.");
      }
      await pause(POLL_MS);
    }
  }

  let stroke: Stroke | undefined;
  const at = (e: PointerEvent): [number, number] => {
    const r = board.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  board.addEventListener("pointerdown", (e) => {
    if (!image || busy || e.button) return;
    e.preventDefault();
    board.setPointerCapture(e.pointerId);
    // A sketch line is a quarter of the area brush, so one slider suits both.
    stroke = { tool, width: Number(brush.value) / (tool === "area" ? 100 : 400), points: [at(e)] };
    strokes.push(stroke);
    refresh();
  });
  board.addEventListener("pointermove", (e) => {
    if (!stroke) return;
    stroke.points.push(at(e));
    paint();
  });
  for (const end of ["pointerup", "pointercancel"]) board.addEventListener(end, () => { stroke = undefined; });

  let close = () => {};
  const closed = new Promise<void>((resolve) => { close = resolve; });
  const watch = new ResizeObserver(paint);
  watch.observe(stage);
  const onMode = () => { if (app.getHostContext()?.displayMode === "inline") close(); };

  const granted = await app.requestDisplayMode({ mode: "fullscreen" }).catch(() => undefined);
  document.body.classList.toggle("fullscreen", granted?.mode === "fullscreen");
  document.body.append(view);
  document.addEventListener("displaymode", onMode);
  void show(0);
  await closed;
  document.removeEventListener("displaymode", onMode);
  watch.disconnect();
  view.remove();
  document.body.classList.remove("fullscreen");
  return running ?? versions[current].job_id;
}
