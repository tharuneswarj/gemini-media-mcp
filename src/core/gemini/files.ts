/**
 * media-mcp — Files API helper (upload local media, poll until ACTIVE).
 * Used to hand large/local inputs (reference images, source video/audio) to the
 * Interactions API and to generateContent-style calls by URI instead of inline base64.
 */
import type { Deps } from "../../types.js";

/** Upload a stored file to the Files API and wait until it is ACTIVE (usable in requests). */
export async function uploadFileAndWait(
  { ai, storage }: Pick<Deps, "ai" | "storage">,
  filePath: string,
  mimeType: string,
  timeoutMs = 120_000
): Promise<{ uri: string; name: string; mimeType: string }> {
  const source = await storage.uploadSource(filePath);
  if (!source) throw new Error(`Could not read file: '${filePath}'.`);
  const uploaded = await ai.files.upload({ file: source, config: { mimeType } });
  const name = uploaded.name ?? "";
  const deadline = Date.now() + timeoutMs;
  let file = uploaded;
  while (file.state && String(file.state) === "PROCESSING") {
    if (Date.now() > deadline) throw new Error(`Files API upload stuck in PROCESSING: ${name}`);
    await new Promise((r) => setTimeout(r, 2000));
    file = await ai.files.get({ name });
  }
  if (file.state && String(file.state) === "FAILED") {
    const upstream = file.error?.message;
    throw new Error(`Files API upload failed: ${name}${upstream ? ` — ${upstream}` : ""}`);
  }
  return { uri: file.uri ?? "", name, mimeType: file.mimeType ?? mimeType };
}
