#!/usr/bin/env node
'use strict';
/*
 * SF Org Opener - Chrome Native Messaging host.
 *
 * Protocol: every message (both directions) is a 4-byte little-endian length
 * followed by that many bytes of UTF-8 JSON. stdout is reserved for protocol
 * frames only; diagnostics go to host.log next to this file.
 *
 * Actions:
 *   { action: "ping" }                         -> { ok, version, sfPath }
 *   { action: "list" }                         -> { ok, orgs: [...] }
 *   { action: "open", org, path? }             -> { ok, url }
 *   { action: "login", alias?, instanceUrl }   -> { ok }  (starts sf org login web in the background)
 *   { action: "loginStatus" }                  -> { ok, login: null | { state, alias, username?, error? } }
 *   { action: "cancelLogin" }                  -> { ok }
 * An optional "id" in a request is echoed back in its response.
 *
 * The browser kills the host soon after it answers, but a web login waits for
 * the user, so "login" starts a detached copy of this script
 * ("--login-runner") that runs sf and records the outcome in login-status.json.
 */

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const VERSION = '1.0.0';
const IS_WIN = process.platform === 'win32';
const LOG_FILE = path.join(__dirname, 'host.log');
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_INPUT_BYTES = 64 * 1024; // requests are tiny; anything bigger is bogus
const TIMEOUT_MS = 30 * 1000;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const LOGIN_STATE_FILE = path.join(__dirname, 'login-status.json');
const ORG_RE = /^[\w.@+-]+$/;
// Spaces only inside (like "my sandbox"); no leading "-", so it never looks like a flag.
const ALIAS_RE = /^[\w.@+]([\w.@+ -]{0,78}[\w.@+-])?$/;
const INSTANCE_URL_RE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(salesforce\.com|force\.com|cloudforce\.com|salesforce\.mil)$/i;
const PATH_RE = /^\/[\w\-\/.?=&%]*$/;
const ORG_GROUPS = ['nonScratchOrgs', 'sandboxes', 'scratchOrgs', 'devHubs', 'other'];

// ---------------------------------------------------------------- logging

function redact(text) {
  return String(text)
    .replace(/https?:\/\/\S+/g, '<url>') // frontdoor URLs carry a session id
    .replace(/\b00D\w{12,15}![\w.]+/g, '<token>'); // raw session ids / access tokens
}

function log(message) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${redact(message)}\n`);
  } catch (_) {
    // Logging must never break the host.
  }
}

// ---------------------------------------------------------------- protocol

let inputBuffer = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

function startHost() {
  process.stdout.on('error', () => process.exit(0)); // browser went away
  process.stdin.on('data', onData);
  log(`host started (node ${process.version}, origin ${process.argv[2] || 'n/a'})`);
}

function onData(chunk) {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  // A chunk may hold part of a message, exactly one, or several.
  while (inputBuffer.length >= 4) {
    const length = inputBuffer.readUInt32LE(0);
    if (length > MAX_INPUT_BYTES) {
      log(`rejecting oversized message (${length} bytes)`);
      send({ ok: false, error: 'Message too large' });
      process.exit(1);
    }
    if (inputBuffer.length < 4 + length) break; // wait for the rest
    const body = inputBuffer.subarray(4, 4 + length);
    inputBuffer = inputBuffer.subarray(4 + length);
    onRawMessage(body);
  }
}

// When the browser closes stdin, Node exits by itself once any running sf
// call has finished and stdout has drained.

function onRawMessage(body) {
  let request;
  try {
    request = JSON.parse(body.toString('utf8'));
  } catch (_) {
    send({ ok: false, error: 'Invalid JSON message' });
    return;
  }
  const id = request && request.id;
  handle(request)
    .catch((err) => {
      log(`unexpected error: ${err && err.stack}`);
      return { ok: false, error: `Unexpected host error: ${err && err.message}` };
    })
    .then((response) => {
      if (id !== undefined) response.id = id;
      send(response);
    });
}

// ---------------------------------------------------------------- actions

async function handle(request) {
  if (!request || typeof request !== 'object') return { ok: false, error: 'Invalid message' };
  switch (request.action) {
    case 'ping':
      return { ok: true, version: VERSION, sfPath: findSf() };
    case 'list':
      return listOrgs();
    case 'open':
      return openOrg(request.org, request.path);
    case 'login':
      return startLogin(request.alias, request.instanceUrl);
    case 'loginStatus':
      return loginStatus();
    case 'cancelLogin':
      stopPendingLogin();
      removeLoginState();
      return { ok: true };
    default:
      return { ok: false, error: `Unknown action: ${String(request.action).slice(0, 40)}` };
  }
}

async function listOrgs() {
  const started = Date.now();
  // --skip-connection-status keeps this local: without it sf contacts every
  // org, and each dead or expired one can take many seconds to time out.
  // Orgs whose session has expired are reported when the user opens them.
  const res = await runSf(['org', 'list', '--skip-connection-status', '--json']);
  if (res.error) {
    log(`list failed: ${res.error}`);
    return { ok: false, code: res.code, error: res.error };
  }

  // Every authorized org is listed; a dead or expired one reports why when opened.
  const byUsername = new Map();
  for (const group of ORG_GROUPS) {
    for (const org of (res.result && res.result[group]) || []) {
      if (!org || !org.username) continue;
      const isScratch = Boolean(org.isScratch) || group === 'scratchOrgs';
      const existing = byUsername.get(org.username);
      const entry = {
        alias: org.alias || '',
        username: org.username,
        instanceUrl: org.instanceUrl || '',
        isSandbox: Boolean(org.isSandbox) || group === 'sandboxes',
        isScratch,
        isDefault: org.isDefaultUsername === true || /U|\u{1F341}/u.test(org.defaultMarker || ''),
      };
      if (existing) {
        // Same org listed in several groups: merge the flags.
        existing.isSandbox = existing.isSandbox || entry.isSandbox;
        existing.isScratch = existing.isScratch || entry.isScratch;
        existing.isDefault = existing.isDefault || entry.isDefault;
        existing.alias = existing.alias || entry.alias;
      } else {
        byUsername.set(org.username, entry);
      }
    }
  }

  const orgs = [...byUsername.values()].sort((a, b) =>
    (a.alias || a.username).localeCompare(b.alias || b.username, undefined, { sensitivity: 'base' })
  );
  log(`list ok: ${orgs.length} orgs, ${Date.now() - started}ms`);
  return { ok: true, orgs };
}

async function openOrg(org, urlPath) {
  if (typeof org !== 'string' || !ORG_RE.test(org)) {
    return { ok: false, code: 'BAD_INPUT', error: 'Invalid org alias or username' };
  }
  if (urlPath !== undefined && urlPath !== null && urlPath !== '') {
    if (typeof urlPath !== 'string' || !PATH_RE.test(urlPath) || urlPath.includes('//')) {
      return { ok: false, code: 'BAD_INPUT', error: 'Invalid path' };
    }
  } else {
    urlPath = '';
  }

  const args = ['org', 'open', '--target-org', org, '--url-only', '--json'];
  if (urlPath) args.push('--path', urlPath);

  const started = Date.now();
  const res = await runSf(args, org);
  if (res.error) {
    log(`open ${org} failed: ${res.error}`);
    return { ok: false, code: res.code, error: res.error };
  }
  const url = res.result && res.result.url;
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    log(`open ${org} failed: no url in sf output`);
    return { ok: false, error: 'sf did not return a login URL' };
  }
  log(`open ${org}${urlPath ? ' path=' + urlPath : ''} ok, ${Date.now() - started}ms`); // never log the URL
  return { ok: true, url };
}

// ---------------------------------------------------------------- adding an org

function startLogin(alias, instanceUrl) {
  alias = typeof alias === 'string' ? alias.trim() : '';
  if (alias && !ALIAS_RE.test(alias)) {
    return { ok: false, code: 'BAD_INPUT', error: 'Alias may use letters, numbers, spaces and . _ - @ + (up to 80 characters, not starting with -).' };
  }
  instanceUrl = typeof instanceUrl === 'string' ? instanceUrl.trim().replace(/\/+$/, '') : '';
  if (!INSTANCE_URL_RE.test(instanceUrl)) {
    return { ok: false, code: 'BAD_INPUT', error: 'Login URL must look like https://mydomain.my.salesforce.com' };
  }
  if (!findSf()) return { ok: false, code: 'SF_NOT_FOUND', error: SF_NOT_FOUND };

  stopPendingLogin(); // sf listens on one fixed port, so only one login can wait at a time
  const runner = spawn(process.execPath, [__filename, '--login-runner', JSON.stringify({ alias, instanceUrl })], {
    detached: true, // outlives this host, which the browser kills once it has answered
    stdio: 'ignore',
    windowsHide: true,
  });
  runner.on('error', (err) => log(`login runner failed to start: ${err.message}`));
  runner.unref();
  writeLoginState({ state: 'pending', pid: runner.pid, alias, startedAt: Date.now() });
  log(`login started${alias ? ' alias=' + alias : ''} (runner ${runner.pid})`);
  return { ok: true };
}

async function runLoginRunner(jobJson) {
  let job;
  try {
    job = JSON.parse(jobJson);
  } catch (_) {
    return;
  }
  // Re-check: the runner may be started by hand.
  if (!INSTANCE_URL_RE.test(job.instanceUrl || '') || (job.alias && !ALIAS_RE.test(job.alias))) return;

  // --flag=value: a value can never be read as a flag of its own.
  const args = ['org', 'login', 'web', `--instance-url=${job.instanceUrl}`, '--browser=chrome', '--json'];
  if (job.alias) args.push(`--alias=${job.alias}`);
  const res = await runSf(args, job.alias, {
    timeoutMs: LOGIN_TIMEOUT_MS,
    timeoutError: `Login was not finished within ${LOGIN_TIMEOUT_MS / 60000} minutes.`,
  });

  const current = readLoginState();
  if (current && current.pid !== process.pid) return; // replaced by a newer login
  if (res.error) {
    log(`login failed: ${res.error}`);
    writeLoginState({ state: 'failed', alias: job.alias, error: res.error });
  } else {
    const username = (res.result && res.result.username) || '';
    log(`login ok: ${username}`);
    writeLoginState({ state: 'ok', alias: job.alias, username });
  }
}

function loginStatus() {
  let s = readLoginState();
  if (!s) return { ok: true, login: null };
  if (s.state === 'pending') {
    if (isAlive(s.pid) && Date.now() - s.startedAt < LOGIN_TIMEOUT_MS + 60 * 1000) {
      return { ok: true, login: { state: 'pending', alias: s.alias } };
    }
    s = readLoginState(); // the runner may have written its result just now
    if (!s || s.state === 'pending') {
      s = { state: 'failed', alias: s && s.alias, error: 'The login stopped before it finished. Try again.' };
    }
  }
  removeLoginState(); // a finished login is reported once
  return { ok: true, login: { state: s.state, alias: s.alias || '', username: s.username || '', error: s.error || '' } };
}

function stopPendingLogin() {
  const s = readLoginState();
  if (!s || s.state !== 'pending' || !isAlive(s.pid)) return;
  if (Date.now() - s.startedAt > LOGIN_TIMEOUT_MS + 60 * 1000) return; // pid may belong to something else now
  log(`stopping pending login (runner ${s.pid})`);
  try {
    if (IS_WIN) execFile('taskkill', ['/pid', String(s.pid), '/T', '/F'], { windowsHide: true }, () => {});
    else process.kill(-s.pid, 'SIGTERM'); // detached runner leads its own process group
  } catch (_) {
    // already gone
  }
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readLoginState() {
  try {
    return JSON.parse(fs.readFileSync(LOGIN_STATE_FILE, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeLoginState(state) {
  try {
    fs.writeFileSync(LOGIN_STATE_FILE, JSON.stringify(state));
  } catch (err) {
    log(`could not write login state: ${err.message}`);
  }
}

function removeLoginState() {
  try {
    fs.unlinkSync(LOGIN_STATE_FILE);
  } catch (_) {
    // not there
  }
}

// ---------------------------------------------------------------- running sf

const SF_NOT_FOUND =
  'sf CLI not found in PATH. Install it (https://developer.salesforce.com/tools/salesforcecli) ' +
  'and re-run the installer so the host can find it.';

function findSf() {
  const override = process.env.SF_ORG_OPENER_SF; // set by the installer's wrapper script
  if (override) return isFile(override) ? override : null;

  const names = IS_WIN ? ['sf.cmd', 'sf.exe', 'sf.bat'] : ['sf'];
  const home = os.homedir();
  const extraDirs = IS_WIN
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'sf', 'bin'),
       path.join(process.env.APPDATA || '', 'npm')]
    : ['/usr/local/bin', '/opt/homebrew/bin', path.join(home, '.npm-global', 'bin'), path.join(home, '.local', 'bin')];
  const dirs = (getEnvPath(process.env) || '').split(path.delimiter).concat(extraDirs);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir.replace(/^"|"$/g, ''), name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

function getEnvPath(env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  return key ? env[key] : '';
}

function childEnv() {
  const env = { ...process.env };
  // Windows env keys are case-insensitive ("Path"); keep exactly one PATH key.
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  // Browsers often start hosts with a minimal PATH; make sure the node running
  // this host is reachable for sf installs that are plain node scripts.
  env[key] = [path.dirname(process.execPath), env[key]].filter(Boolean).join(path.delimiter);
  env.SF_AUTOUPDATE_DISABLE = 'true';
  env.SF_DISABLE_TELEMETRY = 'true';
  env.SF_SKIP_NEW_VERSION_CHECK = 'true';
  env.FORCE_COLOR = '0';
  return env;
}

// cmd.exe metacharacters, escaped the same way cross-spawn does it.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function cmdQuote(arg) {
  const quoted = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"';
  // Escape twice: once for cmd.exe /c and once more because sf.cmd re-parses %*.
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1');
}

/**
 * Run sf with an argument array (no shell string building).
 * Resolves to { result } on success or { error, code } on failure; never rejects.
 */
function runSf(args, org, { timeoutMs = TIMEOUT_MS, timeoutError } = {}) {
  return new Promise((resolve) => {
    const sf = findSf();
    if (!sf) return resolve({ code: 'SF_NOT_FOUND', error: SF_NOT_FOUND });

    let file = sf;
    let argv = args;
    const options = { env: childEnv(), windowsHide: true, maxBuffer: 32 * 1024 * 1024 };

    if (IS_WIN && /\.(cmd|bat)$/i.test(sf)) {
      // Node refuses to execFile .cmd files directly (CVE-2024-27980), so run
      // cmd.exe ourselves with every argument quoted and escaped. Inputs are
      // also allow-listed by regex before they get here.
      file = process.env.ComSpec || 'cmd.exe';
      const commandLine = [sf.replace(CMD_META, '^$1'), ...args.map(cmdQuote)].join(' ');
      argv = ['/d', '/s', '/c', `"${commandLine}"`];
      options.windowsVerbatimArguments = true;
    }

    let timedOut = false;
    const child = execFile(file, argv, options, (err, stdout, stderr) => {
      clearTimeout(timer);
      if (timedOut) {
        return resolve({
          code: 'TIMEOUT',
          error: timeoutError || `sf did not answer within ${timeoutMs / 1000}s. Check your network and try again.`,
        });
      }
      if (err && err.code === 'ENOENT') return resolve({ code: 'SF_NOT_FOUND', error: SF_NOT_FOUND });

      const json = parseJson(stdout);
      if (json && json.status === 0 && !err) return resolve({ result: json.result });
      if (json) return resolve(describeSfError(json, org));

      const text = String(stderr || (err && err.message) || stdout || '').trim();
      if (/is not recognized as an internal or external command|command not found/i.test(text)) {
        return resolve({ code: 'SF_NOT_FOUND', error: SF_NOT_FOUND });
      }
      resolve({ code: 'SF_ERROR', error: `sf failed: ${firstLine(text) || 'unknown error'}` });
    });

    // sf can wait for input on an open stdin pipe; give it EOF right away.
    child.stdin.end();

    const timer = setTimeout(() => {
      timedOut = true;
      if (IS_WIN) {
        // Kill the whole tree: cmd.exe -> node.exe (sf).
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
  });
}

function parseJson(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (_) {
    return null;
  }
}

function describeSfError(json, org) {
  const name = String(json.name || '');
  const message = String(json.message || '');
  const both = `${name} ${message}`;
  if (/expired|invalid_grant|RefreshTokenAuthError|INVALID_SESSION_ID|inactive|bad_oauth_token/i.test(both)) {
    return {
      code: 'SESSION_EXPIRED',
      error: `Org session expired, run: sf org login web -a ${org || '<alias>'}`,
    };
  }
  if (/NoAuthInfoFound|NamedOrgNotFound|No authorization information|NoOrgFound/i.test(both)) {
    return {
      code: 'NOT_AUTHORIZED',
      error: `Org "${org}" is not authorized in sf CLI, run: sf org login web -a <alias>`,
    };
  }
  if (/DomainNotFound|MyDomainResolver|ENOTFOUND/i.test(both)) {
    return {
      code: 'ORG_UNREACHABLE',
      error: `Org "${org}" cannot be found (domain does not resolve). It may be deleted or refreshed; remove it with: sf org logout -o ${org || '<alias>'}`,
    };
  }
  if (/HTTP response contains html content/i.test(message)) {
    const status = (message.match(/HTTP status code:\s*(\d+)/i) || [])[1];
    return {
      code: 'ORG_UNREACHABLE',
      error: `Org "${org}" did not respond normally${status ? ` (HTTP ${status})` : ''}. It may be locked, deleted or under maintenance.`,
    };
  }
  return { code: 'SF_ERROR', error: firstLine(message) || name || 'sf command failed' };
}

function firstLine(text) {
  return redact(String(text).split(/\r?\n/).find((l) => l.trim()) || '').trim().slice(0, 300);
}

if (process.argv[2] === '--login-runner') runLoginRunner(process.argv[3]);
else startHost();
