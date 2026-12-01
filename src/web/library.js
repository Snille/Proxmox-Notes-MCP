// The icon library in the browser: listing, adding (the browser draws each icon at the instance's
// icon size and encodes WebP, so the server needs no image library), the picker dialog with the
// library and dashboard-icons, and the Font Awesome 4 icon list for heading icons.
import { t } from './i18n.js';
import { lucideIcon } from './lucide.js';

const MAX_ORIGINAL_BYTES = 8_000_000;

async function request(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? response.statusText);
  return data;
}

export const iconUrl = id => `/api/icons/${encodeURIComponent(id)}.webp`;

export function listIcons() {
  return request('GET', '/api/icons');
}

export function renameIcon(id, label) {
  return request('PATCH', `/api/icons/${encodeURIComponent(id)}`, { label });
}

export function removeIcon(id) {
  return request('DELETE', `/api/icons/${encodeURIComponent(id)}`);
}

async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Draws the image inside a width × height box, keeping its proportions, as a PNG (for icon packs).
export async function drawPng(blob, width, height) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  const scale = Math.min(width / bitmap.width, height / bitmap.height);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  context.drawImage(bitmap, Math.round((width - w) / 2), Math.round((height - h) / 2), w, h);
  bitmap.close();
  return new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
}

// The quality of the stored icon, and of the smaller copies kept with it. The server cannot encode
// images, so over MCP it puts in the largest copy that makes a Note fit, as the editor would encode
// the icon again.
const ICON_QUALITY = 0.85;
const VARIANT_QUALITIES = [0.65, 0.45];

// Draws the image inside a width × height box, keeping its proportions, and encodes WebP, plus the
// smaller copies (only those that really are smaller).
async function drawWebp(blob, width, height) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  const scale = Math.min(width / bitmap.width, height / bitmap.height);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  context.drawImage(bitmap, Math.round((width - w) / 2), Math.round((height - h) / 2), w, h);
  bitmap.close();
  const encode = quality => new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
  const webp = await encode(ICON_QUALITY);
  if (!webp || webp.type !== 'image/webp') throw new Error(t('lib.noWebp'));
  const variants = [];
  let smallest = webp.size;
  for (const quality of VARIANT_QUALITIES) {
    const variant = await encode(quality);
    if (variant?.type === 'image/webp' && variant.size < smallest) {
      variants.push({ quality, blob: variant });
      smallest = variant.size;
    }
  }
  return { webp, variants };
}

// The icon is drawn from blob; the original kept with it is `original` when given (for example
// the untrimmed generated image), otherwise blob itself.
export async function addIcon({ label, blob, original = blob, source, size, generation, replace = false }) {
  const { webp, variants } = await drawWebp(blob, size.width, size.height);
  return (await request('POST', '/api/icons', {
    label,
    webp: await base64(webp),
    quality: ICON_QUALITY,
    variants: await Promise.all(variants.map(async variant => ({ quality: variant.quality, webp: await base64(variant.blob) }))),
    original: original.size <= MAX_ORIGINAL_BYTES ? await base64(original) : undefined,
    width: size.width,
    height: size.height,
    source,
    generation,
    replace
  })).icon;
}

// Crops the transparent border off an image (a generated icon after background removal), keeping
// a small margin, so the icon fills its box like the hand-made ones. Returns a PNG blob.
export async function trimTransparent(blob, margin = 0.02) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
  let top = height, left = width, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 16) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        bottom = y;
      }
    }
  }
  if (right < 0) return blob;
  const pad = Math.round(Math.max(right - left, bottom - top) * margin);
  left = Math.max(0, left - pad);
  top = Math.max(0, top - pad);
  right = Math.min(width - 1, right + pad);
  bottom = Math.min(height - 1, bottom + pad);
  const crop = document.createElement('canvas');
  crop.width = right - left + 1;
  crop.height = bottom - top + 1;
  crop.getContext('2d').drawImage(canvas, left, top, crop.width, crop.height, 0, 0, crop.width, crop.height);
  return new Promise(resolve => crop.toBlob(resolve, 'image/png'));
}

// "sonarr01-512x512.png" -> key "sonarr01". A size suffix is dropped, also a mistyped one such as
// "-512x1512". The name comes from the icon-set list when the key is in it ("Sonarr 01"), or is
// made from the key ("deluge03" -> "Deluge 03").
export function labelFromFile(fileName, images = []) {
  const key = fileName.replace(/\.[a-z0-9]+$/i, '').replace(/-\d+x\d+$/i, '');
  const known = images.find(image => image.key.replace(/-$/, '').toLowerCase() === key.toLowerCase());
  if (known) return known.label;
  const words = key.replace(/[_-]+/g, ' ').replace(/([a-z])(\d+)$/i, '$1 $2').trim();
  return words ? words.replace(/\b\w/g, c => c.toUpperCase()) : 'Icon';
}
export const labelFromName = name => name.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

// ---------- the grid ----------

/**
 * Renders icons as cards. options: { el, selected, onPick, onRename, onRemove, selection, onSelect }.
 * Without onRename/onRemove the cards are only for picking. With selection (a Set of ids) each card
 * gets a check box, for example to download icons as a pack.
 */
export function renderGrid(container, icons, { el, selected, onPick, onRename, onRemove, emptyText, selection, onSelect }) {
  container.replaceChildren();
  if (!icons.length) {
    container.append(el('p', { class: 'muted small', text: emptyText ?? t('lib.empty') }));
    return;
  }
  for (const icon of icons) {
    const card = el('div', { class: `icon-card${icon.id === selected ? ' selected' : ''}`, title: icon.label });
    const image = el('img', { src: icon.src ?? iconUrl(icon.id), alt: '', loading: 'lazy' });
    const pick = el('button', { type: 'button', class: 'icon-card-pick', 'aria-label': icon.label, onclick: () => onPick?.(icon) }, [image]);
    const label = el('span', { class: 'icon-card-label', text: icon.label });
    card.append(pick, label);
    if (selection) {
      card.classList.toggle('chosen', selection.has(icon.id));
      card.append(el('input', {
        type: 'checkbox', class: 'icon-card-select', 'aria-label': icon.label, checked: selection.has(icon.id),
        onchange: event => {
          if (event.target.checked) selection.add(icon.id);
          else selection.delete(icon.id);
          card.classList.toggle('chosen', event.target.checked);
          onSelect?.();
        }
      }));
    }
    if (onRename || onRemove) {
      const tools = el('div', { class: 'icon-card-tools' });
      if (onRename) {
        tools.append(el('button', { type: 'button', class: 'icon-btn small', title: t('lib.rename'), onclick: () => {
          const next = prompt(t('lib.renamePrompt'), icon.label);
          if (next && next.trim() && next.trim() !== icon.label) onRename(icon, next.trim());
        } }, [lucideIcon('pencil')]));
      }
      if (onRemove) {
        tools.append(el('button', { type: 'button', class: 'icon-btn small danger-hover', title: t('remove'), onclick: () => {
          if (confirm(t('lib.removeConfirm', { name: icon.label }))) onRemove(icon);
        } }, [lucideIcon('trash-2')]));
      }
      card.append(tools);
    }
    container.append(card);
  }
}

export const matches = (icon, filter) => !filter || `${icon.id} ${icon.label}`.toLowerCase().includes(filter.toLowerCase());

// ---------- the picker dialog ----------

let picker = null;

/**
 * Opens the icon dialog. mode "pick" resolves with the chosen library icon; mode "add" keeps the
 * dialog open so several dashboard-icons can be added to the library. Returns a promise of the
 * chosen icon, or null when the dialog is closed.
 */
export function openIconDialog({ el, toast, size, images = [], mode = 'pick', tab = 'library', generator = null, name = '', webSets = [] }) {
  const dialog = document.getElementById('iconDialog');
  const state = { icons: [], resolve: null };
  picker = state;
  const $ = id => document.getElementById(id);

  // A new icon (uploaded, from dashboard-icons or generated) goes into the Note only when ticked;
  // otherwise it is just added to the library and the dialog stays open.
  const embedNew = () => mode === 'pick' && $('iconDialogEmbed').checked;

  // Resolves with a library icon, or with { link } for an image the Note links to.
  const choose = icon => {
    if (mode === 'pick') {
      dialog.close();
      state.resolve?.(icon);
      state.resolve = null;
    }
  };

  // ---------- web icon sets ----------

  const webIcons = { set: null, icons: [] };
  const webIconSrc = (set, key) => `/api/icon?set=${set}&key=${encodeURIComponent(key)}`;
  const showWeb = () => {
    const filter = $('webSearch').value.trim().toLowerCase();
    const shown = webIcons.icons.filter(icon => !filter || `${icon.key} ${icon.label}`.toLowerCase().includes(filter));
    $('webCount').textContent = t('lib.count', { shown: shown.length, total: webIcons.icons.length });
    renderGrid($('webGrid'), shown.map(icon => ({ ...icon, id: icon.key, src: webIconSrc(webIcons.set, icon.key) })), {
      el,
      emptyText: t('web.none'),
      onPick: item => pickWeb(item)
    });
  };
  const loadWeb = async (refresh = false) => {
    const set = Number($('webSet').value || 0);
    $('webGrid').replaceChildren(el('p', { class: 'muted small', text: t('loading') }));
    try {
      const found = await request('GET', `/api/web-sets/${set}/icons${refresh ? '?refresh=1' : ''}`);
      webIcons.set = set;
      webIcons.icons = found.icons;
      webIcons.size = found.size;
      showWeb();
    } catch (error) {
      $('webGrid').replaceChildren(el('p', { class: 'bad small', text: error.message }));
    }
  };
  const pickWeb = async item => {
    const linking = mode === 'pick' && document.querySelector('input[name="webMode"]:checked')?.value === 'link';
    if (linking) {
      choose({ link: { src: item.url, width: webIcons.size.width, height: webIcons.size.height, key: item.key }, label: item.label });
      return;
    }
    try {
      const response = await fetch(item.src);
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
      const set = webSets[webIcons.set];
      const icon = await addIcon({ label: item.label, blob: await response.blob(), source: `web:${set?.name ?? webIcons.set}:${item.key}`, size });
      state.icons.push(icon);
      toast(t('lib.added', { name: icon.label }));
      if (embedNew()) choose(icon);
    } catch (error) {
      toast(error.message, 'bad');
    }
  };
  const fillWeb = () => {
    const ready = webSets.length > 0;
    $('webReady').hidden = !ready;
    $('webNotReady').hidden = ready;
    $('webModeRow').hidden = mode !== 'pick';
    $('webSet').replaceChildren(...webSets.map((set, index) => el('option', { value: String(index), text: set.name })));
    $('webSet').hidden = webSets.length < 2;
    $('webSearch').value = '';
    $('webGrid').replaceChildren();
    webIcons.icons = [];
  };

  const removeFromLibrary = async icon => {
    try {
      await removeIcon(icon.id);
      state.icons = state.icons.filter(item => item.id !== icon.id);
      toast(t('lib.removed', { name: icon.label }));
      showLibrary();
    } catch (error) {
      toast(error.message, 'bad');
    }
  };
  const showLibrary = () => renderGrid($('iconDialogGrid'), state.icons.filter(icon => matches(icon, $('iconDialogSearch').value.trim())), { el, onPick: choose, onRemove: removeFromLibrary, emptyText: t('lib.emptyPick') });

  const loadLibrary = async () => {
    try {
      state.icons = (await listIcons()).icons;
      showLibrary();
    } catch (error) {
      toast(error.message, 'bad');
    }
  };

  let searchTimer;
  const searchDashboard = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const query = $('dashboardSearch').value.trim();
      const grid = $('dashboardGrid');
      grid.replaceChildren(el('p', { class: 'muted small', text: t('loading') }));
      try {
        const found = await request('GET', `/api/dashboard-icons?q=${encodeURIComponent(query)}`);
        $('dashboardCount').textContent = t('lib.dashboardCount', { shown: found.names.length, total: found.total });
        const existing = new Set(state.icons.map(icon => icon.source));
        renderGrid(grid, found.names.map(name => ({ id: name, label: name, src: `/api/dashboard-icons/${name}.png`, added: existing.has(`dashboard-icons:${name}`) })), {
          el,
          emptyText: t('lib.dashboardNone'),
          onPick: async item => {
            try {
              const blob = await (await fetch(item.src)).blob();
              const icon = await addIcon({ label: labelFromName(item.id), blob, source: `dashboard-icons:${item.id}`, size });
              state.icons.push(icon);
              toast(t('lib.added', { name: icon.label }));
              if (embedNew()) choose(icon);
            } catch (error) {
              toast(error.message, 'bad');
            }
          }
        });
      } catch (error) {
        grid.replaceChildren(el('p', { class: 'bad small', text: error.message }));
      }
    }, 250);
  };

  // ---------- create with AI ----------

  const styles = generator?.styles ?? [];
  const tickedStyles = () => [...$('genStyleTags').querySelectorAll('input:checked')].map(box => box.value);
  // This browser remembers which styles were ticked last time; otherwise the settings decide.
  const STYLE_KEY = 'proxmox-notes.generatorStyles';
  const rememberedStyles = () => {
    try {
      const names = JSON.parse(localStorage.getItem(STYLE_KEY));
      return Array.isArray(names) ? names : null;
    } catch {
      return null;
    }
  };
  const rememberStyles = () => {
    try {
      localStorage.setItem(STYLE_KEY, JSON.stringify(tickedStyles()));
    } catch {
      // Storage may be blocked; the settings then decide next time.
    }
  };
  // The same order and joining as the server's buildPrompt.
  const showPrompt = () => {
    const subject = $('genSubject').value.trim().replace(/[.\s]+$/, '');
    const ticked = tickedStyles();
    const parts = styles.filter(style => ticked.includes(style.name)).map(style => style.prompt.trim());
    $('genPrompt').textContent = subject ? [...parts, (generator.subjectPrefix ?? 'Motif:').trim(), `${subject}.`].filter(Boolean).join(' ') : '';
  };

  // Where a chosen AI image goes: the library, or the ticked web sets that have a folder. This
  // browser remembers the choice.
  const TARGET_KEY = 'proxmox-notes.generatorTarget';
  const writableSets = webSets.map((set, index) => ({ ...set, index })).filter(set => set.folder);
  const target = () => (writableSets.length && document.querySelector('input[name="genTarget"]:checked')?.value === 'web' ? 'web' : 'library');
  const showTarget = () => {
    $('genWebTarget').hidden = target() !== 'web';
    try {
      localStorage.setItem(TARGET_KEY, target());
    } catch {
      // Storage may be blocked; the library is then the default next time.
    }
  };
  const keyFromLabel = label => label.toLowerCase().replace(/\s+/g, '').replace(/[^\w.-]/g, '');

  const writeToWeb = async (set, key, image, replace = false) => {
    const response = await fetch(`/api/web-sets/${set.index}/icons`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, image, replace })
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409 && !replace && confirm(t('gen.webExists', { error: data.error }))) return writeToWeb(set, key, image, true);
    if (response.status === 409) return null;
    if (!response.ok) throw new Error(data.error ?? response.statusText);
    return data.written;
  };

  const keepOnWeb = async (label, src) => {
    const key = $('genKey').value.trim() || keyFromLabel(label);
    const ticked = writableSets.filter(set => $('genWebSets').querySelector(`input[value="${set.index}"]`)?.checked);
    if (!key || !ticked.length) {
      toast(t('gen.webNeed'), 'bad');
      return null;
    }
    try {
      const image = await base64(await trimTransparent(await (await fetch(src)).blob()));
      const written = [];
      for (const set of ticked) {
        const done = await writeToWeb(set, key, image);
        if (done) written.push(done);
      }
      if (!written.length) return null;
      const message = t('gen.webSaved', { files: written.map(item => `${item.set}: ${item.file}`).join(', ') });
      toast(message);
      const first = written[0];
      if (embedNew()) choose({ link: { src: first.url, width: first.width, height: first.height, key: first.key }, label });
      return message;
    } catch (error) {
      toast(error.message, 'bad');
      return null;
    }
  };

  const keepGenerated = async (job, label, src) => {
    if (target() === 'web') return keepOnWeb(label, src);
    try {
      const original = await (await fetch(src)).blob();
      const icon = await addIcon({
        label,
        blob: await trimTransparent(original),
        original,
        source: 'comfyui',
        size,
        generation: { subject: job.subject, style: job.styles.join(', '), prompt: job.prompt, seed: job.seed }
      });
      state.icons.push(icon);
      const message = t('gen.librarySaved', { name: icon.label });
      toast(message);
      if (embedNew()) choose(icon);
      return message;
    } catch (error) {
      toast(error.message, 'bad');
      return null;
    }
  };

  // Shows on the clicked image and next to Create that it is being saved, and then where it went,
  // since the dialog stays open when the icon does not go into the Note.
  const keepWithFeedback = async (job, label, item) => {
    const card = [...$('genGrid').children].find(child => child.querySelector('img')?.getAttribute('src') === item.src);
    if (!card || card.classList.contains('saving')) return;
    const badge = card.querySelector('.icon-card-badge') ?? el('span', { class: 'icon-card-badge' });
    card.classList.remove('saved');
    card.classList.add('saving');
    badge.textContent = t('gen.saving');
    card.append(badge);
    const status = $('genStatus');
    status.className = 'small';
    status.textContent = t('gen.saving');
    const message = await keepGenerated(job, label, item.src);
    card.classList.remove('saving');
    if (message) {
      card.classList.add('saved');
      badge.replaceChildren(lucideIcon('check'), ` ${t('gen.saved')}`);
      status.className = 'small test-ok';
      status.textContent = message;
    } else {
      badge.remove();
      status.textContent = '';
    }
  };

  const generate = async () => {
    const label = $('genName').value.trim();
    const subject = $('genSubject').value.trim();
    if (!label || !subject) {
      toast(t('gen.needBoth'), 'bad');
      return;
    }
    const button = $('btnGenerate');
    const status = $('genStatus');
    button.disabled = true;
    status.className = 'small';
    $('genGrid').replaceChildren();
    try {
      let { job } = await request('POST', '/api/generate', {
        subject, styles: tickedStyles(), count: Number($('genCount').value), host: $('genHost').value || undefined
      });
      state.job = job.id;
      while (job.state === 'queued' || job.state === 'running') {
        status.textContent = t(`gen.${job.state}`, { seconds: Math.round(job.elapsedMs / 1000), host: job.host });
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (picker !== state || state.job !== job.id) return;
        job = (await request('GET', `/api/generate/${job.id}`)).job;
      }
      if (job.state === 'error') throw new Error(job.error);
      status.textContent = t('gen.done', { seconds: Math.round(job.elapsedMs / 1000), host: job.host });
      renderGrid($('genGrid'), job.images.map((src, index) => ({ id: `${job.id}-${index}`, label: `${label} ${index + 1}`, src })), {
        el,
        onPick: item => keepWithFeedback(job, label, item)
      });
    } catch (error) {
      status.textContent = '';
      toast(error.message, 'bad');
    } finally {
      button.disabled = false;
    }
  };

  const fillGenerator = () => {
    const ready = Boolean(generator?.hosts?.length);
    $('genReady').hidden = !ready;
    $('genNotReady').hidden = ready;
    if (!ready) return;
    const remembered = rememberedStyles();
    $('genStyleTags').replaceChildren(...styles.map(style => el('label', { class: 'icon-chip style-tag', title: style.prompt }, [
      el('input', { type: 'checkbox', value: style.name, checked: remembered ? remembered.includes(style.name) : style.checked }),
      el('span', { text: style.name })
    ])));
    $('genCount').value = String(generator.count);
    $('genHost').replaceChildren(el('option', { value: '', text: t('gen.autoHost') }), ...generator.hosts.map(url => el('option', { value: url, text: url })));
    $('genName').value = name;
    $('genKey').value = '';
    $('genTargetRow').hidden = !writableSets.length;
    $('genWebSets').replaceChildren(...writableSets.map(set => el('label', { class: 'icon-chip style-tag', title: set.folder }, [
      el('input', { type: 'checkbox', value: String(set.index), checked: true }),
      el('span', { text: `${set.name} (${set.width} × ${set.height})` })
    ])));
    let lastTarget = 'library';
    try {
      lastTarget = localStorage.getItem(TARGET_KEY) ?? 'library';
    } catch {
      // Storage may be blocked.
    }
    for (const radio of document.querySelectorAll('input[name="genTarget"]')) radio.checked = radio.value === lastTarget;
    showTarget();
    $('genSubject').value = '';
    $('genStatus').textContent = '';
    $('genGrid').replaceChildren();
    showPrompt();
  };

  const setTab = name => {
    for (const button of dialog.querySelectorAll('[data-icon-tab]')) button.classList.toggle('on', button.dataset.iconTab === name);
    $('iconTabLibrary').hidden = name !== 'library';
    $('iconTabDashboard').hidden = name !== 'dashboard';
    $('iconTabGenerate').hidden = name !== 'generate';
    $('iconTabWeb').hidden = name !== 'web';
    if (name === 'web' && webSets.length && !webIcons.icons.length) loadWeb();
    // The check box sits next to the search box of the tab that is shown.
    ({ library: $('iconDialogSearch'), dashboard: $('dashboardCount'), web: $('webCount'), generate: $('genStatus') })[name].after($('iconDialogEmbedRow'));
    $('iconDialogEmbedRow').hidden = mode !== 'pick';
    if (name === 'dashboard' && !$('dashboardGrid').childElementCount) searchDashboard();
    if (name === 'library') showLibrary();
  };

  // Bind once; handlers read the current picker state.
  if (!dialog.dataset.bound) {
    dialog.dataset.bound = '1';
    $('iconDialogSearch').addEventListener('input', () => picker?.showLibrary());
    $('dashboardSearch').addEventListener('input', () => picker?.searchDashboard());
    for (const button of dialog.querySelectorAll('[data-icon-tab]')) button.addEventListener('click', () => picker?.setTab(button.dataset.iconTab));
    $('iconDialogClose').addEventListener('click', () => dialog.close());
    $('iconDialogUpload').addEventListener('change', async event => {
      const files = [...event.target.files];
      event.target.value = '';
      await picker?.uploadFiles(files);
    });
    dialog.addEventListener('close', () => { picker?.resolve?.(null); if (picker) picker.resolve = null; });
    $('btnGenerate').addEventListener('click', () => picker?.generate());
    $('webSet').addEventListener('change', () => picker?.loadWeb());
    $('webSearch').addEventListener('input', () => picker?.showWeb());
    $('webRefresh').addEventListener('click', () => picker?.loadWeb(true));
    $('genSubject').addEventListener('input', () => picker?.showPrompt());
    for (const radio of document.querySelectorAll('input[name="genTarget"]')) radio.addEventListener('change', () => picker?.showTarget());
    $('genName').addEventListener('input', () => { $('genKey').placeholder = picker?.keyFromLabel($('genName').value) || 'prowlarr01'; });
    $('genStyleTags').addEventListener('change', () => { picker?.rememberStyles(); picker?.showPrompt(); });
  }

  state.loadWeb = loadWeb;
  state.showWeb = showWeb;
  state.generate = generate;
  state.showPrompt = showPrompt;
  state.showTarget = showTarget;
  state.keyFromLabel = keyFromLabel;
  state.rememberStyles = rememberStyles;
  state.showLibrary = showLibrary;
  state.searchDashboard = searchDashboard;
  state.setTab = setTab;
  state.uploadFiles = async files => {
    let last = null;
    for (const file of files) {
      try {
        last = await addIcon({ label: labelFromFile(file.name, images), blob: file, source: `upload:${file.name}`, size });
        state.icons.push(last);
      } catch (error) {
        toast(`${file.name}: ${error.message}`, 'bad');
      }
    }
    showLibrary();
    if (last && files.length === 1 && embedNew()) choose(last);
  };

  $('iconDialogTitle').textContent = mode === 'pick' ? t('lib.pickTitle') : t('lib.addTitle');
  $('iconDialogSearch').value = '';
  $('dashboardGrid').replaceChildren();
  $('iconDialogEmbed').checked = true;
  fillGenerator();
  fillWeb();
  dialog.showModal();
  loadLibrary().then(() => setTab(tab));
  return new Promise(resolve => { state.resolve = resolve; });
}

// ---------- Font Awesome 4 ----------

let faNames = null;

export async function fontAwesomeNames() {
  if (!faNames) {
    const css = await (await fetch('/vendor/font-awesome/css/font-awesome.css')).text();
    faNames = [...new Set([...css.matchAll(/\.fa-([a-z0-9-]+):before/g)].map(match => match[1]))].sort();
  }
  return faNames;
}
