# gemini-image-mcp

Gemini image generation for any MCP client — Claude Desktop, Claude Code, and beyond. The hook: image generation routinely takes 60–90 seconds, but most MCP clients time out tool calls at 60 seconds. This server races every generation against a 50-second budget — if the model finishes in time you get the image inline; if not, generation keeps running in the background, the image saves to disk automatically, and the tool reports a pending status you can check with `gemini_list_images`. You never lose a generation to a timeout.

## Features

- **7 tools** covering generation, editing, variants, and reference-based workflows
- **Timeout-safe background saves** — a 50s race with graceful pending status; images always land on disk
- **Reference-image character consistency** — pass up to 14 reference images so characters, mascots, and products stay on-model across scenes
- **Parallel variants** — fire off 2–4 generations of the same prompt at once and pick the best
- **Image editing** — background swaps, lighting changes, object add/remove, style transfer via text instruction
- Images returned as base64 (for inline viewing) *and* saved to disk with timestamped filenames

## Install

```bash
git clone https://github.com/tharuneswarj/gemini-image-mcp.git
cd gemini-image-mcp
npm install
npm run build
```

You'll need a Gemini API key — get one at [Google AI Studio](https://aistudio.google.com/apikey).

## MCP configuration

### Claude Desktop

Add to `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "gemini-image": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-image-mcp/dist/index.js"],
      "env": {
        "GEMINI_API_KEY": "your-api-key-here",
        "IMAGE_OUTPUT_DIR": "/optional/custom/output/dir"
      }
    }
  }
}
```

If you already have other servers in the config, add the `"gemini-image"` entry inside the existing `"mcpServers"` object.

### Claude Code

```bash
claude mcp add gemini-image -e GEMINI_API_KEY=your-api-key-here -- node /absolute/path/to/gemini-image-mcp/dist/index.js
```

Restart your client after adding the server.

## Usage example

Ask your MCP client:

> Generate a product hero image: a matte-black wireless speaker on a concrete plinth, soft studio lighting, shallow depth of field, 4:5 aspect ratio, prefix "product-hero-001".

The client calls `gemini_generate_image` with the prompt, `aspect_ratio: "4:5"`, and `prefix: "product-hero-001"`. If generation completes within 50 seconds you get the image inline plus its file path; otherwise you get a pending status and the file appears in your output directory a few seconds later (check with `gemini_list_images`).

## Tool reference

| Tool | What it does | Key arguments |
|---|---|---|
| `gemini_generate_image` | Generate one image from a text prompt | `prompt` (required), `model`, `aspect_ratio`, `prefix`, `output_dir` |
| `gemini_generate_variants` | Generate 2–4 variants of the same prompt in parallel (all background) | `prompt` (required), `count` (2–4, default 3), `model`, `aspect_ratio`, `prefix`, `output_dir` |
| `gemini_edit_image` | Edit an existing image with a text instruction | `prompt` (required), `image_path` (required), `model`, `aspect_ratio`, `prefix`, `output_dir` |
| `gemini_generate_with_references` | Generate with reference images for character/style consistency | `prompt` (required), `reference_folder` or `reference_paths`, `max_references` (1–14, default 5), `model`, `aspect_ratio`, `prefix`, `output_dir` |
| `gemini_list_references` | List reference image folders and image counts | `references_dir` (defaults to `references/` inside the output dir) |
| `gemini_list_models` | Show available models, costs, aspect ratios, and in-flight generations | — |
| `gemini_list_images` | List recently generated images (newest first) plus pending generations | `output_dir`, `limit` (default 20) |

## Models

| Friendly name | Model ID | Best for | Cost/image |
|---|---|---|---|
| `nano-banana-2` (default) | `gemini-3.1-flash-image-preview` | General use — best balance of quality, speed, cost; 4K output | $0.045 |
| `nano-banana-pro` | `gemini-3-pro-image-preview` | Hero images, precise text rendering, character consistency | $0.134 |

> **Caveat:** these are *preview* model IDs and may drift as Google renames or promotes them. If a generation fails with a model-not-found error, check the current IDs at [ai.google.dev](https://ai.google.dev/gemini-api/docs/models) and pass the raw model ID via the `model` argument.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | Yes | Google Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) |
| `IMAGE_OUTPUT_DIR` | No | Where generated images are saved. Defaults to `~/gemini-images` |

## Troubleshooting

**"GEMINI_API_KEY environment variable is required"**
The server exits at startup without a key. Check that the key is set in your MCP config's `env` block (or shell environment) and restart the client.

**"No images returned / safety filter"**
The prompt may have been filtered. Rephrase — avoid anything that could be interpreted as generating real people or unsafe content.

**Images not saving**
Check that the output directory is writable. The server creates missing directories automatically, but a permissions error will surface in the client's MCP logs.

**Tool returned "pending" — where's my image?**
That's the timeout-safe path working as intended. The generation is still running; the image saves to disk when it completes (usually within another 30–60s). Run `gemini_list_images` to see it, along with any still-pending jobs.

**Model-not-found errors**
Preview model IDs drift. See the caveat in the Models section above.

## License

MIT © Tharun Eswar
