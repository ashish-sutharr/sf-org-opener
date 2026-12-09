// SF Org Opener - service worker.
// Talks to the native host so work finishes even if the popup closes early.
// The login URL returned by the host is opened and then dropped: never stored or logged.

const HOST = 'com.sf.orgopener';
const CACHE_KEY = 'orgCache';

function callHost(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(HOST, message, (response) => {
      const err = chrome.runtime.lastError;
      if (err) return resolve({ ok: false, code: 'HOST_ERROR', error: explainHostError(err.message) });
      resolve(response || { ok: false, error: 'Empty response from the native host.' });
    });
  });
}

function explainHostError(message) {
  const id = chrome.runtime.id;
  if (/not found/i.test(message)) {
    return `Native host not installed. Run the installer in the "install" folder with extension ID ${id}.`;
  }
  if (/forbidden/i.test(message)) {
    return `The native host does not allow this extension. Re-run the installer with extension ID ${id}.`;
  }
  if (/exited|communicating|failed to start/i.test(message)) {
    return `The native host could not start (is Node.js installed?). Check host/host.log. (${message})`;
  }
  return message;
}

let refreshInFlight = null;

function refreshOrgs() {
  // Popup opened twice quickly? Share one sf call.
  if (!refreshInFlight) {
    refreshInFlight = callHost({ action: 'list' })
      .then(async (res) => {
        if (res.ok) {
          await chrome.storage.local.set({
            [CACHE_KEY]: { orgs: res.orgs, updatedAt: Date.now() },
          });
        }
        return res;
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

async function openOrg({ org, path, incognito }) {
  if (incognito && !(await chrome.extension.isAllowedIncognitoAccess())) {
    return {
      ok: false,
      code: 'INCOGNITO_NOT_ALLOWED',
      error: 'Incognito is off for this extension. Turn on "Allow in Incognito" in the extension details.',
    };
  }

  const res = await callHost({ action: 'open', org, path });
  if (!res.ok) return res;

  const url = res.url;
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    return { ok: false, error: 'The native host returned an invalid URL.' };
  }
  try {
    if (incognito) {
      await chrome.windows.create({ url, incognito: true, focused: true });
    } else {
      await chrome.tabs.create({ url, active: true });
    }
  } catch (e) {
    const incognitoProblem = incognito && /incognito/i.test(e.message);
    return {
      ok: false,
      code: incognitoProblem ? 'INCOGNITO_NOT_ALLOWED' : 'OPEN_FAILED',
      error: incognitoProblem
        ? 'Chrome refused to open an Incognito window (it may be disabled by policy, or "Allow in Incognito" is off).'
        : `Could not open the tab: ${e.message}`,
    };
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg) return false;

  let work;
  if (msg.type === 'refresh') work = refreshOrgs();
  else if (msg.type === 'open') work = openOrg(msg);
  else if (msg.type === 'login') work = callHost({ action: 'login', alias: msg.alias, instanceUrl: msg.instanceUrl });
  else if (msg.type === 'loginStatus') work = callHost({ action: 'loginStatus' });
  else if (msg.type === 'cancelLogin') work = callHost({ action: 'cancelLogin' });
  else return false;

  work.then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true; // keep the channel open for the async response
});
