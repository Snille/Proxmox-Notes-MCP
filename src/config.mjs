// Settings come from environment variables only, so a container needs no config file to start.
import { join } from 'node:path';

export function loadSettings(env = process.env) {
  const list = value => String(value ?? '').split(',').map(item => item.trim()).filter(Boolean);
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    dataDir: env.DATA_DIR ?? './data',
    // The Proxmox hosts and their API tokens. See targets.example.json.
    targetsFile: env.TARGETS_FILE ?? join(env.DATA_DIR ?? './data', 'targets.json'),
    // Host names the service answers to, for example "notes.example.com". Empty accepts any host.
    allowedHosts: list(env.ALLOWED_HOSTS),
    // When set, /api and /mcp need this key (Bearer, x-access-key or a session from the login page).
    accessKey: env.ACCESS_KEY || '',
    // When set, /mcp needs "Authorization: Bearer <token>". Use it when the reverse proxy lets /mcp through without its own login.
    // With ACCESS_KEY set as well, /mcp takes either; this token never opens /api.
    mcpToken: env.MCP_TOKEN || '',
    // Requests per minute per client address to /api and /mcp, as a burst that refills evenly. 0 turns it off.
    rateLimit: env.RATE_LIMIT === undefined || env.RATE_LIMIT === '' ? 600 : Math.max(0, Number(env.RATE_LIMIT) || 0)
  };
}
