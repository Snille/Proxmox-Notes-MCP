// The optional access key (ACCESS_KEY). When it is set, /api and /mcp need the key, given as
// "Authorization: Bearer <key>" or "x-access-key: <key>", or a session cookie from the login page.
// Sessions are kept in memory only, so a restart signs everyone out.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'proxmox_notes_session';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const MAX_SESSIONS = 1000;

// Both sides are hashed first, so the compare takes the same time whatever the length of the input.
export function safeEqual(given, expected) {
  const a = createHash('sha256').update(String(given)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

export function bearerToken(req) {
  const header = String(req.headers.authorization ?? '');
  return /^Bearer /i.test(header) ? header.slice(7).trim() : '';
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

// Secure when the request came over HTTPS, directly or through a proxy that says so.
function isHttps(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return Boolean(req.socket?.encrypted) || forwarded === 'https';
}

export function createAuth({ accessKey = '', now = () => Date.now() } = {}) {
  // Session id -> expiry time. A Map keeps insertion order, so the first entry is the oldest.
  const sessions = new Map();

  const sessionOf = req => {
    const id = cookieValue(req, SESSION_COOKIE);
    if (!id) return '';
    const expires = sessions.get(id);
    if (!expires) return '';
    if (expires <= now()) {
      sessions.delete(id);
      return '';
    }
    return id;
  };

  const cookie = (req, value, maxAge) =>
    `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

  return {
    enabled: Boolean(accessKey),

    // True when the request carries the key in a header.
    hasKey(req) {
      if (!accessKey) return false;
      const header = req.headers['x-access-key'];
      if (typeof header === 'string' && header && safeEqual(header, accessKey)) return true;
      const bearer = bearerToken(req);
      return Boolean(bearer) && safeEqual(bearer, accessKey);
    },

    hasSession(req) {
      return Boolean(accessKey) && Boolean(sessionOf(req));
    },

    // The key or a session. Always true when no key is set.
    allows(req) {
      return !accessKey || this.hasKey(req) || this.hasSession(req);
    },

    // Checks a key typed on the login page; returns the Set-Cookie header, or null for a wrong key.
    login(req, key) {
      if (!accessKey || typeof key !== 'string' || !safeEqual(key, accessKey)) return null;
      const time = now();
      for (const [id, expires] of sessions) {
        if (expires <= time) sessions.delete(id);
      }
      while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      const id = randomBytes(32).toString('base64url');
      sessions.set(id, time + SESSION_SECONDS * 1000);
      return cookie(req, id, SESSION_SECONDS);
    },

    // Ends the session, if any; returns the Set-Cookie header that clears the cookie.
    logout(req) {
      const id = cookieValue(req, SESSION_COOKIE);
      if (id) sessions.delete(id);
      return cookie(req, '', 0);
    }
  };
}
