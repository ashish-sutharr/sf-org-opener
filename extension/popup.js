// SF Org Opener - popup.
// Shows the cached org list immediately, then refreshes it in the background
// (stale-while-revalidate). Opening an org is delegated to background.js.

const SETUP_PATH = '/lightning/setup/SetupOneHome/home';
const INSTANCE_URL_RE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(salesforce\.com|force\.com|cloudforce\.com|salesforce\.mil)$/i;
const ALIAS_RE = /^[\w.@+]([\w.@+ -]{0,78}[\w.@+-])?$/;
const LOGIN_POLL_MS = 2000;
const $ = (id) => document.getElementById(id);

const state = {
  orgs: [],
  updatedAt: 0,
  favorites: [], // usernames, synced via chrome.storage.sync
  query: '',
  refreshing: false,
  rows: new Map(), // username -> { loading, error, action }
  menuOrg: null,
  loginPoll: null,
  aliasWarnedFor: '', // alias the user was already warned is in use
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
  checkLogin();
}

function applyCache(cache) {
  state.orgs = cache.orgs || [];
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
    applyCache({ orgs: res.orgs, updatedAt: Date.now() });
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
    return {
      error: 'Session expired.',
      action: {
        label: 'Log in again',
        run: async () => {
          setRow(org.username, { error: null, action: null });
          const r = await startLogin(org.alias, org.instanceUrl);
          if (!r.ok) setRow(org.username, { error: r.error, action: null });
        },
      },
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

// ------------------------------------------------------------------ adding an org

function normalizeInstanceUrl(raw) {
  let text = raw.trim();
  if (!text) return '';
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch (_) {
    return '';
  }
  // A Lightning address (x.lightning.force.com) logs in through its My Domain.
  const host = url.hostname.toLowerCase().replace(/\.lightning\.force\.com$/, '.my.salesforce.com');
  return `https://${host}`;
}

function toggleAddForm(open = $('add-form').hidden) {
  const form = $('add-form');
  form.hidden = !open;
  $('add').setAttribute('aria-expanded', String(open));
  $('add').classList.toggle('active', open);
  if (open) {
    $('add-error').hidden = true;
    state.aliasWarnedFor = '';
    $('add-alias').focus();
  } else {
    form.reset();
    $('add-url-row').hidden = true;
    $('search').focus();
  }
}

function showFormError(text) {
  $('add-error').textContent = text;
  $('add-error').hidden = false;
}

async function submitAddForm(e) {
  e.preventDefault();
  const type = $('add-type').value;
  const alias = $('add-alias').value.trim();
  let instanceUrl = type;
  if (type === 'custom') {
    instanceUrl = normalizeInstanceUrl($('add-url').value);
    if (!INSTANCE_URL_RE.test(instanceUrl)) {
      showFormError('Enter your My Domain URL, for example https://mycompany.my.salesforce.com');
      $('add-url').focus();
      return;
    }
  }
  if (alias && !ALIAS_RE.test(alias)) {
    showFormError('Alias may use letters, numbers, spaces and . _ - @ + (up to 80 characters, not starting with -).');
    $('add-alias').focus();
    return;
  }
  const taken = alias && state.orgs.find((o) => o.alias.toLowerCase() === alias.toLowerCase());
  if (taken && state.aliasWarnedFor !== alias) {
    state.aliasWarnedFor = alias;
    showFormError(`"${alias}" is already the alias of ${taken.username}. Click Log in again to move it to the new login, or pick another alias.`);
    return;
  }

  $('add-submit').disabled = true;
  const res = await startLogin(alias, instanceUrl);
  $('add-submit').disabled = false;
  if (!res.ok) {
    showFormError(res.error || 'Could not start the login.');
    return;
  }
  toggleAddForm(false);
}

/** Starts sf org login web through the host; it opens a Chrome tab with the login page. */
async function startLogin(alias, instanceUrl) {
  const res = await send({ type: 'login', alias: alias || '', instanceUrl });
  if (res.ok) {
    showNotice('info', `Opening the Salesforce login page${alias ? ` for ${alias}` : ''}…`);
    clearTimeout(state.loginPoll);
    state.loginPoll = setTimeout(checkLogin, LOGIN_POLL_MS);
  }
  return res;
}

async function checkLogin() {
  clearTimeout(state.loginPoll);
  const res = await send({ type: 'loginStatus' });
  const login = res.ok && res.login;
  if (!login) {
    if ($('notice').dataset.kind === 'info') hideNotice();
    return;
  }
  const name = login.alias || login.username || 'the org';
  if (login.state === 'pending') {
    showNotice('info', `Waiting for you to log in${login.alias ? ` to ${login.alias}` : ''} in the Chrome tab…`, 'Cancel', cancelLogin);
    state.loginPoll = setTimeout(checkLogin, LOGIN_POLL_MS);
  } else if (login.state === 'ok') {
    showNotice('success', `Connected ${name}.`);
    state.rows.clear(); // drop "session expired" errors from before the login
    refresh();
  } else {
    showNotice('error', `Login${login.alias ? ` for ${login.alias}` : ''} failed: ${login.error}`);
  }
}

async function cancelLogin() {
  clearTimeout(state.loginPoll);
  await send({ type: 'cancelLogin' });
  hideNotice();
}

function showNotice(kind, text, actionLabel, action) {
  const notice = $('notice');
  notice.hidden = false;
  notice.dataset.kind = kind;
  $('notice-text').textContent = text;
  const btn = $('notice-action');
  btn.hidden = !actionLabel;
  btn.textContent = actionLabel || '';
  btn.onclick = action || null;
}

function hideNotice() {
  $('notice').hidden = true;
  delete $('notice').dataset.kind;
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
    // No answer usually means the background script is older than this popup
    // (files changed on disk, extension not reloaded yet).
    return (
      (await chrome.runtime.sendMessage(message)) || {
        ok: false,
        error: 'The extension background is out of date. Reload SF Org Opener in chrome://extensions and try again.',
      }
    );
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
      li.querySelector('.logo').classList.add(type.cls);
      li.querySelector('.logo').title = type.label;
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
    else empty.textContent = 'No orgs yet. Click + to add one.';
  }

  // Header status + refresh button
  const status = state.refreshing
    ? 'Refreshing…'
    : state.updatedAt
      ? `${state.orgs.length} org${state.orgs.length === 1 ? '' : 's'} · updated ${timeAgo(state.updatedAt)}`
      : '';
  $('status').textContent = status;
  $('refresh').classList.toggle('spinning', state.refreshing);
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
  $('add').addEventListener('click', () => toggleAddForm());
  $('add-cancel').addEventListener('click', () => toggleAddForm(false));
  $('add-form').addEventListener('submit', submitAddForm);
  $('add-type').addEventListener('change', (e) => {
    $('add-url-row').hidden = e.target.value !== 'custom';
    if (e.target.value === 'custom') $('add-url').focus();
  });
  $('add-form').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      toggleAddForm(false);
    }
  });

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
