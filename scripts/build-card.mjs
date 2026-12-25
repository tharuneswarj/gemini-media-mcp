/** Bundle ui/card.* into the single self-contained file the server hands to the host. */
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../ui/card.ts", import.meta.url))],
  bundle: true, minify: true, format: "esm", target: "es2022", write: false,
});
const js = outputFiles[0].text.replaceAll("</script", "<\\/script");
const css = await read("ui/card.css");
const page = (await read("ui/card.html")).replace("/*CSS*/", () => css).replace("/*JS*/", () => js);
await mkdir(new URL("../dist/ui/", import.meta.url), { recursive: true });
await writeFile(new URL("../dist/ui/card.html", import.meta.url), page);
