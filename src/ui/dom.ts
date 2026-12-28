/** Small DOM helpers. No framework. */

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | null | undefined | ((ev: never) => void)>;

/** Create an element. `on*` attributes are listeners; `false`, null and undefined attributes are skipped. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (typeof value === 'function') el.addEventListener(key.replace(/^on/, '').toLowerCase(), value as EventListener);
    else if (key === 'class') el.className = String(value);
    else if (key === 'text') el.textContent = String(value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, ...children);
  return el;
}

export function append(el: Element, ...children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c);
  }
}

export function clear(el: Element): void {
  el.replaceChildren();
}

const nf = new Intl.NumberFormat('en-US');
/** 882000 -> "882,000". */
export function count(n: number): string {
  return nf.format(n);
}

export function bytes(n: number): string {
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${(n / 1e3).toFixed(1)} kB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
  return `${(n / 1e9).toFixed(2)} GB`;
}

export function channelsLabel(n: number): string {
  return n === 1 ? 'mono' : n === 2 ? 'stereo' : `${n} channels`;
}

/** Hand bytes to the browser as a download with this file name. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Loudness targets offered as suggestions under a loudness field; the field takes any value in range. */
export const loudnessPresets = (): HTMLElement => h('datalist', { id: 'loudness-presets' }, h('option', { value: '-14' }), h('option', { value: '-16' }), h('option', { value: '-23' }));

/** The loudness typed in a field: a number in range, null when empty, undefined (and the field marked) when it is neither. */
export function loudnessOf(input: HTMLInputElement, min = -40, max = -5): number | null | undefined {
  input.removeAttribute('aria-invalid');
  if (input.value.trim() === '' && input.validity.valid) return null;
  const v = input.value.trim() === '' ? NaN : Number(input.value);
  if (v >= min && v <= max) return v;
  input.setAttribute('aria-invalid', 'true');
  return undefined;
}
