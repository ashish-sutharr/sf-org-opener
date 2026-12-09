# OrgLaunch

A Chrome / Edge extension that lists your Salesforce CLI-authorized orgs and opens any of them in a new
tab, already logged in. It does not ask for a username or password.

Browser extensions can't run CLI commands, so the extension talks to a small local Node.js program (a
[Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) host).
That program runs `sf org list` and `sf org open --url-only` for it.

```
popup ──> background.js ──sendNativeMessage──> host.js ──execFile──> sf org list / sf org open --url-only
                                   <── { url } ──┘
           chrome.tabs.create(url)  (URL is opened and discarded)
```

```
extension/   manifest.json, background.js, popup.html/js/css, icons/
host/        host.js (the native host), test-host.js (simulates the browser)
install/     install.ps1 / uninstall.ps1 (Windows), install.sh / uninstall.sh (macOS, Linux)
```

No frameworks, no build step, no npm dependencies.

## Features

- Search by alias or username (focused when the popup opens; **Enter** opens the first match, **↑/↓** move between rows)
- A cloud logo and badge colored by org type: **Production** (red), **Sandbox** (orange), **Scratch** (green),
  **Dev Ed** (purple, for `*.develop.my.salesforce.com` Developer Edition / Trailhead orgs); ★ marks your default org
- **Colored tab icons**: Salesforce tabs (`*.my.salesforce.com`, `*.lightning.force.com`, Setup and Visualforce
  domains) get the same colored cloud as their favicon, so a Production tab is easy to tell apart from a Sandbox
  one. The type is read from the domain name (`.sandbox.`, `.develop.`, `.scratch.`, otherwise Production); the
  content script (`extension/favicon.js`) only swaps the `<link rel="icon">` and reads nothing else on the page.
- **+ Add org**: pick Production / Developer, Sandbox or a custom My Domain URL, give an alias, and click **Log in**.
  The host runs `sf org login web` in the background, which opens the Salesforce login page in Chrome; once you
  log in and click Allow, the popup shows "Connected" and the org appears in the list. Only one login can wait at
  a time (sf listens on a fixed local port), it gives up after 10 minutes, and **Cancel** stops it.
- Pin orgs to the top (synced through `chrome.storage.sync`)
- **⋮** button or right-click on a row gives: Open, Open Setup, Open in Incognito, Pin, Copy username
- The cached list shows instantly and refreshes in the background. The ⟳ button forces a refresh.
- Every org authorized in sf CLI is listed. An org whose session expired shows **Log in again** when you open it.

## Prerequisites

- **Node.js** 18 or newer (`node --version`)
- **Salesforce CLI** (`sf --version`)
- Orgs authorized with the CLI, e.g. `sf org login web -a myorg` (sandboxes: add `-r https://test.salesforce.com`)
- Chrome 111+ or Edge 111+

## Install (Windows)

1. **Load the extension.** Open `chrome://extensions`, turn on **Developer mode** (top right), click
   **Load unpacked**, and choose the `extension` folder.
2. **Copy the extension ID.** It's the 32-letter ID (letters a–p) on the extension's card, e.g.
   `abcdefghijklmnopabcdefghijklmnop`. It depends on the folder path, so if you move the folder, the ID changes
   and you need to re-run the installer.
3. **Run the installer** from the project folder in PowerShell:
   ```powershell
   powershell -ExecutionPolicy Bypass -File install\install.ps1 -ExtensionId <YOUR_EXTENSION_ID>
   ```
   Using Edge as well? Edge gives the same folder a different ID. Pass both:
   `-ExtensionId <chromeId>,<edgeId>`.

   The installer:
   - writes `host\host.bat`, a wrapper with the absolute paths of `node.exe` and `sf.cmd`
   - writes `host\com.sf.orgopener.json`, the host manifest with `allowed_origins` = your extension ID only
   - adds `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.sf.orgopener` and the Edge equivalent
   - pings the host through `host.bat` as a self-check
4. Go back to `chrome://extensions`, click the extension's reload icon, then click the toolbar icon.

Uninstall: `powershell -ExecutionPolicy Bypass -File install\uninstall.ps1`

## Install (macOS / Linux)

Steps 1–2 as above, then:

```bash
chmod +x install/*.sh
./install/install.sh <YOUR_EXTENSION_ID>            # or: ./install/install.sh <chromeId> <edgeId>
```

This writes `host/host.sh`, a wrapper with absolute paths, because browsers started from the Dock get a minimal
PATH. It also writes `com.sf.orgopener.json` into the `NativeMessagingHosts` folder of Chrome (always) and of
Chromium and Edge (if installed):

| | macOS | Linux |
|---|---|---|
| Chrome | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts` | `~/.config/google-chrome/NativeMessagingHosts` |
| Chromium | `~/Library/Application Support/Chromium/NativeMessagingHosts` | `~/.config/chromium/NativeMessagingHosts` |
| Edge | `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts` | `~/.config/microsoft-edge/NativeMessagingHosts` |

Uninstall: `./install/uninstall.sh`

## Testing the host without the browser

`host/test-host.js` sends real length-prefixed messages to the host, the same way Chrome does:

```bash
node host/test-host.js ping                      # host starts and finds sf
node host/test-host.js selftest                  # framing (split/merged chunks) + input validation, no sf calls
node host/test-host.js list                      # runs sf org list --skip-connection-status (a few seconds)
node host/test-host.js open myorg                # gets a login URL (printed as <hidden>, never shown)
node host/test-host.js login https://test.salesforce.com mysandbox   # opens the login page, waits for the result
node host/test-host.js open myorg /lightning/setup/SetupOneHome/home
node host/test-host.js ping --wrapper            # same, but through host.bat / host.sh like the browser
```

Raw `echo` test (macOS, Linux, or Git Bash on Windows). `{"action":"ping"}` is 17 bytes = `\x11`:

```bash
printf '\x11\x00\x00\x00{"action":"ping"}' | node host/host.js | tail -c +5; echo
# {"ok":true,"version":"1.0.0","sfPath":"..."}
```

> Git Bash rewrites arguments that start with `/` into Windows paths. When passing a `/lightning/...` path
> from Git Bash, prefix the command with `MSYS_NO_PATHCONV=1`. PowerShell and cmd are not affected.

## Host protocol

The project was first called *SF Org Opener*. The native host keeps its original name `com.sf.orgopener` (and
the wrapper's `SF_ORG_OPENER_SF` variable), so existing installs keep working and re-running the installer
updates the same registration instead of leaving an old one behind.

| Request | Response |
|---|---|
| `{"action":"ping"}` | `{"ok":true,"version","sfPath"}` |
| `{"action":"list"}` | `{"ok":true,"orgs":[{alias,username,instanceUrl,isSandbox,isScratch,isDefault}]}` |
| `{"action":"open","org":"myorg","path":"/lightning/setup/SetupOneHome/home"}` | `{"ok":true,"url":"https://…frontdoor…"}` |
| `{"action":"login","alias":"myorg","instanceUrl":"https://login.salesforce.com"}` | `{"ok":true}` (login runs in the background) |
| `{"action":"loginStatus"}` | `{"ok":true,"login":null\|{state:"pending"\|"ok"\|"failed",alias,username,error}}` (a finished result is reported once) |
| `{"action":"cancelLogin"}` | `{"ok":true}` |

The browser stops the host soon after it answers, but a web login waits for you, so `login` starts a detached
copy of `host.js` (`--login-runner`) that runs `sf org login web --browser=chrome --json` and writes only the
outcome (state, alias, username or error message, never tokens) to `host/login-status.json`.

On failure: `{"ok":false,"code":"SESSION_EXPIRED"|"NOT_AUTHORIZED"|"SF_NOT_FOUND"|"ORG_UNREACHABLE"|"TIMEOUT"|"BAD_INPUT"|"SF_ERROR","error":"readable message"}`.
An optional `id` in a request is echoed back.

## Security

- **Only your extension can start the host.** The browser enforces `allowed_origins` = `chrome-extension://<your ID>/`.
- **Input allow-lists.** `org` must match `^[\w.@+-]+$` and `path` must match `^\/[\w\-\/.?=&%]*$`
  (and not start with `//`). For a login, `instanceUrl` must be a bare `https://…salesforce.com` / `force.com`
  origin and the alias may use letters, digits, inner spaces and `. _ - @ +` (never a leading `-`); both are
  passed as `--flag=value`. Anything else is rejected before sf runs.
- **No shell strings.** `sf` runs with `execFile` and an argument array. On Windows, Node can't
  `execFile` a `.cmd` directly ([CVE-2024-27980](https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2)),
  so the host runs `cmd.exe /d /s /c` itself, quoting each argument and caret-escaping `cmd` metacharacters twice
  (the same scheme as `cross-spawn`). Tests confirm `&`, `%PATH%`, spaces and parentheses reach sf literally.
- **The login URL is never stored or logged.** The service worker opens it and drops it. `host.log` replaces any URL
  or session ID with `<url>` / `<token>`. Nothing is written to `chrome.storage` except the org list
  (alias, username, instance URL, flags) and your pins.
- **No network calls from the extension**, no remote code (`script-src 'self'`). Each `sf` call has a 30 s timeout, and on
  timeout the host kills the whole process tree.

## Troubleshooting

**"Native host not installed" / "Specified native messaging host not found"**
Run the installer. If you did, the extension ID changed (the folder moved, or you loaded it in another browser).
Copy the ID from the popup's banner ("Copy extension ID") and re-run the installer with it. On Windows, check
the registry key points at an existing file:
`reg query HKCU\Software\Google\Chrome\NativeMessagingHosts\com.sf.orgopener`

**"Access to the specified native messaging host is forbidden"**
The ID in `allowed_origins` doesn't match. Re-run the installer with the current ID.

**"Native host could not start" / "Native host has exited"**
Node moved or was uninstalled: re-run the installer, since it bakes in the absolute `node` path. Check
`host/host.log`. Run `node host/test-host.js ping --wrapper` to start the host exactly like the browser does.

**"sf CLI not found in PATH"**
Install the Salesforce CLI, open a *new* terminal, check `sf --version`, then re-run the installer. It records
the absolute path of `sf` in the wrapper, so the browser's PATH doesn't matter.

**"Org session expired, run: sf org login web -a &lt;alias&gt;"**
The refresh token is no longer valid (password reset, sandbox refresh, token revoked, or session policy). The
popup shows **Log in again**, which opens the login page for that org with the same alias.

**Opening a second org logs the first one out**
Salesforce session cookies are per domain. Two users on the same My Domain, for example two users in one
org, or orgs that share a login domain, overwrite each other in one Chrome profile. Options:
- Use **Open in Incognito** for the second org. Incognito has its own cookie jar, but all incognito windows share
  one jar, so the limit is one extra session.
- Use a separate **Chrome profile** per org or client (each profile has its own cookies). Load the extension in each
  profile. The ID stays the same for the same folder within one browser, so one install covers all profiles.

**"Open in Incognito" says incognito is off**
Go to `chrome://extensions` → OrgLaunch → **Details** → turn on **Allow in Incognito**. The error message has
a button that opens that page.

**The list is slow to refresh**
The host runs `sf org list --skip-connection-status`, which reads local auth files only (about 3 s). A plain
`sf org list` contacts every org, and each deleted, locked or expired org can take 10 s or more to fail, which
used to hit the 30 s timeout. Because the list no longer checks connections, an org with an expired session
still appears; opening it offers **Log in again**. The popup shows the cached list
meanwhile, and the refresh keeps running in the service worker if you close the popup. You can remove orgs you
no longer use with `sf org logout -o <alias>`.
