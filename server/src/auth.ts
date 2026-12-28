import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { getConnInfo } from "@hono/node-server/conninfo";
import crypto from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { getEnvConfig } from "./config";

/**
 * Single-owner auth. The owner password is derived with PBKDF2; a HS256 JWT
 * signed with SESSION_SECRET is carried in an HttpOnly, SameSite=Lax cookie.
 *
 * Every /api route except the public allowlist goes through `authMiddleware`.
 * State-changing requests additionally require a same-origin Origin header
 * (or none, for non-browser clients) as CSRF defence in depth.
 */

export const SESSION_COOKIE = "orbitmind_session";
const SESSION_TTL_SEC = 7 * 24 * 3600;
const MIN_PASSWORD = 10;

export interface OwnerAuthParams {
  iterations: number;
  salt: string;
  hash: string;
}

function secretKey(): Uint8Array {
  return new TextEncoder().encode(getEnvConfig().sessionSecret);
}

export function deriveHash(password: string, saltHex: string, iterations: number): string {
  return crypto.pbkdf2Sync(password, Buffer.from(saltHex, "hex"), iterations, 32, "sha256").toString("hex");
}

export function createOwnerAuth(password: string): OwnerAuthParams {
  const iterations = 210_000;
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = deriveHash(password, salt, iterations);
  return { iterations, salt, hash };
}

export function verifyPassword(password: string, auth: OwnerAuthParams): boolean {
  if (!auth?.hash || !auth.salt || !auth.iterations) return false;
  const hash = Buffer.from(deriveHash(password, auth.salt, auth.iterations), "hex");
  const expected = Buffer.from(auth.hash, "hex");
  if (hash.length !== expected.length) return false;
  return crypto.timingSafeEqual(hash, expected);
}

/** Short fingerprint of the current password hash: changing the password
 *  rotates it, which invalidates every outstanding session. */
export function authFingerprint(auth: OwnerAuthParams): string {
  return crypto.createHash("sha256").update(auth.hash).digest("hex").slice(0, 16);
}

export async function issueToken(fingerprint: string): Promise<string> {
  return new SignJWT({ fp: fingerprint })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("owner")
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SEC}s`)
    .sign(secretKey());
}

export async function verifyToken(token: string): Promise<{ sub: string; fp: string } | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(), { algorithms: ["HS256"] });
    if (payload.sub !== "owner" || typeof payload.fp !== "string") return null;
    return { sub: payload.sub, fp: payload.fp };
  } catch {
    return null;
  }
}

// ---------- owner auth storage ----------
async function loadOwnerAuth(): Promise<OwnerAuthParams | null> {
  const { getDb } = await import("./db/client");
  const { settingsTable } = await import("./db/schema");
  const rows = await getDb().select().from(settingsTable).limit(1);
  const data = rows[0]?.data as { ownerAuth?: OwnerAuthParams } | undefined;
  return data?.ownerAuth ?? null;
}

// Fingerprint cache so authenticated requests don't hit the DB every time.
let fpCache: { fp: string; at: number } | null = null;
const FP_CACHE_MS = 30_000;
async function currentFingerprint(): Promise<string | null> {
  if (fpCache && Date.now() - fpCache.at < FP_CACHE_MS) return fpCache.fp;
  const auth = await loadOwnerAuth();
  if (!auth) return null;
  fpCache = { fp: authFingerprint(auth), at: Date.now() };
  return fpCache.fp;
}
export function invalidateAuthCache(): void {
  fpCache = null;
}

export async function isAuthenticated(c: Context): Promise<boolean> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return false;
  const claims = await verifyToken(token);
  if (!claims) return false;
  const fp = await currentFingerprint();
  if (fp === null || claims.fp.length !== fp.length) return false;
  return crypto.timingSafeEqual(Buffer.from(fp), Buffer.from(claims.fp));
}

// ---------- CSRF / origin ----------
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isAllowedOrigin(c: Context): boolean {
  const origin = c.req.header("origin");
  if (!origin) return true; // non-browser client (curl, server-to-server)
  const clean = origin.replace(/\/$/, "");
  if (getEnvConfig().webOrigins.includes(clean)) return true;
  // Same site: the browser's Origin host matches the host it requested. Behind
  // a reverse proxy or a hosting platform the server sees an internal URL
  // (http://10.0.0.5:3000), so compare against the Host / X-Forwarded-Host
  // headers the browser's request arrived with, not only c.req.url.
  let originHost: string;
  try { originHost = new URL(clean).host.toLowerCase(); } catch { return false; }
  const hosts = [
    new URL(c.req.url).host,
    c.req.header("host"),
    ...(c.req.header("x-forwarded-host") ?? "").split(","),
  ].map((h) => (h ?? "").trim().toLowerCase()).filter(Boolean);
  return hosts.includes(originHost);
}

// ---------- login throttling ----------
const failures = new Map<string, { count: number; until: number }>();

/**
 * Throttle bucket for a login attempt. Forwarded headers are client-spoofable,
 * so they are only honoured when the operator opts in with TRUST_PROXY=true
 * (i.e. the server really sits behind a proxy that sets/strips them — without
 * that, an attacker could rotate X-Forwarded-For to dodge the throttle, or
 * frame another address). By default the bucket is the TCP remote address;
 * when that is unavailable (tests, non-Node runtimes) every attempt shares
 * the fixed "local" bucket, which throttles harder, never softer.
 *
 * Pxxl: every request reaches the app from Pxxl's proxy (PXXL_PROXY_PEER),
 * which sets X-Pxxl-Client-IP itself and replaces any value the visitor sent.
 * That header is used only when the TCP peer really is that proxy, so it
 * works without TRUST_PROXY and cannot be spoofed by a direct connection.
 */
export function loginThrottleKey(input: {
  trustProxy: boolean;
  forwardedFor?: string | null;
  realIp?: string | null;
  remoteAddress?: string | null;
  /** PXXL_PROXY_PEER: the address Pxxl's proxy connects from. */
  pxxlProxyPeer?: string | null;
  /** X-Pxxl-Client-IP header of the request. */
  pxxlClientIp?: string | null;
}): string {
  const peer = normalizeAddr(input.pxxlProxyPeer);
  const pxxlIp = input.pxxlClientIp?.trim();
  if (peer && pxxlIp && normalizeAddr(input.remoteAddress) === peer) return pxxlIp;
  if (input.trustProxy) {
    const fwd = input.forwardedFor?.split(",")[0]?.trim();
    if (fwd) return fwd;
    if (input.realIp?.trim()) return input.realIp.trim();
  }
  return input.remoteAddress?.trim() || "local";
}

/** Strip an IPv4-mapped IPv6 prefix (::ffff:1.2.3.4) so addresses compare equal. */
function normalizeAddr(a?: string | null): string {
  const v = (a ?? "").trim().toLowerCase();
  return v.startsWith("::ffff:") && v.includes(".") ? v.slice(7) : v;
}

function clientKey(c: Context): string {
  let remoteAddress: string | undefined;
  try {
    remoteAddress = getConnInfo(c).remote.address;
  } catch {
    remoteAddress = undefined; // not running under @hono/node-server
  }
  return loginThrottleKey({
    trustProxy: process.env.TRUST_PROXY === "true",
    forwardedFor: c.req.header("x-forwarded-for"),
    realIp: c.req.header("x-real-ip"),
    remoteAddress,
    pxxlProxyPeer: process.env.PXXL_PROXY_PEER,
    pxxlClientIp: c.req.header("x-pxxl-client-ip"),
  });
}
function throttled(key: string): number {
  const f = failures.get(key);
  if (!f) return 0;
  const wait = f.until - Date.now();
  return wait > 0 ? wait : 0;
}
function recordFailure(key: string): void {
  const f = failures.get(key) ?? { count: 0, until: 0 };
  f.count++;
  // exponential backoff after 5 failures, capped at 15 minutes
  if (f.count >= 5) f.until = Date.now() + Math.min(15 * 60_000, 1000 * 2 ** (f.count - 4));
  failures.set(key, f);
  if (failures.size > 10_000) failures.clear();
}

function isHttps(c: Context): boolean {
  const fwd = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (fwd) return fwd === "https";
  if (c.req.header("cf-visitor")?.includes('"https"')) return true;
  return new URL(c.req.url).protocol === "https:";
}

function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    // Secure only when the browser is actually on HTTPS. A Secure cookie sent
    // over plain http://<server-ip>:3000 is dropped, and login would loop.
    secure: isHttps(c),
    path: "/",
    maxAge: SESSION_TTL_SEC,
  });
}

// ---------- middleware ----------
const PUBLIC_PATHS = [
  /^\/api\/health$/,
  /^\/api\/auth\/(setup|login|logout|status)$/,
  // OAuth redirect back from an MCP server's authorization server; guarded
  // by the single-use, unguessable state (mcp/registry.ts completeOAuth).
  /^\/api\/mcp\/oauth\/callback$/,
];

/** Protects every /api route. The scheduler tick also accepts a bearer
 *  SCHEDULER_TOKEN so serverless cron pings work without a browser cookie. */
export function authMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (!SAFE_METHODS.has(c.req.method) && !isAllowedOrigin(c)) {
      return c.json({ error: "Cross-origin request rejected." }, 403);
    }
    if (PUBLIC_PATHS.some((r) => r.test(path))) return next();

    if (path === "/api/scheduler/tick") {
      const token = getEnvConfig().schedulerToken;
      const header = c.req.header("authorization") ?? "";
      if (token && header === `Bearer ${token}`) return next();
    }

    // External MCP clients authenticate to a toolbox with its bearer token.
    const tb = path.match(/^\/api\/mcp-server\/toolbox\/([0-9a-f-]{36})(?:\/|$)/i);
    if (tb) {
      const header = c.req.header("authorization") ?? "";
      if (header.startsWith("Bearer ") && (await toolboxTokenValid(tb[1]!, header.slice(7)))) return next();
    }

    // Other agents call an exposed agent over A2A: its card is public, the
    // JSON-RPC endpoint needs the agent's bearer token.
    if (/^\/api\/a2a\/[0-9a-f-]{36}\/\.well-known\/agent(-card)?\.json$/i.test(path)) return next();
    const a2a = path.match(/^\/api\/a2a\/([0-9a-f-]{36})\/?$/i);
    if (a2a) {
      const header = c.req.header("authorization") ?? "";
      if (header.startsWith("Bearer ") && (await a2aTokenValid(a2a[1]!, header.slice(7)))) return next();
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, 401);
    }

    if (!(await isAuthenticated(c))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  };
}

async function a2aTokenValid(id: string, token: string): Promise<boolean> {
  if (!token) return false;
  const { getDb } = await import("./db/client");
  const { agents } = await import("./db/schema");
  const { eq } = await import("drizzle-orm");
  const [row] = await getDb().select().from(agents).where(eq(agents.id, id));
  if (!row?.enabled || !row.a2aTokenHash) return false;
  const a = Buffer.from(row.a2aTokenHash, "hex");
  const b = Buffer.from(hashToken(token), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function toolboxTokenValid(id: string, token: string): Promise<boolean> {
  if (!token) return false;
  const { getDb } = await import("./db/client");
  const { mcpServerToolboxes } = await import("./db/schema");
  const { eq } = await import("drizzle-orm");
  const [row] = await getDb().select().from(mcpServerToolboxes).where(eq(mcpServerToolboxes.id, id));
  if (!row?.enabled || !row.tokenHash) return false;
  const a = Buffer.from(row.tokenHash, "hex");
  const b = Buffer.from(hashToken(token), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- routes ----------
const PasswordBody = z.object({ password: z.string().min(1).max(1024) });

export function authRoutes() {
  const app = new Hono();

  app.get("/status", async (c) => {
    const auth = await loadOwnerAuth();
    return c.json({ setup: auth !== null, authed: auth !== null && (await isAuthenticated(c)) });
  });

  app.post("/setup", async (c) => {
    const parsed = PasswordBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.password.length < MIN_PASSWORD) {
      return c.json({ error: `Password must be at least ${MIN_PASSWORD} characters.` }, 400);
    }
    const { getDb } = await import("./db/client");
    const { settingsTable } = await import("./db/schema");
    const db = getDb();
    const auth = createOwnerAuth(parsed.data.password);
    const settings = {
      ownerAuth: auth,
      models: [],
      defaultModel: "",
      permissionMode: "ask",
      kb: { enabled: true, global: true, topK: 6 },
      memory: { enabled: true, topK: 6, autoExtract: true, autoSummarize: true },
      spendCap: { daily: 0, monthly: 0, warningPct: 80 },
      locale: "en",
    };
    // Atomic: the singleton primary key makes a concurrent second setup a no-op.
    const inserted = await db
      .insert(settingsTable)
      .values({ id: "singleton", data: settings, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning({ id: settingsTable.id });
    if (inserted.length === 0) return c.json({ error: "Already set up." }, 409);
    invalidateAuthCache();
    (await import("./llm/config")).invalidateSettingsCache();
    setSessionCookie(c, await issueToken(authFingerprint(auth)));
    return c.json({ ok: true });
  });

  app.post("/login", async (c) => {
    const key = clientKey(c);
    const wait = throttled(key);
    if (wait > 0) {
      c.header("retry-after", String(Math.ceil(wait / 1000)));
      return c.json({ error: "Too many attempts. Try again later." }, 429);
    }
    const parsed = PasswordBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Password required." }, 400);
    const auth = await loadOwnerAuth();
    if (!auth) return c.json({ error: "Not set up." }, 400);
    if (!verifyPassword(parsed.data.password, auth)) {
      recordFailure(key);
      return c.json({ error: "Incorrect password." }, 401);
    }
    failures.delete(key);
    setSessionCookie(c, await issueToken(authFingerprint(auth)));
    return c.json({ ok: true });
  });

  app.post("/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  // Authenticated (not in PUBLIC_PATHS): change password, which rotates the
  // fingerprint and logs out every other session.
  app.post("/password", async (c) => {
    const body = z
      .object({ current: z.string().min(1), next: z.string().min(MIN_PASSWORD).max(1024) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: `New password must be at least ${MIN_PASSWORD} characters.` }, 400);
    const auth = await loadOwnerAuth();
    if (!auth || !verifyPassword(body.data.current, auth)) {
      return c.json({ error: "Incorrect password." }, 401);
    }
    const { getDb } = await import("./db/client");
    const { settingsTable } = await import("./db/schema");
    const { eq } = await import("drizzle-orm");
    const db = getDb();
    const rows = await db.select().from(settingsTable).limit(1);
    const next = createOwnerAuth(body.data.next);
    await db
      .update(settingsTable)
      .set({ data: { ...(rows[0]!.data as object), ownerAuth: next }, updatedAt: new Date() })
      .where(eq(settingsTable.id, "singleton"));
    invalidateAuthCache();
    (await import("./llm/config")).invalidateSettingsCache();
    setSessionCookie(c, await issueToken(authFingerprint(next)));
    return c.json({ ok: true });
  });

  return app;
}
