import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { JobParams } from "./jobs.js";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  DB: D1Database;
  MEDIA: R2Bucket;
  IMAGES: ImagesBinding;
  JOBS: Workflow<JobParams>;
  // Secrets
  GEMINI_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** The one Google account that may sign in. Without it, nobody can. */
  ALLOWED_GOOGLE_EMAIL: string;
  SIGNING_KEY: string;
  // Settings
  DAILY_CAP_USD: string;
  COST_CONFIRM_THRESHOLD_USD?: string;
  COST_DISPLAY_INR_RATE?: string;
  BATCH_MAX_IMAGES?: string;
  // Local tests only
  GEMINI_BASE_URL?: string;
  GOOGLE_AUTH_URL?: string;
  GOOGLE_TOKEN_URL?: string;
}
