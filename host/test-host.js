#!/usr/bin/env node
'use strict';
/*
 * Simulates Chrome talking to the native host.
 *
 *   node test-host.js ping
 *   node test-host.js list
 *   node test-host.js open <aliasOrUsername> [/path]
 *   node test-host.js login <instanceUrl> [alias]   opens the Salesforce login page, waits for the result
 *   node test-host.js selftest           protocol framing + input validation (no sf calls)
 *
 * Add --wrapper to start the host through host.bat / host.sh (what the browser
 * runs after install) instead of "node host.js".
 * The login URL from "open" is never printed: it contains a session token.
 */

const { spawn } = require('child_process');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const args = process.argv.slice(2);
const useWrapper = args.includes('--wrapper');
const [command, ...rest] = args.filter((a) => a !== '--wrapper');

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function startHost() {
  const origin = 'chrome-extension://test-harness/';
  if (!useWrapper) return spawn(process.execPath, [path.join(__dirname, 'host.js'), origin]);
  if (IS_WIN) {
    // Same shape as Chrome: cmd.exe /d /c "<path>\host.bat" <origin>
    const bat = path.join(__dirname, 'host.bat');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${bat}" ${origin}"`], {
      windowsVerbatimArguments: true,
    });
  }
  return spawn(path.join(__dirname, 'host.sh'), [origin]);
}

/** Starts the host, writes the given chunks, collects `expected` responses. */
function talk(chunks, expected, { delayMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = startHost();
    let out = Buffer.alloc(0);
    const responses = [];
    let stderr = '';
    const killTimer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out waiting for host (got ${responses.length}/${expected})`));
    }, 45000);

    child.stderr.on('data', (d) => (stderr += d));
    child.stdout.on('data', (d) => {
      out = Buffer.concat([out, d]);
      while (out.length >= 4 && out.length >= 4 + out.readUInt32LE(0)) {
        const len = out.readUInt32LE(0);
        responses.push(JSON.parse(out.subarray(4, 4 + len).toString('utf8')));
        out = out.subarray(4 + len);
      }
      if (responses.length >= expected) child.stdin.end();
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(killTimer);
      if (out.length) return reject(new Error(`garbage on stdout: ${JSON.stringify(out.toString())}`));
      if (responses.length < expected) {
        return reject(new Error(`host exited (code ${code}) after ${responses.length}/${expected} responses. ${stderr}`));
      }
      resolve(responses);
    });

    (async () => {
      for (const chunk of chunks) {
        child.stdin.write(chunk);
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      }
    })();
  });
}

const one = async (message) => (await talk([frame(message)], 1))[0];

function hideUrl(response) {
  if (response && typeof response.url === 'string') {
    const host = new URL(response.url).host;
    return { ...response, url: `<hidden: login URL for ${host}>` };
  }
  return response;
}

async function selftest() {
  let failures = 0;
  const check = (name, condition, detail) => {
    console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${condition ? '' : '  ' + JSON.stringify(detail)}`);
    if (!condition) failures++;
  };

  // 1. Two messages in a single chunk.
  const both = Buffer.concat([frame({ action: 'ping', id: 1 }), frame({ action: 'ping', id: 2 })]);
  let r = await talk([both], 2);
  check('two messages in one chunk', r.length === 2 && r.every((x) => x.ok) && r.map((x) => x.id).sort().join() === '1,2', r);

  // 2. One message split into single bytes.
  const bytes = frame({ action: 'ping', id: 'split' });
  r = await talk([...bytes].map((b) => Buffer.from([b])), 1, { delayMs: 2 });
  check('message split into 1-byte chunks', r[0].ok && r[0].id === 'split', r);

  // 3. Header split from body, with the next message glued on.
  const a = frame({ action: 'ping', id: 'a' });
  const b = frame({ action: 'ping', id: 'b' });
  r = await talk([a.subarray(0, 2), Buffer.concat([a.subarray(2), b.subarray(0, 5)]), b.subarray(5)], 2, { delayMs: 20 });
  check('header split + messages straddling chunks', r.map((x) => x.id).join() === 'a,b', r);

  // 4. Input validation (rejected before sf is ever called).
  const bad = [
    { action: 'open', org: 'me@x.com; calc' },
    { action: 'open', org: '"&calc&"' },
    { action: 'open', org: '--target-org' + '\n' },
    { action: 'open', org: '' },
    { action: 'open', org: 42 },
    { action: 'open', org: 'ok', path: 'lightning/setup' },
    { action: 'open', org: 'ok', path: '/a b' },
    { action: 'open', org: 'ok', path: '/x"&calc' },
    { action: 'open', org: 'ok', path: '//evil.example.com' },
  ];
  for (const message of bad) {
    r = await one(message);
    check(`rejects ${JSON.stringify(message)}`, r.ok === false && r.code === 'BAD_INPUT', r);
  }
  const badLogins = [
    { action: 'login', instanceUrl: 'http://login.salesforce.com' },
    { action: 'login', instanceUrl: 'https://evil.example.com' },
    { action: 'login', instanceUrl: 'https://login.salesforce.com.evil.com' },
    { action: 'login', instanceUrl: 'https://x.my.salesforce.com/path' },
    { action: 'login', instanceUrl: 'https://x.my.salesforce.com"&calc' },
    { action: 'login', instanceUrl: 42 },
    { action: 'login', instanceUrl: 'https://login.salesforce.com', alias: 'a"&calc' },
    { action: 'login', instanceUrl: 'https://login.salesforce.com', alias: '--json\n' },
    { action: 'login', instanceUrl: 'https://login.salesforce.com', alias: 'a%PATH%' },
    { action: 'login', instanceUrl: 'https://login.salesforce.com', alias: 'x'.repeat(81) },
  ];
  for (const message of badLogins) {
    r = await one(message);
    check(`rejects ${JSON.stringify(message)}`, r.ok === false && r.code === 'BAD_INPUT', r);
  }
  r = await one({ action: 'nope' });
  check('unknown action', r.ok === false && /Unknown action/.test(r.error), r);
  r = (await talk([Buffer.concat([Buffer.from([5, 0, 0, 0]), Buffer.from('{bad}')])], 1))[0];
  check('invalid JSON', r.ok === false && /Invalid JSON/.test(r.error), r);

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exitCode = failures ? 1 : 0;
}

async function main() {
  switch (command) {
    case 'ping':
      console.log(await one({ action: 'ping' }));
      break;
    case 'list': {
      const started = Date.now();
      const r = await one({ action: 'list' });
      console.log(JSON.stringify(r, null, 2));
      console.log(`(${Date.now() - started} ms)`);
      process.exitCode = r.ok ? 0 : 1;
      break;
    }
    case 'open': {
      const [org, urlPath] = rest;
      if (!org) throw new Error('usage: node test-host.js open <aliasOrUsername> [/path]');
      const r = await one({ action: 'open', org, path: urlPath });
      console.log(hideUrl(r));
      process.exitCode = r.ok ? 0 : 1;
      break;
    }
    case 'login': {
      const [instanceUrl, alias] = rest;
      if (!instanceUrl) throw new Error('usage: node test-host.js login <instanceUrl> [alias]');
      let r = await one({ action: 'login', instanceUrl, alias });
      console.log(r);
      if (!r.ok) {
        process.exitCode = 1;
        break;
      }
      console.log('Waiting for the login to finish (Ctrl+C stops waiting; the login keeps running)...');
      do {
        await new Promise((res) => setTimeout(res, 2000));
        r = await one({ action: 'loginStatus' });
      } while (r.ok && r.login && r.login.state === 'pending');
      console.log(r);
      process.exitCode = r.ok && r.login && r.login.state === 'ok' ? 0 : 1;
      break;
    }
    case 'selftest':
      await selftest();
      break;
    default:
      console.log('usage: node test-host.js ping | list | open <org> [/path] | login <instanceUrl> [alias] | selftest   [--wrapper]');
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
