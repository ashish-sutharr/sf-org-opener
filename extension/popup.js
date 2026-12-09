// SF Org Opener - popup.
// Shows the cached org list immediately, then refreshes it in the background
// (stale-while-revalidate). Opening an org is delegated to background.js.

const SETUP_PATH = '/lightning/setup/SetupOneHome/home';
const $ = (id) => document.getElementById(id);

const state = {
  orgs: [],
  skipped: [],
  updatedAt: 0,
  favorites: [], // usernames, synced via chrome.storage.sync
  query: '',
  refreshing: false,
  rows: new Map(), // username -> { loading, error, action }
  menuOrg: null,
};

init();

async function init() {
  const [{ orgCache }, { favorites }] = await Promise.all([
    chrome.storage.local.get('orgCache'),
    chrome.storage.sync.get('favorites'),
  ]);
  state.favorites = Array.isArray(favorites) ? favorites : [];
  if (orgCache) applyCache(orgCache);
  bindEvents();
  render();
  $('search').focus();
  refresh();
}

function applyCache(cache) {
  state.orgs = cache.orgs || [];
  state.skipped = cache.skipped || [];
  state.updatedAt = cache.updatedAt || 0;
}

// ------------------------------------------------------------------ actions

async function refresh() {
  if (state.refreshing) return;
  state.refreshing = true;
  hideBanner();
  render();
  const res = await send({ type: 'refresh' });
  state.refreshing = false;
  if (res.ok) {
    applyCache({ orgs: res.orgs, skipped: res.skipped, updatedAt: Date.now() });
  } else if (res.code === 'HOST_ERROR') {
    showBanner(res.error, 'Copy extension ID', () => copy(chrome.runtime.id));
  } else {
    showBanner(state.orgs.length ? `Could not refresh (showing cached list): ${res.error}` : res.error);
  }
  render();
}

async function openOrg(org, { path, incognito } = {}) {
  const row = rowState(org.username);
  if (row.loading) return;
  setRow(org.username, { loading: true, error: null, action: null });

  const res = await send({ type: 'open', org: org.username, path, incognito: Boolean(incognito) });
  if (res.ok) {
    window.close();
    return;
  }
  setRow(org.username, { loading: false, ...describeError(res, org) });
}

function describeError(res, org) {
  if (res.code === 'SESSION_EXPIRED') {
    const alias = org.alias || org.username;
    const command = `sf org login web -a ${/\s/.test(alias) ? `"${alias}"` : alias} -r ${org.instanceUrl}`;
    return {
      error: `Session expired. Run: ${command}`,
      action: { label: 'Copy command', run: () => copy(command) },
    };
  }
  if (res.code === 'INCOGNITO_NOT_ALLOWED') {
    return {
      error: `${res.error} Go to chrome://extensions → SF Org Opener → Details → "Allow in Incognito".`,
      action: {
        label: 'Open extension settings',
        run: () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }),
      },
    };
  }
  return { error: res.error || 'Something went wrong.', action: null };
}

async function toggleFavorite(org) {
  const set = new Set(state.favorites);
  if (set.has(org.username)) set.delete(org.username);
  else set.add(org.username);
  state.favorites = [...set];
  render();
  await chrome.storage.sync.set({ favorites: state.favorites });
}

async function send(message) {
  try {
    return (await chrome.runtime.sendMessage(message)) || { ok: false, error: 'No response from extension.' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function copy(text) {
  navigator.clipboard.writeText(text).catch(() => {});
}

// ------------------------------------------------------------------ rendering

function rowState(username) {
  return state.rows.get(username) || {};
}

function setRow(username, patch) {
  state.rows.set(username, { ...rowState(username), ...patch });
  render();
}

function orgType(org) {
  if (org.isScratch) return { label: 'Scratch', cls: 'scratch' };
  if (org.isSandbox) return { label: 'Sandbox', cls: 'sandbox' };
  if (/\.develop\.my\.salesforce\.com/i.test(org.instanceUrl)) return { label: 'Dev Ed', cls: 'dev' };
  return { label: 'Production', cls: 'prod' };
}

function visibleOrgs() {
  const q = state.query.trim().toLowerCase();
  const favorites = new Set(state.favorites);
  return state.orgs
    .filter((o) => !q || o.alias.toLowerCase().includes(q) || o.username.toLowerCase().includes(q))
    .sort((a, b) => favorites.has(b.username) - favorites.has(a.username)); // stable: keeps A-Z order
}

function render() {
  const favorites = new Set(state.favorites);
  const orgs = visibleOrgs();
  const list = $('list');
  const template = $('row-template');
  const focusedUser = document.activeElement?.closest?.('.org')?.dataset.username;

  list.replaceChildren(
    ...orgs.map((org) => {
      const li = template.content.firstElementChild.cloneNode(true);
      const row = rowState(org.username);
      const type = orgType(org);
      li.dataset.username = org.username;
      li.classList.toggle('favorite', favorites.has(org.username));
      li.classList.toggle('loading', Boolean(row.loading));
      li.querySelector('.label').textContent = org.alias || org.username;
      li.querySelector('.user').textContent = org.alias ? org.username : org.instanceUrl.replace(/^https:\/\//, '');
      li.querySelector('.default-star').hidden = !org.isDefault;
      li.querySelector('.main').title = `${org.instanceUrl}\nClick to open, right-click for more`;
      const pinLabel = favorites.has(org.username) ? 'Unpin' : 'Pin to top';
      li.querySelector('.pin').title = pinLabel;
      li.querySelector('.pin').setAttribute('aria-label', pinLabel);
      const badge = li.querySelector('.badge');
      badge.textContent = type.label;
      badge.classList.add(type.cls);
      badge.hidden = Boolean(row.loading);
      li.querySelector('.spinner').hidden = !row.loading;
      if (row.error) {
        li.querySelector('.error').hidden = false;
        li.querySelector('.error-text').textContent = row.error;
        if (row.action) {
          const btn = li.querySelector('.error-action');
          btn.hidden = false;
          btn.textContent = row.action.label;
        }
      }
      return li;
    })
  );
  if (focusedUser) list.querySelector(`.org[data-username="${CSS.escape(focusedUser)}"] .main`)?.focus();

  // Empty state
  const empty = $('empty');
  empty.hidden = orgs.length > 0;
  if (!orgs.length) {
    if (state.query) empty.textContent = `No orgs match "${state.query}".`;
    else if (state.refreshing) empty.textContent = 'Loading orgs from sf CLI…';
    else if (!$('banner').hidden) empty.textContent = '';
    else empty.textContent = 'No connected orgs. Authorize one with: sf org login web -a myorg';
  }

  // Header status + refresh button
  const status = state.refreshing
    ? 'Refreshing…'
    : state.updatedAt
      ? `${state.orgs.length} org${state.orgs.length === 1 ? '' : 's'} · updated ${timeAgo(state.updatedAt)}`
      : '';
  $('status').textContent = status;
  $('refresh').classList.toggle('spinning', state.refreshing);

  // Orgs hidden because they are not connected
  const skipped = $('skipped');
  skipped.hidden = state.skipped.length === 0;
  $('skipped-summary').textContent = `${state.skipped.length} org${state.skipped.length === 1 ? '' : 's'} hidden (not connected)`;
  $('skipped-list').replaceChildren(
    ...state.skipped.map((s) => {
      const li = document.createElement('li');
      li.textContent = `${s.alias || s.username}: ${s.status}`;
      li.title = s.username;
      return li;
    })
  );
}

function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function showBanner(text, actionLabel, action) {
  $('banner').hidden = false;
  $('banner-text').textContent = text;
  const btn = $('banner-action');
  btn.hidden = !actionLabel;
  btn.textContent = actionLabel || '';
  btn.onclick = action || null;
}

function hideBanner() {
  $('banner').hidden = true;
}

// ------------------------------------------------------------------ menu

function showMenu(org, x, y) {
  state.menuOrg = org;
  const menu = $('menu');
  menu.querySelector('[data-cmd="pin"]').textContent = state.favorites.includes(org.username) ? 'Unpin' : 'Pin to top';
  menu.hidden = false;
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(4, y + height > window.innerHeight - 4 ? y - height : y)}px`;
  menu.querySelector('button').focus();
}

function hideMenu() {
  $('menu').hidden = true;
  state.menuOrg = null;
}

function runMenuCommand(cmd) {
  const org = state.menuOrg;
  hideMenu();
  if (!org) return;
  if (cmd === 'open') openOrg(org);
  else if (cmd === 'setup') openOrg(org, { path: SETUP_PATH });
  else if (cmd === 'incognito') openOrg(org, { incognito: true });
  else if (cmd === 'pin') toggleFavorite(org);
  else if (cmd === 'copy') copy(org.username);
}

// ------------------------------------------------------------------ events

function orgFromElement(el) {
  const username = el.closest('.org')?.dataset.username;
  return state.orgs.find((o) => o.username === username);
}

function bindEvents() {
  $('search').addEventListener('input', (e) => {
    state.query = e.target.value;
    render();
  });

  $('search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = visibleOrgs()[0];
      if (first) openOrg(first);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      $('list').querySelector('.main')?.focus();
    }
  });

  $('refresh').addEventListener('click', refresh);

  $('list').addEventListener('click', (e) => {
    const org = orgFromElement(e.target);
    if (!org) return;
    if (e.target.closest('.pin')) toggleFavorite(org);
    else if (e.target.closest('.more')) {
      const r = e.target.closest('.more').getBoundingClientRect();
      showMenu(org, r.right - 170, r.bottom + 2);
    } else if (e.target.closest('.error-action')) rowState(org.username).action?.run();
    else if (e.target.closest('.main')) openOrg(org);
  });

  $('list').addEventListener('contextmenu', (e) => {
    const org = orgFromElement(e.target);
    if (!org) return;
    e.preventDefault();
    showMenu(org, e.clientX, e.clientY);
  });

  // Arrow keys move between rows.
  $('list').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const mains = [...$('list').querySelectorAll('.main')];
    const i = mains.indexOf(document.activeElement.closest('.org')?.querySelector('.main'));
    const next = e.key === 'ArrowDown' ? mains[i + 1] : mains[i - 1];
    if (next) next.focus();
    else if (e.key === 'ArrowUp') $('search').focus();
  });

  $('menu').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cmd]');
    if (btn) runMenuCommand(btn.dataset.cmd);
  });

  document.addEventListener('mousedown', (e) => {
    if (!$('menu').hidden && !e.target.closest('#menu')) hideMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('menu').hidden) {
      e.preventDefault();
      hideMenu();
    }
  });

  // Another popup / the background refreshed the cache, or favorites synced.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.orgCache?.newValue) {
      applyCache(changes.orgCache.newValue);
      render();
    }
    if (area === 'sync' && changes.favorites) {
      state.favorites = changes.favorites.newValue || [];
      render();
    }
  });
}
