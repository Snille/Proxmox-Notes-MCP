// Lucide icons from Snille's WebUI Kit (kit/icons.js puts the sprite into the page).
// Font Awesome stays only for what goes into a Note: heading and section icons.

const SVG = 'http://www.w3.org/2000/svg';

// lucideIcon('save') or lucideIcon('link', { class: 'image-mark linked', title: '…' })
export function lucideIcon(name, { class: extra = '', title } = {}) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', `lucide inline ${extra}`.trim());
  if (title) {
    const label = document.createElementNS(SVG, 'title');
    label.textContent = title;
    svg.append(label);
  } else {
    svg.setAttribute('aria-hidden', 'true');
  }
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#lucide-${name}`);
  svg.append(use);
  return svg;
}
