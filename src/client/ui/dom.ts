type Child = Node | string | number | null | undefined | false;
type AttrValue = string | number | boolean | null | undefined | ((event: Event) => void);

/**
 * Minimal element builder. Text always goes through text nodes, never
 * innerHTML, because notes and addresses are user input.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, AttrValue> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === 'function') {
      el.addEventListener(key.replace(/^on/, ''), value);
    } else if (value === true) {
      el.setAttribute(key, '');
    } else if (value !== false && value !== null && value !== undefined) {
      el.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing from the page`);
  return el as T;
}

const rendered = new WeakMap<Element, string>();

/**
 * Replaces a region's children only when its data changed, so periodic
 * refreshes do not steal focus from a button someone is about to press.
 */
export function renderIfChanged(container: Element, data: unknown, build: () => Child[]): void {
  const key = JSON.stringify(data);
  if (rendered.get(container) === key) return;
  rendered.set(container, key);
  container.replaceChildren(
    ...build()
      .filter((c): c is Node | string => c !== null && c !== undefined && c !== false)
      .map((c) => (typeof c === 'number' ? String(c) : c)),
  );
}

const clockFormat = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** 24-hour clock time, the way dispatch logs read. */
export const clock = (iso: string): string => clockFormat.format(new Date(iso));

/** Applies the saved theme, or the OS preference on first run. */
export function initTheme(toggle: HTMLButtonElement | null): void {
  const saved = localStorage.getItem('field-mdt-theme');
  const initial =
    saved === 'night' || saved === 'day'
      ? saved
      : window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'night'
        : 'day';
  const apply = (theme: string): void => {
    document.documentElement.dataset.theme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'night' ? '#000000' : '#ffffff');
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(theme === 'night'));
    }
  };
  apply(initial);
  toggle?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'night' ? 'day' : 'night';
    localStorage.setItem('field-mdt-theme', next);
    apply(next);
  });
}

/** Marks a page shown inside the side-by-side demo, which hides its own credit footer. */
export function markFramed(): void {
  if (window.self !== window.top) document.body.classList.add('framed');
}
