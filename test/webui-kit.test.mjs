import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The web GUI is built on Snille's WebUI Kit (src/web/kit/). A missing icon draws nothing and
// raises no error, so every icon the GUI asks for must be in the kit's sprite.
const webDir = new URL('../src/web/', import.meta.url);
const read = name => readFileSync(new URL(name, webDir), 'utf8');
const html = read('index.html');
const sprite = read('kit/icons.js');

describe('WebUI Kit', () => {
  it('is loaded by the page', () => {
    expect(html).toContain('data-skin="snille"');
    expect(html).toContain('<link rel="stylesheet" href="/kit/snille.css">');
    expect(html).toContain('<script src="/kit/icons.js"></script>');
    expect(html).toContain('<script src="/theme.js"></script>');
    expect(html.indexOf('/kit/snille.css')).toBeLessThan(html.indexOf('/style.css'));
    expect(read('kit/VERSION').trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('is loaded by the login page', () => {
    const login = read('login.html');
    expect(login).toContain('data-skin="snille"');
    expect(login).toContain('<link rel="stylesheet" href="/kit/snille.css">');
    expect(login).toContain('<script src="/kit/icons.js"></script>');
  });

  it('has every icon the GUI uses', () => {
    const used = new Set([...(html + read('login.html')).matchAll(/#lucide-([a-z0-9-]+)/g)].map(match => match[1]));
    for (const file of readdirSync(webDir).filter(name => name.endsWith('.js'))) {
      for (const match of read(file).matchAll(/lucideIcon\(\s*'([a-z0-9-]+)'/g)) used.add(match[1]);
      for (const match of read(file).matchAll(/lucideIcon\([^)]*\?\s*'([a-z0-9-]+)'\s*:\s*'([a-z0-9-]+)'/g)) {
        used.add(match[1]);
        used.add(match[2]);
      }
    }
    expect(used.size).toBeGreaterThan(20);
    const missing = [...used].filter(name => !sprite.includes(`id="lucide-${name}"`) && !sprite.includes(`id=\\"lucide-${name}\\"`));
    expect(missing).toEqual([]);
  });

  it('draws no interface icon with Font Awesome', () => {
    // Font Awesome is kept only for the heading and section icons a Note itself shows.
    expect(html).not.toMatch(/<i class="fa /);
  });
});
