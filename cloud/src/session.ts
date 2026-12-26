/** Signing in to the library page. The browser holds a random token, and the database only its hash. */
import type { Env } from "./env.js";

const COOKIE = "__Host-media-session";
const SECONDS = 7 * 24 * 3600;

export const cookie = (name: string, value: string, seconds: number) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
export const readCookie = (request: Request, name: string) =>
  request.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

const hash = async (token: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

/** Returns the cookie to set. */
export async function startSession(env: Env): Promise<string> {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM library_sessions WHERE expires < ?").bind(now()),
    env.DB.prepare("INSERT INTO library_sessions (token_hash, email, expires) VALUES (?, ?, ?)").bind(await hash(token), env.ALLOWED_GOOGLE_EMAIL, now() + SECONDS),
  ]);
  return cookie(COOKIE, token, SECONDS);
}

export async function signedIn(request: Request, env: Env): Promise<boolean> {
  const token = readCookie(request, COOKIE);
  if (!token || !env.ALLOWED_GOOGLE_EMAIL) return false;
  // The address is compared too, so changing who may sign in also ends older sign-ins.
  return !!(await env.DB.prepare("SELECT 1 FROM library_sessions WHERE token_hash = ? AND email = ? AND expires > ?")
    .bind(await hash(token), env.ALLOWED_GOOGLE_EMAIL, now()).first());
}

/** Returns the cookie that clears the browser's copy. */
export async function endSession(request: Request, env: Env): Promise<string> {
  const token = readCookie(request, COOKIE);
  if (token) await env.DB.prepare("DELETE FROM library_sessions WHERE token_hash = ?").bind(await hash(token)).run();
  return cookie(COOKIE, "", 0);
}
