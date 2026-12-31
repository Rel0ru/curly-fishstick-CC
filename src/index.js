import { cleanTitle, hideKeys, taskName } from "./clean.js";
import { ftsQuery } from "./query.js";

const KINDS = ["user", "claude", "thinking", "command", "output", "system"];
const SCOPES = {
  talk: ["user", "claude"],
  work: ["user", "claude", "thinking", "command", "output"],
  all: KINDS,
};
const MAX_BODY = 6_000_000;
const MAX_TEXT = 40_000;
const LOGIN_DAYS = 90;
const COOKIE = "__Host-login";

const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });
const fail = (status, message) => json({ error: message }, status);

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);

function same(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return hex(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100_000 },
      key,
      256,
    ),
  );
}

const readAuth = (env, name) =>
  env.DB.prepare("SELECT value FROM auth WHERE name = ?1 AND (expires_at IS NULL OR expires_at > ?2)")
    .bind(name, Date.now())
    .first("value");
const writeAuth = (env, name, value) =>
  env.DB.prepare("INSERT OR REPLACE INTO auth (name, value, expires_at) VALUES (?1, ?2, NULL)").bind(name, value);

async function readJson(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(await new Blob(chunks).text());
  } catch {
    return null;
  }
}

async function tooManyAttempts(env, ip) {
  const since = Date.now() - 15 * 60_000;
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total, SUM(ip = ?1) AS mine FROM attempts WHERE at > ?2",
  )
    .bind(ip, since)
    .first();
  return row.mine >= 8 || row.total >= 60;
}
const noteAttempt = (env, ip) =>
  env.DB.batch([
    env.DB.prepare("INSERT INTO attempts (ip, at) VALUES (?1, ?2)").bind(ip, Date.now()),
    env.DB.prepare("DELETE FROM attempts WHERE at < ?1").bind(Date.now() - 86_400_000),
  ]);

async function startLogin(env) {
  const token = randomHex(32);
  const expires = Date.now() + LOGIN_DAYS * 86_400_000;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO logins (token_hash, expires_at) VALUES (?1, ?2)").bind(await sha256(token), expires),
    env.DB.prepare("DELETE FROM logins WHERE expires_at < ?1").bind(Date.now()),
  ]);
  return `${COOKIE}=${token}; Path=/; Max-Age=${LOGIN_DAYS * 86_400}; HttpOnly; Secure; SameSite=Strict`;
}

async function loginHash(request, env) {
  const token = (request.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  if (!token) return null;
  const hash = await sha256(token);
  const found = await env.DB.prepare("SELECT 1 AS ok FROM logins WHERE token_hash = ?1 AND expires_at > ?2")
    .bind(hash, Date.now())
    .first();
  return found ? hash : null;
}

async function newIngestKey(env) {
  const key = `cs_${randomHex(24)}`;
  return { key, statement: writeAuth(env, "ingest_key", await sha256(key)) };
}

// One-time setup: a code issued out of band lets the owner choose the password and see the hook's key once.
async function setup(request, env, ip) {
  if (await tooManyAttempts(env, ip)) return fail(429, "Too many tries. Wait 15 minutes.");
  const body = await readJson(request, 10_000);
  const code = await readAuth(env, "setup_code");
  if (!code) return fail(410, "This setup link has already been used or has expired.");
  if (typeof body?.code !== "string" || !same(await sha256(body.code), code)) {
    await noteAttempt(env, ip);
    return fail(403, "That setup link isn't valid.");
  }
  if (typeof body.password !== "string" || body.password.length < 10 || body.password.length > 200)
    return fail(400, "Use a password of at least 10 characters.");
  const salt = randomHex(16);
  const { key, statement } = await newIngestKey(env);
  await env.DB.batch([
    writeAuth(env, "password", `${salt}:${await hashPassword(body.password, salt)}`),
    statement,
    env.DB.prepare("DELETE FROM auth WHERE name = 'setup_code'"),
    env.DB.prepare("DELETE FROM logins"),
  ]);
  return json({ key }, 200, { "set-cookie": await startLogin(env) });
}

async function login(request, env, ip) {
  if (await tooManyAttempts(env, ip)) return fail(429, "Too many tries. Wait 15 minutes.");
  const body = await readJson(request, 10_000);
  const stored = await readAuth(env, "password");
  if (!stored) return fail(409, "Not set up yet. Open the setup link first.");
  const [salt, hash] = stored.split(":");
  const password = typeof body?.password === "string" ? body.password.slice(0, 200) : "";
  if (!same(await hashPassword(password, salt), hash)) {
    await noteAttempt(env, ip);
    return fail(403, "Wrong password.");
  }
  return json({ ok: true }, 200, { "set-cookie": await startLogin(env) });
}

const str = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
const iso = (value) => {
  const time = Date.parse(value);
  return Number.isNaN(time) ? new Date().toISOString() : new Date(time).toISOString();
};

// The hook's key can only add. It never returns stored text.
async function ingest(request, env) {
  const given = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const expected = await readAuth(env, "ingest_key");
  if (!expected || !given || !same(await sha256(given), expected)) return fail(401, "Wrong or missing key.");
  const body = await readJson(request, MAX_BODY);
  if (body === undefined) return fail(413, "Too large.");
  const session = body?.session;
  const id = str(session?.id, 200);
  if (!id || !Array.isArray(body.pieces) || body.pieces.length > 500) return fail(400, "Bad request.");
  const removed = await env.DB.prepare("SELECT 1 AS gone FROM removed WHERE session_id = ?1").bind(id).first();
  if (removed) return json({ added: 0, removed: true });

  const pieces = body.pieces
    .filter((p) => typeof p?.id === "string" && KINDS.includes(p.kind) && typeof p.text === "string" && p.text)
    .map((p) => ({ ...p, at: iso(p.at) }));
  const times = pieces.map((p) => p.at).sort();
  const now = new Date().toISOString();
  const link = /^https:\/\/claude\.ai\//.test(session.link ?? "") ? str(session.link, 300) : "";
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sessions (id, link, title, repo, branch, source, first_at, last_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT (id) DO UPDATE SET
         link = CASE WHEN excluded.link <> '' THEN excluded.link ELSE link END,
         title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE title END,
         repo = CASE WHEN excluded.repo <> '' THEN excluded.repo ELSE repo END,
         branch = CASE WHEN excluded.branch <> '' THEN excluded.branch ELSE branch END,
         first_at = MIN(first_at, excluded.first_at),
         last_at = MAX(last_at, excluded.last_at)`,
    ).bind(
      id,
      link,
      cleanTitle(str(session.title, 300)),
      str(session.repo, 200),
      session.branch === "HEAD" ? "" : str(session.branch, 200), // "HEAD" means no branch
      str(session.source, 40),
      times[0] ?? now,
      times.at(-1) ?? now,
    ),
    ...pieces.map((p) =>
      env.DB.prepare(
        "INSERT OR IGNORE INTO pieces (id, session_id, agent, at, kind, tool, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      ).bind(p.id.slice(0, 300), id, str(p.agent, 100), p.at, p.kind, str(p.tool, 200), hideKeys(p.text.slice(0, MAX_TEXT))),
    ),
  ]);
  const fired = pieces.find((p) => p.kind === "system" && p.tool === "routine_fire");
  if (fired)
    // Only when the task started this session. A task can also wake a session someone was already using.
    await env.DB.prepare(
      `UPDATE sessions SET task = ?2 WHERE id = ?1 AND NOT EXISTS (
         SELECT 1 FROM pieces WHERE session_id = ?1 AND kind = 'claude' AND n < (SELECT n FROM pieces WHERE id = ?3))`,
    ).bind(id, taskName(fired.text), fired.id.slice(0, 300)).run();
  return json({ added: results.slice(1).filter((r) => r.meta.changes > 0).length });
}

const SESSION_COLUMNS = "s.id, s.link, s.title, s.repo, s.branch, s.source, s.task, s.first_at, s.last_at";

async function search(url, env) {
  const text = (url.searchParams.get("q") ?? "").trim().slice(0, 300);
  const repo = url.searchParams.get("repo") ?? "";
  const kinds = SCOPES[url.searchParams.get("scope")] ?? SCOPES.work;
  const offset = Math.min(Math.max(Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0, 0), 5000);
  const size = 20;
  // Scheduled runs are left out unless asked for, but always counted so the page can offer them.
  const shown = url.searchParams.get("scheduled") === "true" ? "" : "AND s.task = ''";

  if (!text) {
    const [{ results }, count] = await env.DB.batch([
      env.DB.prepare(
        `SELECT ${SESSION_COLUMNS} FROM sessions s WHERE (?1 = '' OR s.repo = ?1) ${shown} ORDER BY s.last_at DESC LIMIT ?2 OFFSET ?3`,
      ).bind(repo, size + 1, offset),
      env.DB.prepare("SELECT COUNT(*) AS scheduled FROM sessions s WHERE (?1 = '' OR s.repo = ?1) AND s.task <> ''").bind(repo),
    ]);
    return json({ sessions: results.slice(0, size).map((s) => ({ ...s, hits: [] })), more: results.length > size, ...count.results[0] });
  }

  const match = ftsQuery(text);
  const list = kinds.map((k) => `'${k}'`).join(",");
  const found = `WITH found AS MATERIALIZED (
       SELECT p.n, p.session_id, p.at FROM pieces_fts f CROSS JOIN pieces p ON p.n = f.rowid
       WHERE f.pieces_fts MATCH ?1 AND p.kind IN (${list})
     ), grouped AS (
       SELECT session_id, COUNT(*) AS total, MAX(at) AS latest FROM found GROUP BY session_id
     )`;
  const matching = `FROM sessions s LEFT JOIN grouped g ON g.session_id = s.id
     WHERE (?2 = '' OR s.repo = ?2) AND (g.total > 0 OR instr(lower(s.title || ' ' || s.task), lower(?3)) > 0)`;
  const [{ results }, count] = await env.DB.batch([
    env.DB.prepare(
      `${found} SELECT ${SESSION_COLUMNS}, COALESCE(g.total, 0) AS total,
       (SELECT json_group_array(n) FROM (SELECT n FROM found WHERE session_id = s.id ORDER BY n DESC LIMIT 3)) AS top
       ${matching} ${shown} ORDER BY COALESCE(g.latest, s.last_at) DESC LIMIT ?4 OFFSET ?5`,
    ).bind(match || '"\u0001"', repo, text, size + 1, offset),
    env.DB.prepare(`${found} SELECT COUNT(*) AS scheduled ${matching} AND s.task <> ''`).bind(match || '"\u0001"', repo, text),
  ]);
  const sessions = results.slice(0, size).map(({ top, ...s }) => ({ ...s, top: JSON.parse(top) }));
  const wanted = sessions.flatMap((s) => s.top);
  const snippets = new Map();
  if (wanted.length) {
    const rows = await env.DB.prepare(
      `SELECT p.n, p.kind, p.tool, p.at, snippet(pieces_fts, 0, char(2), char(3), '…', 28) AS text
       FROM pieces_fts f CROSS JOIN pieces p ON p.n = f.rowid
       WHERE f.pieces_fts MATCH ?1 AND f.rowid IN (${wanted.map((n) => Number(n)).join(",")})`,
    )
      .bind(match)
      .all();
    for (const row of rows.results) snippets.set(row.n, row);
  }
  return json({
    sessions: sessions.map(({ top, ...s }) => ({ ...s, hits: top.map((n) => snippets.get(n)).filter(Boolean) })),
    more: results.length > size,
    ...count.results[0],
  });
}

async function openSession(url, env) {
  const id = url.searchParams.get("id") ?? "";
  const session = await env.DB.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions s WHERE s.id = ?1`).bind(id).first();
  if (!session) return fail(404, "That session isn't saved here.");
  const number = (name) => Number.parseInt(url.searchParams.get(name) ?? "", 10);
  const size = Math.min(Math.max(number("size") || 60, 1), 500);
  const columns = "n, id, agent, at, kind, tool, text";
  const kinds = url.searchParams.get("scope") === "all" ? "" : "AND kind <> 'system'";
  const older = (n, count) =>
    env.DB.prepare(`SELECT ${columns} FROM pieces WHERE session_id = ?1 AND n < ?2 ${kinds} ORDER BY n DESC LIMIT ?3`).bind(id, n, count);
  const newer = (n, count) =>
    env.DB.prepare(`SELECT ${columns} FROM pieces WHERE session_id = ?1 AND n >= ?2 ${kinds} ORDER BY n LIMIT ?3`).bind(id, n, count);
  let pieces;
  if (number("before")) pieces = (await older(number("before"), size).all()).results.reverse();
  else if (number("after")) pieces = (await newer(number("after") + 1, size).all()).results;
  else {
    const around = number("around") || 0;
    const [before, after] = await env.DB.batch([older(around, 10), newer(around, size)]);
    pieces = [...before.results.reverse(), ...after.results];
  }
  const ends = await env.DB.prepare(`SELECT MIN(n) AS first, MAX(n) AS last FROM pieces WHERE session_id = ?1 ${kinds}`).bind(id).first();
  return json({ session, pieces, first: ends.first, last: ends.last });
}

async function removeSession(request, env) {
  const body = await readJson(request, 10_000);
  const id = str(body?.id, 200);
  if (!id) return fail(400, "Bad request.");
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO removed (session_id, at) VALUES (?1, ?2)").bind(id, new Date().toISOString()),
    env.DB.prepare("DELETE FROM pieces WHERE session_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM sessions WHERE id = ?1").bind(id),
  ]);
  return json({ ok: true });
}

async function route(request, env) {
  const url = new URL(request.url);
  const at = `${request.method} ${url.pathname}`;
  const ip = request.headers.get("cf-connecting-ip") ?? "local";

  if (at === "POST /api/ingest") return ingest(request, env);
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) return fail(403, "Wrong origin.");
  if (at === "POST /api/setup") return setup(request, env, ip);
  if (at === "POST /api/login") return login(request, env, ip);

  const signedIn = await loginHash(request, env);
  if (!signedIn) return fail(401, "Sign in first.");
  switch (at) {
    case "GET /api/search":
      return search(url, env);
    case "GET /api/session":
      return openSession(url, env);
    case "GET /api/repos": {
      const { results } = await env.DB.prepare("SELECT DISTINCT repo FROM sessions WHERE repo <> '' ORDER BY repo").all();
      return json({ repos: results.map((r) => r.repo) });
    }
    case "POST /api/remove":
      return removeSession(request, env);
    case "POST /api/new-key": {
      const { key, statement } = await newIngestKey(env);
      await statement.run();
      return json({ key });
    }
    case "POST /api/logout":
      await env.DB.prepare("DELETE FROM logins WHERE token_hash = ?1").bind(signedIn).run();
      return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` });
    default:
      return fail(404, "Not found.");
  }
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (error) {
      console.error(JSON.stringify({ path: new URL(request.url).pathname, error: String(error) }));
      return fail(500, "Something broke on the server.");
    }
  },
};
