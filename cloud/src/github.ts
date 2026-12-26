/** GitHub sign-in, for exactly one account. */
import type { Env } from "./env.js";

export function githubUrl(env: Env, origin: string, state: string): string {
  const url = new URL(`${env.GITHUB_URL ?? "https://github.com"}/login/oauth/authorize`);
  url.search = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, redirect_uri: `${origin}/callback`, state, allow_signup: "false" }).toString();
  return url.href;
}

/** The signed-in GitHub user's name if it is the owner; null for anyone else. No scopes are requested, and the token is dropped. */
export async function ownerFromCode(env: Env, origin: string, code: string | null): Promise<string | null> {
  if (!code) return null;
  const token = await fetch(`${env.GITHUB_URL ?? "https://github.com"}/login/oauth/access_token`, {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: `${origin}/callback` }),
  }).then((r) => r.json<{ access_token?: string }>());
  if (!token.access_token) return null;
  const response = await fetch(`${env.GITHUB_API_URL ?? "https://api.github.com"}/user`, {
    headers: { authorization: `Bearer ${token.access_token}`, accept: "application/vnd.github+json", "user-agent": "media-mcp" },
  });
  if (!response.ok) return null;
  const user = await response.json<{ id: number; login: string }>();
  return env.ALLOWED_GITHUB_ID && String(user.id) === env.ALLOWED_GITHUB_ID ? user.login : null;
}
