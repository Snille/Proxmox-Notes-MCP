import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostHeaderValidation } from '@modelcontextprotocol/node';
import { bearerToken, createAuth, safeEqual } from './auth.mjs';
import { createMcpNodeHandler } from './mcp.mjs';
import { fetchDashboardIcon, searchDashboardIcons } from './dashboard-icons.mjs';
import * as z from 'zod';
import { fromLegacySelect, iconSetUrl, optionsSchema, withDefaults } from './options.mjs';
import { fetchCertificate, testTarget } from './proxmox/client.mjs';
import { resolveTarget } from './proxmox/targets.mjs';
import { createRateLimiter, isRateLimited } from './ratelimit.mjs';
import { executeTool } from './tools.mjs';
import { version } from './version.mjs';

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY'
};

// Icons in the preview may be embedded (data:) or come from an icon-set web server (https:).
const CONTENT_SECURITY_POLICY = "default-src 'self'; img-src 'self' data: https:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// Static files: the web GUI from src/web, and the Notes format modules from src/format, which
// the browser imports directly so the preview renders exactly like the server does.
const STATIC_ROOTS = [
  { prefix: '/format/', dir: resolve(fileURLToPath(new URL('./format/', import.meta.url))) },
  { prefix: '/', dir: resolve(fileURLToPath(new URL('./web/', import.meta.url))) }
];

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8'
};

const MAX_ICON_BYTES = 2_000_000;

async function staticFile(pathname) {
  const root = STATIC_ROOTS.find(r => pathname.startsWith(r.prefix));
  if (!root) {
    return null;
  }
  let relative = decodeURIComponent(pathname.slice(root.prefix.length));
  if (relative === '' || relative.endsWith('/')) {
    relative += 'index.html';
  }
  const file = resolve(root.dir, relative);
  const type = CONTENT_TYPES[extname(file).toLowerCase()];
  if (!type || !file.startsWith(root.dir + sep)) {
    return null;
  }
  try {
    if (!(await stat(file)).isFile()) {
      return null;
    }
  } catch {
    return null;
  }
  return { body: await readFile(file), type };
}

// Embedded icons make a Note up to 8 KB; this leaves room for an imported legacy file or options.
const MAX_BODY_BYTES = 2_000_000;
// An icon upload carries the original image too (up to 8 MB, about 10.7 MB as base64).
const ICON_UPLOAD_BYTES = 12_000_000;

function sendJson(res, status, document) {
  const body = JSON.stringify(document);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...SECURITY_HEADERS
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
  }
}

// Login is optional (ACCESS_KEY); without it the web GUI is meant to sit behind a reverse proxy
// with authentication. A browser page on another site must still not be able to call this service, so a request
// that carries an Origin header must come from the same host.
function isCrossOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) {
    return false;
  }
  try {
    return new URL(origin).host.toLowerCase() !== String(req.headers.host ?? '').toLowerCase();
  } catch {
    return true;
  }
}

function hasMcpToken(req, token) {
  const given = bearerToken(req);
  return Boolean(given) && safeEqual(given, token);
}

function sendUnauthorized(res, error = 'An access key is required') {
  const body = JSON.stringify({ error });
  res.writeHead(401, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'www-authenticate': 'Bearer',
    ...SECURITY_HEADERS
  });
  res.end(body);
}

// Login, logout and status for the web GUI. Open without a key, and counted by the rate limit.
async function handleAuth(req, res, url, auth) {
  if (req.method === 'GET' && url.pathname === '/api/auth/status') {
    sendJson(res, 200, { required: auth.enabled, signedIn: auth.enabled && auth.hasSession(req) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    if (!auth.enabled) {
      sendJson(res, 200, { required: false });
      return true;
    }
    const setCookie = auth.login(req, (await readJsonBody(req)).key);
    if (!setCookie) {
      sendUnauthorized(res, 'Wrong access key');
      return true;
    }
    res.setHeader('set-cookie', setCookie);
    sendJson(res, 200, { required: true, signedIn: true });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    if (auth.enabled) res.setHeader('set-cookie', auth.logout(req));
    sendJson(res, 200, { signedIn: false });
    return true;
  }
  return false;
}

function sendImage(res, data, type) {
  res.writeHead(200, { 'content-type': type, 'content-length': data.length, ...SECURITY_HEADERS });
  res.end(data);
}

// The icon library and dashboard-icons. Uploads carry a WebP drawn by the browser plus the
// original, as base64 in JSON.
async function handleIcons(req, res, url, icons, options) {
  const path = url.pathname;
  if (!icons || !(path.startsWith('/api/icons') || path.startsWith('/api/dashboard-icons'))) {
    return false;
  }
  if (req.method === 'GET' && path === '/api/icons') {
    const { width, height } = options.get().iconSet;
    sendJson(res, 200, { icons: icons.list(), size: { width, height } });
    return true;
  }
  if (req.method === 'POST' && path === '/api/icons') {
    sendJson(res, 200, { icon: await icons.add(await readJsonBody(req, ICON_UPLOAD_BYTES)) });
    return true;
  }
  const image = path.match(/^\/api\/icons\/([a-z0-9-]+)\.webp$/);
  if (req.method === 'GET' && image) {
    sendImage(res, (await icons.read(image[1])).data, 'image/webp');
    return true;
  }
  const original = path.match(/^\/api\/icons\/([a-z0-9-]+)\/original$/);
  if (req.method === 'GET' && original) {
    const { data, type } = await icons.readOriginal(original[1]);
    sendImage(res, data, type);
    return true;
  }
  const one = path.match(/^\/api\/icons\/([a-z0-9-]+)$/);
  if (one && req.method === 'PATCH') {
    sendJson(res, 200, { icon: await icons.rename(one[1], (await readJsonBody(req)).label) });
    return true;
  }
  if (one && req.method === 'DELETE') {
    await icons.remove(one[1]);
    sendJson(res, 200, { removed: one[1] });
    return true;
  }
  if (req.method === 'GET' && path === '/api/dashboard-icons') {
    sendJson(res, 200, await searchDashboardIcons(url.searchParams.get('q') ?? ''));
    return true;
  }
  const dashboard = path.match(/^\/api\/dashboard-icons\/([a-z0-9._-]+)\.png$/);
  if (req.method === 'GET' && dashboard) {
    sendImage(res, await fetchDashboardIcon(dashboard[1]), 'image/png');
    return true;
  }
  sendJson(res, 404, { error: 'Unknown icon endpoint' });
  return true;
}

// Icon generation: start a job, poll it, fetch its images, and test the ComfyUI hosts.
async function handleGenerator(req, res, url, generator) {
  const path = url.pathname;
  if (!generator || !(path.startsWith('/api/generate') || path === '/api/generator/test')) {
    return false;
  }
  if (req.method === 'POST' && path === '/api/generator/test') {
    const parsed = optionsSchema.shape.generator.safeParse(withDefaults({ generator: await readJsonBody(req) }).generator);
    if (!parsed.success) throw Object.assign(new Error(z.prettifyError(parsed.error)), { statusCode: 400 });
    sendJson(res, 200, await generator.test(parsed.data));
    return true;
  }
  if (req.method === 'POST' && path === '/api/generate') {
    sendJson(res, 200, { job: await generator.start(await readJsonBody(req)) });
    return true;
  }
  const job = path.match(/^\/api\/generate\/([0-9a-f-]{36})$/);
  if (req.method === 'GET' && job) {
    sendJson(res, 200, { job: generator.publicJob(generator.get(job[1])) });
    return true;
  }
  const image = path.match(/^\/api\/generate\/([0-9a-f-]{36})\/(\d)\.png$/);
  if (req.method === 'GET' && image) {
    sendImage(res, generator.image(image[1], Number(image[2])), 'image/png');
    return true;
  }
  sendJson(res, 404, { error: 'Unknown generator endpoint' });
  return true;
}

async function handleSettings(req, url, proxmox) {
  const store = proxmox?.store;
  if (!url.pathname.startsWith('/api/settings/')) {
    return null;
  }
  // Converts the old generator's select.json for the settings form; nothing is saved here.
  if (req.method === 'POST' && url.pathname === '/api/settings/import-select') {
    const { selectJson } = await readJsonBody(req);
    try {
      return { body: fromLegacySelect(selectJson) };
    } catch (error) {
      throw Object.assign(error, { statusCode: 400 });
    }
  }
  if (!store) {
    throw Object.assign(new Error('Host settings are not available in this setup'), { statusCode: 404 });
  }
  if (req.method === 'GET' && url.pathname === '/api/settings/hosts') {
    return { body: { hosts: store.list(), file: store.file } };
  }
  if (req.method === 'POST' && url.pathname === '/api/settings/certificate') {
    const { baseUrl } = await readJsonBody(req);
    return { body: await fetchCertificate(String(baseUrl ?? '')) };
  }
  if (req.method === 'POST' && url.pathname === '/api/settings/hosts/test') {
    const target = await resolveTarget(store.merge(await readJsonBody(req)));
    try {
      return { body: await testTarget(target) };
    } catch (error) {
      return { body: { ok: false, error: error.message } };
    }
  }
  const match = url.pathname.match(/^\/api\/settings\/hosts\/([a-z0-9-]+)$/);
  if (match && req.method === 'PUT') {
    const input = await readJsonBody(req);
    if (input.id !== match[1]) {
      throw Object.assign(new Error('The id in the path and in the body differ'), { statusCode: 400 });
    }
    const host = await store.upsert(input);
    await proxmox.reload();
    return { body: { host } };
  }
  if (match && req.method === 'DELETE') {
    await store.remove(match[1]);
    await proxmox.reload();
    return { body: { removed: match[1] } };
  }
  return { status: 404, body: { error: 'Unknown settings endpoint' } };
}

export function createNotesServer({ settings, options, tools, proxmox, icons, generator, webSets }) {
  const toolMap = new Map(tools.map(tool => [tool.name, tool]));
  const validateHost = settings.allowedHosts.length ? hostHeaderValidation(settings.allowedHosts) : null;
  const mcp = createMcpNodeHandler(tools);
  const limiter = createRateLimiter({ perMinute: settings.rateLimit });
  const auth = createAuth({ accessKey: settings.accessKey });

  const server = createServer(async (req, res) => {
    if (validateHost && !validateHost(req, res)) {
      return;
    }
    if (isCrossOrigin(req)) {
      sendJson(res, 403, { error: 'Cross-origin requests are not allowed' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (isRateLimited(url.pathname, req.method)) {
      const { allowed, retryAfter } = limiter.take(req.socket.remoteAddress ?? 'unknown');
      if (!allowed) {
        res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(retryAfter), ...SECURITY_HEADERS });
        res.end(JSON.stringify({ error: 'Too many requests' }));
        return;
      }
    }
    try {
      if (req.method === 'GET' && url.pathname === '/health/live') {
        sendJson(res, 200, { ok: true, version });
        return;
      }

      // The access key. The health check above, the login endpoints and the GUI's static files
      // stay open; the page itself sends a browser without a session to the login page.
      if (await handleAuth(req, res, url, auth)) {
        return;
      }
      if (url.pathname === '/mcp') {
        // MCP_TOKEN opens /mcp only; ACCESS_KEY (or a session) opens /mcp and /api.
        const open = !settings.mcpToken && !auth.enabled;
        if (!open && !auth.hasKey(req) && !auth.hasSession(req) && !(settings.mcpToken && hasMcpToken(req, settings.mcpToken))) {
          sendUnauthorized(res);
          return;
        }
      } else if (url.pathname.startsWith('/api/') && !auth.allows(req)) {
        sendUnauthorized(res);
        return;
      }
      if (auth.enabled && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && !auth.allows(req)) {
        res.writeHead(302, { location: '/login.html', ...SECURITY_HEADERS });
        res.end();
        return;
      }

      // The icons of a web icon set, for the Web server tab of the icon dialog.
      const webSetMatch = url.pathname.match(/^\/api\/web-sets\/(\d{1,2})\/icons$/);
      if (req.method === 'GET' && webSetMatch && webSets) {
        sendJson(res, 200, await webSets.icons(webSetMatch[1], { refresh: url.searchParams.has('refresh') }));
        return;
      }
      // Writes an icon (base64 image, drawn at the set's size) into a web set that has a folder.
      if (req.method === 'POST' && webSetMatch && webSets) {
        sendJson(res, 200, { written: await webSets.write(webSetMatch[1], await readJsonBody(req, ICON_UPLOAD_BYTES)) });
        return;
      }
      // Tests a web set from the settings form before it is saved.
      if (req.method === 'POST' && url.pathname === '/api/web-sets/test' && webSets) {
        const parsed = optionsSchema.shape.webSets.element.safeParse(await readJsonBody(req));
        if (!parsed.success) throw Object.assign(new Error(z.prettifyError(parsed.error)), { statusCode: 400 });
        sendJson(res, 200, await webSets.iconsOf(parsed.data, { refresh: true }));
        return;
      }

      // An icon from the import icon set or from web set number "set", fetched by the server so the
      // browser can show and embed it (a canvas cannot read a cross-origin image). Only URLs built
      // from a configured set are fetched.
      if (req.method === 'GET' && url.pathname === '/api/icon') {
        const setParam = url.searchParams.get('set');
        const set = setParam === null ? options.get().iconSet : options.get().webSets[Number(setParam)];
        const source = iconSetUrl(set, url.searchParams.get('key'));
        if (!source || !/^[\w.-]+-$/.test(url.searchParams.get('key'))) {
          sendJson(res, 400, { error: 'An icon-set key is required, and an icon set must be configured' });
          return;
        }
        const upstream = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => null);
        const type = upstream?.headers.get('content-type') ?? '';
        if (!upstream?.ok || !type.startsWith('image/') || type.includes('svg')) {
          sendJson(res, 502, { error: `The icon set did not return a raster image for this key (${upstream ? upstream.status : 'not reachable'})` });
          return;
        }
        const body = Buffer.from(await upstream.arrayBuffer());
        if (body.length > MAX_ICON_BYTES) {
          sendJson(res, 502, { error: 'The icon is larger than 2 MB' });
          return;
        }
        res.writeHead(200, { 'content-type': type, 'content-length': body.length, ...SECURITY_HEADERS });
        res.end(body);
        return;
      }

      const asset = req.method === 'GET' && await staticFile(url.pathname);
      if (asset) {
        res.writeHead(200, {
          'content-type': asset.type,
          'content-length': asset.body.length,
          'content-security-policy': CONTENT_SECURITY_POLICY,
          ...SECURITY_HEADERS
        });
        res.end(asset.body);
        return;
      }

      if (url.pathname === '/mcp') {
        await mcp.nodeHandler(req, res);
        return;
      }

      // The settings page. Not offered over MCP: token secrets should not pass through an assistant.
      if (await handleIcons(req, res, url, icons, options)) {
        return;
      }
      if (await handleGenerator(req, res, url, generator)) {
        return;
      }

      const settingsResult = await handleSettings(req, url, proxmox);
      if (settingsResult) {
        sendJson(res, settingsResult.status ?? 200, settingsResult.body);
        return;
      }

      if (url.pathname === '/api/options') {
        if (req.method === 'GET') {
          sendJson(res, 200, options.get());
          return;
        }
        if (req.method === 'PUT') {
          sendJson(res, 200, await options.save(await readJsonBody(req)));
          return;
        }
      }

      const toolMatch = req.method === 'POST' && url.pathname.match(/^\/api\/tools\/([a-z0-9_]+)$/);
      if (toolMatch) {
        const tool = toolMap.get(toolMatch[1]);
        if (!tool) {
          sendJson(res, 404, { error: 'Unknown tool' });
          return;
        }
        sendJson(res, 200, await executeTool(tool, await readJsonBody(req)));
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      const status = error.statusCode ?? 500;
      if (status >= 500) {
        console.error(JSON.stringify({ level: 'error', component: 'http', path: url.pathname, message: error.message }));
      }
      if (!res.headersSent) {
        sendJson(res, status, { error: status >= 500 ? 'Internal error' : error.message });
      }
    }
  });

  server.on('close', () => mcp.close());
  return server;
}
