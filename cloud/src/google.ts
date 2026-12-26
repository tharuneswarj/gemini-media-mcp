/** Google sign-in, for exactly one account. */
import type { Env } from "./env.js";

export function googleUrl(env: Env, origin: string, state: string): string {
  const url = new URL(env.GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${origin}/callback`, response_type: "code", scope: "openid email", state, prompt: "select_account",
  }).toString();
  return url.href;
}

/** Whether the person who signed in is the owner. Google's token is read once and dropped. */
export async function isOwner(env: Env, origin: string, code: string | null): Promise<boolean> {
  if (!code || !env.ALLOWED_GOOGLE_EMAIL) return false;
  const response = await fetch(env.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: `${origin}/callback` }),
  });
  if (!response.ok) {
    console.error(`Google sign-in failed: ${response.status} ${(await response.json<{ error?: string }>().catch(() => ({ error: "" }))).error}`);
    return false;
  }
  const { id_token } = await response.json<{ id_token?: string }>();
  if (!id_token) return false;
  // Received straight from Google over HTTPS, so its signature needs no check (OpenID Connect Core 3.1.3.7).
  const claims = JSON.parse(Buffer.from(id_token.split(".")[1] ?? "", "base64url").toString()) as { aud?: string; email?: string; email_verified?: boolean };
  return claims.aud === env.GOOGLE_CLIENT_ID && claims.email_verified === true && claims.email?.toLowerCase() === env.ALLOWED_GOOGLE_EMAIL.trim().toLowerCase();
}
