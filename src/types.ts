/**
 * Gemini Image MCP Server — Type Definitions
 */

export interface GeneratedImage {
  /** Base64-encoded image data */
  base64Data: string;
  /** MIME type of the image */
  mimeType: string;
  /** Local file path where the image was saved */
  filePath: string;
  /** Filename */
  filename: string;
}

export interface GenerationResult {
  /** Whether the generation was successful */
  success: boolean;
  /** The model used */
  model: string;
  /** The prompt used */
  prompt: string;
  /** Generated images */
  images: GeneratedImage[];
  /** Any text response from the model */
  textResponse?: string;
  /** Error message if failed */
  error?: string;
}

export interface ImageSaveOptions {
  /** Directory to save images */
  outputDir: string;
  /** Prefix for filenames */
  prefix: string;
}
