/**
 * Media MCP on Cloudflare: the same tools as the local version, for Claude on the web, phone and desktop.
 *   /mcp                              the MCP server, behind OAuth
 *   /authorize, /callback, /token …   connecting Claude: approve, then sign in with GitHub
 *   /                                 the library: upload, open and delete files
 *   /f/…                              links to files, signed and valid for a day
 */
import { AuthorizationError, CimdFetchError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SERVER_INFO } from "../../src/server.js";
import type { Env } from "./env.js";
import { githubUrl, ownerFromCode } from "./github.js";
import { registerCloudTools } from "./jobs.js";
import { consentPage, libraryPage, messagePage, signInPage } from "./pages.js";
import { sign, verify } from "./signing.js";
import { CloudStorage, cleanPath } from "./storage.js";

export { MediaJobs } from "./jobs.js";

const SESSION_SECONDS = 7 * 24 * 3600;
const SESSION_COOKIE = "__Host-media-session", LOGIN_COOKIE = "__Host-media-login";
const cookie = (name: string, value: string, seconds: number) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
const readCookie = (request: Request, name: string) =>
  request.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
const redirect = (location: string, headers = new Headers()) => {
  headers.set("location", location);
  return new Response(null, { status: 302, headers });
};

/** Only Claude, on the web and phone (one fixed address) or on the owner's own computer, can be connected. */
function isClaudeCallback(redirectUri: string): boolean {
  if (!URL.canParse(redirectUri)) return false;
  const url = new URL(redirectUri);
  return redirectUri === "https://claude.ai/api/mcp/auth_callback" || redirectUri === "https://claude.com/api/mcp/auth_callback" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
}

async function signedIn(request: Request, env: Env): Promise<boolean> {
  const [expires, signature] = readCookie(request, SESSION_COOKIE)?.split(".") ?? [];
  return !!signature && Number(expires) > Date.now() / 1000 && verify(env.SIGNING_KEY, "session", `${env.ALLOWED_GITHUB_ID}\n${expires}`, signature);
}

async function mcp(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const { origin } = new URL(request.url);
  const server = new McpServer(SERVER_INFO, {
    instructions: `This Media MCP runs in the cloud and can't see files on the user's computer or in this chat. Wherever a tool takes a file path, use a path from an earlier result or from media_list_media. To use their own image or clip, the user uploads it at ${origin} first; it then appears in media_list_media under uploads/. Give the user the url of a result, not its path. output_dir is a folder name in the cloud library.`,
  });
  await registerCloudTools(server, env, origin);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

async function authorize(request: Request, env: Env, origin: string): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === "POST") {
    const form = await request.formData(), handle = String(form.get("handle"));
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    const approved = await oauth.approveConsent(request, handle);
    const { state, headers } = await oauth.beginUpstream(approved.request, { headers: approved.headers });
    return redirect(githubUrl(env, origin, state), headers);
  }
  const auth = await oauth.parseAuthRequest(request);
  if (!isClaudeCallback(auth.redirectUri)) return messagePage("This app can't connect", "Media MCP only accepts connections from Claude.", 403);
  const details = await oauth.describeConsent(auth);
  const consent = await oauth.beginConsent(auth);
  return consentPage(details, consent.handle, consent.headers);
}

async function callback(request: Request, env: Env, origin: string): Promise<Response> {
  const query = new URL(request.url).searchParams, state = query.get("state") ?? "";
  const refused = () => messagePage("That account can't be used", "Media MCP is private. Sign in with the GitHub account it belongs to.", 403);

  if (state.startsWith("library.")) {
    if (readCookie(request, LOGIN_COOKIE) !== state) return messagePage("Sign-in expired", "Start again from the library page.");
    if (!(await ownerFromCode(env, origin, query.get("code")))) return refused();
    const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    const signature = await sign(env.SIGNING_KEY, "session", `${env.ALLOWED_GITHUB_ID}\n${expires}`);
    const headers = new Headers([["set-cookie", cookie(SESSION_COOKIE, `${expires}.${signature}`, SESSION_SECONDS)], ["set-cookie", cookie(LOGIN_COOKIE, "", 0)]]);
    return redirect("/", headers);
  }

  const { request: original, headers } = await env.OAUTH_PROVIDER.finishUpstream(request);
  const owner = await ownerFromCode(env, origin, query.get("code"));
  if (!owner) return refused();
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: original, userId: env.ALLOWED_GITHUB_ID, metadata: {}, scope: original.scope, props: { login: owner },
  });
  return redirect(redirectTo, headers);
}

async function files(request: Request, env: Env, url: URL): Promise<Response> {
  if (!(await signedIn(request, env))) return new Response("Sign in again.", { status: 401 });
  if (request.headers.get("origin") !== url.origin) return new Response("Wrong origin.", { status: 403 });
  const storage = new CloudStorage(env, url.origin);
  if (request.method === "DELETE") {
    await storage.remove(url.searchParams.get("path") ?? "");
    return new Response(null, { status: 204 });
  }
  if (request.method !== "PUT" || !request.body) return new Response("Nothing to upload.", { status: 400 });
  try {
    const path = await storage.upload(cleanPath(url.searchParams.get("folder") ?? "").replaceAll("/", "-"), url.searchParams.get("name") ?? "", request.body);
    return path ? new Response(path) : new Response("This file type isn't supported.", { status: 415 });
  } catch (err) {
    if (err instanceof SyntaxError) return new Response("This isn't valid JSON.", { status: 400 });
    throw err;
  }
}

const site = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/authorize") return await authorize(request, env, url.origin);
      if (url.pathname === "/callback") return await callback(request, env, url.origin);
      if (url.pathname === "/api/files") return await files(request, env, url);
      if (request.method !== "GET") return new Response(null, { status: 405 });
      if (url.pathname.startsWith("/f/")) return await new CloudStorage(env, url.origin).serve(request);
      if (url.pathname === "/login") {
        const state = `library.${crypto.randomUUID()}`;
        return redirect(githubUrl(env, url.origin, state), new Headers([["set-cookie", cookie(LOGIN_COOKIE, state, 600)]]));
      }
      if (url.pathname !== "/") return new Response("Not found", { status: 404 });
      if (!(await signedIn(request, env))) return signInPage();
      const storage = new CloudStorage(env, url.origin);
      const media = await storage.listMedia({ limit: 100 });
      return libraryPage(await Promise.all(media.map(async (m) => ({ ...m, url: await storage.link(m.filePath) }))), await storage.usage());
    } catch (err) {
      if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
      if (err instanceof AuthorizationError) return messagePage("Couldn't connect", err.description);
      if (err instanceof CimdFetchError) return messagePage("Couldn't connect", "This app could not be verified.");
      throw err;
    }
  },
};

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { origin } = new URL(request.url);
    return new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: { fetch: (r: Request, e: Env) => mcp(r, e) } as never,
      defaultHandler: site as never,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      // Anyone can reach /register, so what isn't Claude is turned away before it is stored.
      clientRegistrationCallback: ({ clientMetadata }) => {
        const uris = clientMetadata.redirect_uris;
        if (Array.isArray(uris) && uris.length && uris.every((uri) => typeof uri === "string" && isClaudeCallback(uri))) return;
        return { code: "invalid_redirect_uri", description: "Media MCP only accepts connections from Claude.", status: 400 };
      },
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: ["media", "offline_access"],
      requiredScopes: ["media"],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "Media MCP" },
    }).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
