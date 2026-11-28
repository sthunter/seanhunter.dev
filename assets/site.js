/* ==========================================================================
   seanhunter.dev — progressive enhancement
   ========================================================================== */

const root = document.documentElement;
root.classList.remove('no-js');

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const announcer = document.getElementById('announcer');
const announce = (msg) => { if (announcer) announcer.textContent = msg; };

/* ---------- Normalize shell URLs so relative paths work at any mount ---------- */
for (const a of document.querySelectorAll('.site-header a[href], #palette a[href]')) {
  if (a.origin === location.origin) a.setAttribute('href', a.pathname + a.search + a.hash);
}

/* ---------- Gliding highlight pill on primary nav ---------- */
function initNavPill() {
  const nav = document.querySelector('.nav');
  if (!nav) return;

  let pill = nav.querySelector('.nav-pill');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'nav-pill';
    pill.setAttribute('aria-hidden', 'true');
    nav.prepend(pill);
  }

  const move = (el) => {
    if (!el) return;
    nav.style.setProperty('--pill-x', `${el.offsetLeft}px`);
    nav.style.setProperty('--pill-w', `${el.offsetWidth}px`);
    nav.style.setProperty('--pill-o', '1');
  };

  const hide = () => nav.style.setProperty('--pill-o', '0');

  for (const a of nav.querySelectorAll('a')) {
    a.addEventListener('pointerenter', () => move(a));
    a.addEventListener('focus', () => move(a));
  }
  nav.addEventListener('pointerleave', hide);
  nav.addEventListener('focusout', (e) => {
    if (!nav.contains(e.relatedTarget)) hide();
  });
}

/* ---------- Gliding highlight rail on project & link lists ---------- */
function bindGlideLists() {
  for (const list of document.querySelectorAll('.glide-list')) {
    let hl = list.querySelector('.glide-highlight');
    if (!hl) {
      hl = document.createElement('span');
      hl.className = 'glide-highlight';
      hl.setAttribute('aria-hidden', 'true');
      list.prepend(hl);
    }

    let activeItem = null;

    const place = (item) => {
      if (!item || item.offsetParent === null) {
        list.style.setProperty('--hl-o', '0');
        return;
      }
      activeItem = item;
      list.style.setProperty('--hl-y', `${item.offsetTop}px`);
      list.style.setProperty('--hl-h', `${item.offsetHeight}px`);
      list.style.setProperty('--hl-o', '1');
    };

    const clear = () => {
      activeItem = null;
      list.style.setProperty('--hl-o', '0');
    };

    const ro = new ResizeObserver(() => {
      if (activeItem) place(activeItem);
    });

    for (const item of list.querySelectorAll(':scope > .glide-item')) {
      item.addEventListener('pointerenter', () => place(item));
      item.addEventListener('focusin', () => place(item));
      ro.observe(item);
    }

    list.addEventListener('pointerleave', clear);
    list.addEventListener('focusout', (e) => {
      if (!list.contains(e.relatedTarget)) clear();
    });

    // Clear highlight cleanly if a CSS filter hides the hovered item
    list.closest('.filter-scope')?.addEventListener('change', clear);
  }
}

/* ---------- In-pane View Transition router ---------- */
let currentPath = location.pathname;
let navToken = 0;

const normPath = (href) => new URL(href, location.href).pathname;
const sameRoute = (a, b) => normPath(a) === normPath(b);

function syncNav(url) {
  const here = normPath(url);
  for (const a of document.querySelectorAll('.nav a')) {
    if (normPath(a.href) === here) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

async function navigate(url, push = true) {
  const token = ++navToken;
  let doc;
  try {
    const res = await fetch(url);
    if (!res.ok || !res.headers.get('content-type')?.includes('text/html')) throw new Error(res.status);
    doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    if (!doc.querySelector('main')) throw new Error('missing <main>');
  } catch {
    location.href = url;
    return;
  }
  if (token !== navToken) return;

  const target = new URL(url, location.href);
  const nextMain = doc.querySelector('main');

  for (const a of nextMain.querySelectorAll('a[href]')) {
    const raw = a.getAttribute('href');
    if (raw && !raw.startsWith('#') && !/^[a-z]+:/i.test(raw)) {
      const resolved = new URL(raw, target);
      if (resolved.origin === location.origin) {
        a.setAttribute('href', resolved.pathname + resolved.search + resolved.hash);
      }
    }
  }

  const commit = () => {
    document.querySelector('main').replaceWith(nextMain);
    document.title = doc.title;
    syncNav(target);
    if (push) history.pushState(null, '', target);
    currentPath = target.pathname;
    scrollTo(0, 0);
    document.querySelector('main')?.focus({ preventScroll: true });
    if (target.hash) {
      document.getElementById(decodeURIComponent(target.hash.slice(1)))?.scrollIntoView();
    }
    announce(doc.title);
    bindGlideLists();
  };

  if (document.startViewTransition && !reducedMotion.matches) {
    document.startViewTransition(commit);
  } else {
    commit();
  }
}

document.addEventListener('click', (e) => {
  if (e.defaultPrevented) return;
  const a = e.target.closest('a[href]');
  if (!a || a.origin !== location.origin || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  if (a.hash && sameRoute(a.href, location.href)) return;
  const ext = a.pathname.match(/\.([a-z0-9]+)$/i)?.[1];
  if (ext && ext.toLowerCase() !== 'html') return;

  e.preventDefault();
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  if (sameRoute(a.href, location.href)) {
    document.querySelector('main')?.focus({ preventScroll: true });
    return;
  }
  navigate(a.href);
});

addEventListener('popstate', () => {
  if (location.pathname === currentPath) return;
  navigate(location.href, false);
});

/* ---------- Theme switcher with circular View Transition reveal ---------- */
const SCHEMES = ['auto', 'light', 'dark'];
const LABELS = { auto: 'System', light: 'Light', dark: 'Dark' };
const themeBtn = document.querySelector('[data-action="scheme"]');

function currentScheme() {
  return root.dataset.scheme || 'auto';
}

function syncSchemeUI() {
  const s = currentScheme();
  if (themeBtn) themeBtn.setAttribute('aria-label', `Appearance: ${LABELS[s]}`);
  if (themeBtn) themeBtn.title = `Appearance: ${LABELS[s]}`;
  const hint = document.querySelector('[data-palette-scheme]');
  if (hint) hint.textContent = LABELS[s];
}

function cycleScheme(originEvent) {
  const cur = currentScheme();
  // If currently auto, flip directly to the opposite of the OS preference for immediate feedback
  let next;
  if (cur === 'auto') {
    next = matchMedia('(prefers-color-scheme: dark)').matches ? 'light' : 'dark';
  } else {
    next = SCHEMES[(SCHEMES.indexOf(cur) + 1) % SCHEMES.length];
  }

  const apply = () => {
    if (next === 'auto') delete root.dataset.scheme;
    else root.dataset.scheme = next;
    try { localStorage.setItem('scheme', next); } catch {}
    syncSchemeUI();
    announce(`Appearance set to ${LABELS[next]}`);
  };

  if (!document.startViewTransition || reducedMotion.matches) {
    apply();
    return;
  }

  let x = innerWidth - 40;
  let y = 36;
  if (originEvent && typeof originEvent.clientX === 'number' && originEvent.clientX > 0) {
    x = originEvent.clientX;
    y = originEvent.clientY;
  } else if (themeBtn) {
    const r = themeBtn.getBoundingClientRect();
    x = r.left + r.width / 2;
    y = r.top + r.height / 2;
  }
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));

  root.style.setProperty('--tx', `${x}px`);
  root.style.setProperty('--ty', `${y}px`);
  root.style.setProperty('--tr', `${radius}px`);
  root.dataset.transition = 'theme';

  const vt = document.startViewTransition(apply);
  vt.finished.finally(() => { delete root.dataset.transition; });
}

/* ---------- Native <dialog> Command Palette (⌘K) ---------- */
const palette = document.getElementById('palette');
const paletteInput = palette?.querySelector('.palette-input');
const paletteItems = () => [...(palette?.querySelectorAll('.palette-item:not([hidden])') ?? [])];
let selectedIndex = 0;

function updateSelection(idx) {
  const items = paletteItems();
  if (!items.length) return;
  selectedIndex = (idx + items.length) % items.length;
  items.forEach((el, i) => el.setAttribute('aria-selected', String(i === selectedIndex)));
  items[selectedIndex].scrollIntoView({ block: 'nearest' });
}

function openPalette() {
  if (!palette || palette.open) return;
  if (paletteInput) paletteInput.value = '';
  for (const item of palette.querySelectorAll('.palette-item')) item.hidden = false;
  palette.showModal();
  paletteInput?.focus();
  updateSelection(0);
}

if (palette) {
  palette.addEventListener('click', (e) => {
    if (e.target === palette) palette.close();
  });

  paletteInput?.addEventListener('input', () => {
    const q = paletteInput.value.trim().toLowerCase();
    for (const item of palette.querySelectorAll('.palette-item')) {
      item.hidden = q.length > 0 && !item.textContent.toLowerCase().includes(q);
    }
    updateSelection(0);
  });

  palette.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      updateSelection(selectedIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      updateSelection(selectedIndex - 1);
    } else if (e.key === 'Enter') {
      const items = paletteItems();
      const target = items[selectedIndex];
      if (target) {
        e.preventDefault();
        target.click();
      }
    }
  });
}

/* ---------- Action & Shortcut Delegation ---------- */
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  if (action === 'scheme') {
    if (palette?.open) palette.close();
    cycleScheme(e);
  } else if (action === 'palette') {
    openPalette();
  }
});

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (palette?.open) palette.close();
    else openPalette();
  }
});

/* ---------- Boot ---------- */
initNavPill();
bindGlideLists();
syncSchemeUI();

/* ---------- DevTools Easter Egg ("The back of the fence") ---------- */
function measuredAssets() {
  const nav = performance.getEntriesByType('navigation')[0];
  const res = performance.getEntriesByType('resource').filter((e) => e.initiatorType !== 'fetch');
  const rows = [];
  if (nav) {
    rows.push({
      file: location.pathname,
      type: 'document',
      kb: Number(((nav.encodedBodySize || nav.decodedBodySize || 0) / 1024).toFixed(2)),
    });
  }
  for (const r of res) {
    const path = new URL(r.name, location.href).pathname;
    rows.push({
      file: path,
      type: r.initiatorType,
      kb: Number(((r.encodedBodySize || r.decodedBodySize || 0) / 1024).toFixed(2)),
    });
  }
  return rows;
}

window.xray = () => {
  const on = root.dataset.xray !== 'on';
  if (on) root.dataset.xray = 'on';
  else delete root.dataset.xray;
  console.log(
    `%c xray %c ${on ? 'on — showing 43.5rem measure, 1.65rem baseline & semantic seams. Run xray() again to close.' : 'off'}`,
    'background:linear-gradient(135deg,#3b5bff,#734dff);color:#fff;padding:2px 6px;border-radius:3px;font-weight:600;',
    'color:#8e98ad;font-family:ui-monospace,monospace;font-size:11px;'
  );
  return on ? 'xray:on' : 'xray:off';
};

window.vanilla = () => {
  const assets = measuredAssets();
  const totalKB = assets.reduce((s, a) => s + a.kb, 0).toFixed(1);
  console.log(
    '%c vanilla %c Good ingredients, nothing extraneous.\n%c 0 frameworks · 0 bundlers · 0 dependencies · %s KB · %d DOM nodes',
    'background:#0e1116;color:#f2f4f8;border:1px solid #2b3245;padding:2px 7px;border-radius:3px;font-weight:600;',
    'color:#6c82ff;font-family:ui-monospace,monospace;font-size:11px;',
    'color:#8e98ad;font-family:ui-monospace,monospace;font-size:11px;line-height:1.8;',
    totalKB,
    document.querySelectorAll('*').length
  );
  if (assets.length) console.table(assets);
  return 'simple ≠ easy';
};

function printConsoleColophon() {
  const badge =
    'background:linear-gradient(135deg,#2f4fff,#6c42ff);color:#ffffff;' +
    'padding:4px 9px;border-radius:4px;font-family:-apple-system,system-ui,sans-serif;' +
    'font-size:12px;font-weight:600;letter-spacing:-0.01em;';
  const title =
    'color:#9aa6be;font-family:-apple-system,system-ui,sans-serif;' +
    'font-size:12px;font-weight:500;padding-left:6px;';
  const quote =
    'color:#7e879c;font-family:Georgia,serif;font-style:italic;' +
    'font-size:12px;line-height:1.7;';
  const hint =
    'color:#6e84ff;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'font-size:11px;line-height:1.7;';
  const dim =
    'color:#6e7689;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'font-size:11px;line-height:1.7;';

  console.log(
    '\n%c● seanhunter.dev%cGood eye — you checked the back of the fence.\n\n' +
    '%c“For you to sleep at night, the aesthetic, the quality, has to be carried all the way through.”\n' +
    '%c— Steve Jobs, Playboy (February 1985)\n\n' +
    '%cTry %cxray()%c to inspect the layout seams, or %cvanilla()%c for the ingredients.\n',
    badge,
    title,
    quote,
    dim,
    dim,
    hint,
    dim,
    hint,
    dim
  );

  const features = {
    '@layer': CSS.supports('selector(:is(a))'),
    'oklch()': CSS.supports('color', 'oklch(60% 0.12 266)'),
    'light-dark()': CSS.supports('color', 'light-dark(black, white)'),
    ':has()': CSS.supports('selector(:has(*))'),
    'scroll()': CSS.supports('animation-timeline', 'scroll()'),
    '@starting-style': CSS.supports('transition-behavior', 'allow-discrete'),
    'interpolate-size': CSS.supports('interpolate-size', 'allow-keywords'),
    'View Transitions': typeof document.startViewTransition === 'function',
  };

  console.groupCollapsed('%c↳ Under the hood', dim);
  console.table(
    Object.entries(features).map(([primitive, active]) => ({
      primitive,
      status: active ? 'active' : 'fallback',
    }))
  );
  console.groupEnd();
}

// Print after load so performance entries are ready if vanilla() is called immediately
if (document.readyState === 'complete') printConsoleColophon();
else addEventListener('load', printConsoleColophon, { once: true });
