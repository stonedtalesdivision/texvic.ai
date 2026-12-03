import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import {
  type AppUser,
  authenticateUser,
  cleanupExpiredUserSessions,
  createUserAccount,
  createUserSession,
  deleteUserSession,
  getSessionUser,
  getUserById
} from "./database.js";
import { DEFAULT_OWNER_USER_ID, runWithUserContext } from "./requestContext.js";

const failedLogins = new Map<string, { count: number; blockedUntil: number }>();

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_LOGINS = 8;
const COOKIE_NAME = "texvic_session";
const LEGACY_COOKIE_NAME = "texvic_owner_session";

const PUBLIC_EXACT_PATHS = new Set([
  "/",
  "/owner-login",
  "/login",
  "/signup",
  "/register",
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/logout",
  "/api/auth/me",
  "/api/auth/owner/login",
  "/api/auth/owner/logout",
  "/api/auth/owner/status",
  "/auth/instagram/callback",
  "/auth/instagram/callback/",
  "/auth/youtube/callback",
  "/auth/tiktok/callback",
  "/api/webhooks/instagram",
  "/api/video-worker/claim",
  "/api/health",
  "/api/auth/instagram/sync-token",
]);

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  return Object.fromEntries(
    header.split(";").map(part => {
      const index = part.indexOf("=");
      if (index < 0) return [part.trim(), ""];
      return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
    })
  );
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getClientIp(req: Request): string {
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) {
    const clean = cfIp.trim().replace(/[^a-fA-F0-9:.]/g, "");
    if (clean) return clean;
  }
  const xRealIp = req.headers["x-real-ip"];
  if (typeof xRealIp === "string" && xRealIp.trim()) {
    const clean = xRealIp.trim().replace(/[^a-fA-F0-9:.]/g, "");
    if (clean) return clean;
  }
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    const first = xff.split(",")[0].trim().replace(/[^a-fA-F0-9:.]/g, "");
    if (first) return first;
  }
  return (req.ip || req.socket.remoteAddress || "unknown").replace(/[^a-fA-F0-9:.]/g, "");
}

function verifyPassword(password: string, encodedHash: string): boolean {
  const parts = encodedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const [, nText, rText, pText, saltHex, hashHex] = parts;
  const N = Number(nText);
  const r = Number(rText);
  const p = Number(pText);

  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 16384 || r < 8 || p < 1) return false;

  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    const actual = crypto.scryptSync(password, salt, expected.length, { N, r, p });
    return safeEqual(actual, expected);
  } catch {
    return false;
  }
}

function isOwnerPasswordValid(password: string): boolean {
  const passwordHash = process.env.TEXVIC_OWNER_PASSWORD_HASH || "";
  const plainPassword = process.env.TEXVIC_OWNER_PASSWORD || "";
  return Boolean(
    (plainPassword && constantTimeStringEqual(password, plainPassword)) ||
    (passwordHash && verifyPassword(password, passwordHash))
  );
}

function issueUserCookie(res: Response, userId: string, req?: Request): void {
  const token = createUserSession(userId, SESSION_TTL_MS);
  const isHttps = Boolean(
    (req && (req.protocol === "https" || req.get("x-forwarded-proto") === "https")) ||
    (process.env.NODE_ENV === "production" && process.env.APP_URL?.startsWith("https"))
  );
  const secureFlag = isHttps ? " Secure;" : "";

  res.setHeader("Set-Cookie", [
    `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly;${secureFlag} SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    `${LEGACY_COOKIE_NAME}=; Path=/; HttpOnly;${secureFlag} SameSite=Lax; Max-Age=0`
  ]);
}

function clearSessionCookie(res: Response, req?: Request): void {
  const isHttps = Boolean(
    (req && (req.protocol === "https" || req.get("x-forwarded-proto") === "https")) ||
    (process.env.NODE_ENV === "production" && process.env.APP_URL?.startsWith("https"))
  );
  const secureFlag = isHttps ? " Secure;" : "";

  res.setHeader("Set-Cookie", [
    `${COOKIE_NAME}=; Path=/; HttpOnly;${secureFlag} SameSite=Lax; Max-Age=0`,
    `${LEGACY_COOKIE_NAME}=; Path=/; HttpOnly;${secureFlag} SameSite=Lax; Max-Age=0`
  ]);
}

function extractSessionToken(req: Request): string | undefined {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[COOKIE_NAME] || cookies[LEGACY_COOKIE_NAME] || undefined;
}

export function getAuthenticatedSessionUser(req: Request): AppUser | null {
  const token = extractSessionToken(req);
  if (!token) return null;
  return getSessionUser(token);
}

export function hasValidSession(req: Request): boolean {
  return Boolean(getAuthenticatedSessionUser(req));
}

export function isAuthorizedAdminRequest(req: Request): boolean {
  const user = getAuthenticatedSessionUser(req);
  if (user && user.role === "owner") return true;

  const headerKey = String(
    req.headers["x-admin-key"] ||
    req.headers["x-texvic-worker-token"] ||
    (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : "") ||
    ""
  ).trim();

  if (!headerKey || headerKey.length < 16) return false;

  const validKey = (process.env.TOKEN_ENCRYPTION_KEY || "").trim();
  const workerKey = (process.env.VIDEO_WORKER_TOKEN || "").trim();
  const ownerPass = (process.env.TEXVIC_OWNER_PASSWORD || "").trim();

  if (validKey && validKey.length >= 16 && constantTimeStringEqual(headerKey, validKey)) return true;
  if (workerKey && workerKey.length >= 16 && constantTimeStringEqual(headerKey, workerKey)) return true;
  if (ownerPass && ownerPass.length >= 8 && constantTimeStringEqual(headerKey, ownerPass)) return true;

  return false;
}

function isPublicStaticOrAuthPath(req: Request): boolean {
  if (PUBLIC_EXACT_PATHS.has(req.path)) return true;
  if (
    req.path.startsWith("/assets/") ||
    req.path.startsWith("/api/video-worker/jobs/") ||
    req.path.startsWith("/media/reels/") ||
    req.path.startsWith("/media/posts/")
  ) {
    return true;
  }
  // Allow SPA static assets (root index.html, icons, vite client modules in dev) so unauthenticated visitors render React Login/Signup UI
  if (!req.path.startsWith("/api/")) {
    return true;
  }
  return false;
}

function loginPage(error = ""): string {
  const escapedError = error.replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[char] || char));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TEXVIC — Workspace Sign In</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#080b12;color:#f8fafc;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:grid;place-items:center;padding:24px}
.card{width:min(420px,100%);background:rgba(15,23,42,.82);border:1px solid rgba(148,163,184,.18);border-radius:24px;padding:32px;box-shadow:0 24px 80px rgba(0,0,0,.45);backdrop-filter:blur(18px)}
.logo{width:48px;height:48px;border-radius:14px;display:grid;place-items:center;background:linear-gradient(135deg,#22d3ee,#8b5cf6,#ec4899);font-weight:900;color:#fff;margin-bottom:22px}
h1{font-size:24px;margin:0 0 8px}p{color:#94a3b8;font-size:14px;line-height:1.6;margin:0 0 24px}
label{display:block;color:#cbd5e1;font-size:12px;font-weight:700;margin-bottom:8px}
input{width:100%;padding:13px 14px;border-radius:12px;border:1px solid #334155;background:#0b1220;color:#fff;outline:none;font-size:15px}
input:focus{border-color:#8b5cf6;box-shadow:0 0 0 3px rgba(139,92,246,.14)}
button{width:100%;margin-top:16px;padding:13px;border:0;border-radius:12px;background:linear-gradient(135deg,#06b6d4,#8b5cf6,#ec4899);color:#fff;font-weight:800;cursor:pointer}
.error{background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.3);color:#fca5a5;padding:10px 12px;border-radius:10px;font-size:12px;margin-bottom:16px}
.badge{display:inline-flex;padding:5px 9px;border-radius:999px;background:rgba(139,92,246,.1);border:1px solid rgba(139,92,246,.2);color:#c4b5fd;font-size:11px;font-weight:700;margin-bottom:14px}
</style>
</head>
<body>
<form class="card" method="post" action="/owner-login">
<div class="logo">TX</div>
<div class="badge">OWNER ACCESS</div>
<h1>Welcome to TEXVIC</h1>
<p>Sign in with the owner password or <a href="/" style="color:#38bdf8">open the multi-user app portal</a>.</p>
${escapedError ? `<div class="error">${escapedError}</div>` : ""}
<label for="password">Owner password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Unlock Owner Workspace</button>
</form>
</body>
</html>`;
}

export function ownerAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  const sessionUser = getAuthenticatedSessionUser(req);

  if (req.method === "OPTIONS" || isPublicStaticOrAuthPath(req)) {
    if (sessionUser) {
      (req as any).user = sessionUser;
      (req as any).userId = sessionUser.id;
      runWithUserContext(sessionUser.id, () => next());
    } else {
      next();
    }
    return;
  }

  // 1. Cross-Site Request Forgery (CSRF) & Origin Defense
  const origin = req.headers.origin ? String(req.headers.origin) : "";
  const secFetchSite = req.headers["sec-fetch-site"] ? String(req.headers["sec-fetch-site"]) : "";
  const currentHost = String(req.get("host") || "").toLowerCase();
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").toLowerCase();

  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      let appUrlHost = "";
      if (process.env.APP_URL) {
        try { appUrlHost = new URL(process.env.APP_URL).host.toLowerCase(); } catch {}
      }
      const isAllowedOrigin =
        originHost === currentHost ||
        (forwardedHost && (originHost === forwardedHost || originHost === forwardedHost.split(":")[0])) ||
        (appUrlHost && originHost === appUrlHost) ||
        originHost.endsWith(".trycloudflare.com") ||
        originHost.endsWith(".cloudflarestream.com") ||
        originHost === "texvic.ai" ||
        originHost.endsWith(".texvic.ai") ||
        originHost === "texvic.tech" ||
        originHost.endsWith(".texvic.tech") ||
        originHost.startsWith("localhost") ||
        originHost.startsWith("127.0.0.1");

      if (!isAllowedOrigin && !sessionUser) {
        res.status(403).json({ success: false, error: "Cross-origin request rejected." });
        return;
      }
    } catch {
      res.status(403).json({ success: false, error: "Malformed Origin header." });
      return;
    }
  } else if (secFetchSite === "cross-site" && !sessionUser) {
    res.status(403).json({ success: false, error: "Cross-site request rejected." });
    return;
  }

  // 2. Authenticated multi-user session -> scope request strictly to sessionUser.id
  if (sessionUser) {
    (req as any).user = sessionUser;
    (req as any).userId = sessionUser.id;
    runWithUserContext(sessionUser.id, () => next());
    return;
  }

  // 3. Direct non-proxied loopback fallback (local curl/dev testing only) OR admin API key
  const hasProxyHeader = Boolean(
    req.headers["cf-connecting-ip"] ||
    req.headers["x-forwarded-for"] ||
    req.headers["x-real-ip"]
  );
  const isExternalHost = !currentHost.startsWith("localhost") && !currentHost.startsWith("127.0.0.1");
  const ip = req.ip || req.socket.remoteAddress || "";
  const isDirectLoopback = !hasProxyHeader && !isExternalHost && (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1");

  if (isAuthorizedAdminRequest(req) || (isDirectLoopback && (!origin || origin.includes(currentHost)))) {
    const owner = getUserById(DEFAULT_OWNER_USER_ID);
    if (owner) (req as any).user = owner;
    (req as any).userId = DEFAULT_OWNER_USER_ID;
    runWithUserContext(DEFAULT_OWNER_USER_ID, () => next());
    return;
  }

  res.status(401).json({ success: false, error: "Authentication required. Please sign in or create an account." });
}

export function ownerAuthRoutes(req: Request, res: Response): boolean {
  // Multi-user Registration
  if (req.method === "POST" && req.path === "/api/auth/register") {
    const { email, name, password } = req.body || {};
    const result = createUserAccount({ email, name, password });
    if (!result.success || !result.user) {
      res.status(400).json({ success: false, error: result.error || "Registration failed." });
      return true;
    }
    issueUserCookie(res, result.user.id, req);
    res.status(201).json({ success: true, user: result.user });
    return true;
  }

  // Multi-user Email + Password Login (also accepts owner password for owner workspace)
  if (req.method === "POST" && req.path === "/api/auth/login") {
    const ip = getClientIp(req);
    const now = Date.now();
    const state = failedLogins.get(ip);

    if (state && state.blockedUntil > now) {
      res.status(429).json({ success: false, error: "Too many failed login attempts. Try again in a few minutes." });
      return true;
    }

    const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    let user = email ? authenticateUser(email, password) : null;
    if (!user && isOwnerPasswordValid(password)) {
      const ownerUser = getUserById(DEFAULT_OWNER_USER_ID);
      if (!email || (ownerUser && ownerUser.email.toLowerCase() === email.toLowerCase())) {
        user = ownerUser;
      }
    }

    if (!user) {
      const nextState = state && state.blockedUntil <= now
        ? { count: state.count + 1, blockedUntil: 0 }
        : { count: 1, blockedUntil: 0 };
      if (nextState.count >= MAX_FAILED_LOGINS) {
        nextState.blockedUntil = now + LOGIN_WINDOW_MS;
      }
      failedLogins.set(ip, nextState);
      res.status(401).json({ success: false, error: "Invalid email or password." });
      return true;
    }

    failedLogins.delete(ip);
    issueUserCookie(res, user.id, req);
    res.json({ success: true, user });
    return true;
  }

  // Current Authenticated User Info
  if (req.method === "GET" && req.path === "/api/auth/me") {
    const user = getAuthenticatedSessionUser(req);
    res.json({ success: true, authenticated: Boolean(user), user: user || null });
    return true;
  }

  // Logout (both multi-user & legacy owner logout paths)
  if (req.method === "POST" && (req.path === "/api/auth/logout" || req.path === "/api/auth/owner/logout")) {
    deleteUserSession(extractSessionToken(req));
    clearSessionCookie(res, req);
    res.json({ success: true });
    return true;
  }

  // Legacy Owner Login Page
  if (req.method === "GET" && req.path === "/owner-login") {
    if (getAuthenticatedSessionUser(req)) {
      res.redirect("/");
    } else {
      res.status(200).type("html").send(loginPage());
    }
    return true;
  }

  // Legacy Owner Password Login
  if (req.method === "POST" && (req.path === "/owner-login" || req.path === "/api/auth/owner/login")) {
    const ip = getClientIp(req);
    const now = Date.now();
    const state = failedLogins.get(ip);

    if (state && state.blockedUntil > now) {
      if (req.path.startsWith("/api/")) {
        res.status(429).json({ success: false, error: "Too many failed attempts. Try again in a few minutes." });
      } else {
        res.status(429).type("html").send(loginPage("Too many failed attempts. Try again in a few minutes."));
      }
      return true;
    }

    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!isOwnerPasswordValid(password)) {
      const nextState = state && state.blockedUntil <= now
        ? { count: state.count + 1, blockedUntil: 0 }
        : { count: 1, blockedUntil: 0 };
      if (nextState.count >= MAX_FAILED_LOGINS) {
        nextState.blockedUntil = now + LOGIN_WINDOW_MS;
      }
      failedLogins.set(ip, nextState);
      if (req.path.startsWith("/api/")) {
        res.status(401).json({ success: false, error: "Invalid owner password." });
      } else {
        res.status(401).type("html").send(loginPage("Invalid owner password."));
      }
      return true;
    }

    failedLogins.delete(ip);
    issueUserCookie(res, DEFAULT_OWNER_USER_ID, req);

    const isExplicitApiCall = req.path.startsWith("/api/") && (req.is("json") || !req.headers.accept?.includes("text/html"));
    if (isExplicitApiCall) {
      res.json({ success: true, user: getUserById(DEFAULT_OWNER_USER_ID) });
      return true;
    }

    res.redirect("/");
    return true;
  }

  if (req.method === "GET" && req.path === "/api/auth/owner/status") {
    const user = getAuthenticatedSessionUser(req);
    res.json({ success: true, authenticated: Boolean(user), user: user || null });
    return true;
  }

  return false;
}

export function startAuthMaintenance(): void {
  cleanupExpiredUserSessions();
  setInterval(() => {
    cleanupExpiredUserSessions();
    const now = Date.now();
    for (const [ip, state] of failedLogins) {
      if (state.blockedUntil && state.blockedUntil <= now) failedLogins.delete(ip);
    }
  }, 15 * 60 * 1000).unref();
}
