import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_ASKPASS_BODY = 64 * 1024;
const WINDOWS_ASKPASS_CS = String.raw`using System;
using System.IO;
using System.Net;
using System.Text;

class AskPass {
  static string EscapeJson(string s) {
    var sb = new StringBuilder(s.Length + 16);
    foreach (char c in s) {
      switch (c) {
        case '\\': sb.Append("\\\\"); break;
        case '"': sb.Append("\\\""); break;
        case '\b': sb.Append("\\b"); break;
        case '\f': sb.Append("\\f"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
          else sb.Append(c);
          break;
      }
    }
    return sb.ToString();
  }

  static int Main(string[] args) {
    string url = Environment.GetEnvironmentVariable("PI_REMOTE_ASKPASS_URL");
    string token = Environment.GetEnvironmentVariable("PI_REMOTE_ASKPASS_TOKEN");
    if (string.IsNullOrEmpty(url) || string.IsNullOrEmpty(token)) return 1;
    string prompt = args.Length > 0 ? string.Join(" ", args) : "";
    try {
      var req = (HttpWebRequest)WebRequest.Create(url);
      req.Method = "POST";
      req.ContentType = "application/json";
      req.Headers["Authorization"] = "Bearer " + token;
      req.Proxy = null;
      req.Timeout = 300000;
      req.ReadWriteTimeout = 300000;
      byte[] body = Encoding.UTF8.GetBytes("{\"prompt\":\"" + EscapeJson(prompt) + "\"}");
      req.ContentLength = body.Length;
      using (var s = req.GetRequestStream()) s.Write(body, 0, body.Length);
      using (var res = (HttpWebResponse)req.GetResponse()) {
        if ((int)res.StatusCode != 200) return 1;
        using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) {
          string answer = reader.ReadToEnd().Trim();
          if (answer != "yes" && answer != "no") return 1;
          Console.Out.Write(answer + "\n");
          return 0;
        }
      }
    } catch {
      return 1;
    }
  }
}
`;

const NODE_ASKPASS_SCRIPT = `'use strict';
const http = require('node:http');
const url = process.env.PI_REMOTE_ASKPASS_URL;
const token = process.env.PI_REMOTE_ASKPASS_TOKEN;
if (!url || !token) process.exit(1);
const prompt = process.argv.slice(2).join(' ');
const body = Buffer.from(JSON.stringify({ prompt }), 'utf8');
const req = http.request(
  url,
  {
    method: 'POST',
    agent: new http.Agent({ proxyEnv: {} }),
    headers: {
      'content-type': 'application/json',
      'content-length': body.length,
      authorization: 'Bearer ' + token,
    },
  },
  (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      if (res.statusCode !== 200) process.exit(1);
      const answer = Buffer.concat(chunks).toString('utf8').trim();
      if (answer !== 'yes' && answer !== 'no') process.exit(1);
      process.stdout.write(answer + '\\n');
      process.exit(0);
    });
  },
);
req.on('error', () => process.exit(1));
req.end(body);
`;

const HOST_KEY_CHANGED_RE =
  /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .+ has changed|Offending .+ key|POSSIBLE DNS SPOOFING/i;
const HOST_KEY_REVOKED_RE = /REVOKED HOST KEY|marked as revoked/i;
const HOST_KEY_STRICT_RE = /requested strict checking/i;
const SSH_AUTH_FAILED_RE = /Permission denied|Too many authentication failures|No more authentication methods/i;
const SSH_FORWARD_FAILED_RE = /remote port forwarding failed/i;
const SSH_UNREACHABLE_RE =
  /Connection timed out|Operation timed out|Connection refused|No route to host|Network is unreachable|Could not resolve hostname|Name or service not known|Temporary failure in name resolution/i;
const SSH_DISCONNECTED_RE =
  /Connection (?:to .+ )?closed by|Shared connection to .+ closed|Timeout, server .+ not responding|Connection reset by|Broken pipe|client_loop: send disconnect|packet_write_wait|kex_exchange_identification|ssh_dispatch_run_fatal|Corrupted MAC/i;

export function isSshTransportDiagnostics(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return (
    HOST_KEY_REVOKED_RE.test(text) ||
    HOST_KEY_CHANGED_RE.test(text) ||
    HOST_KEY_STRICT_RE.test(text) ||
    /Host key verification failed/i.test(text) ||
    SSH_FORWARD_FAILED_RE.test(text) ||
    SSH_AUTH_FAILED_RE.test(text) ||
    SSH_UNREACHABLE_RE.test(text) ||
    SSH_DISCONNECTED_RE.test(text)
  );
}

function firstMatchingLine(text, pattern) {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line && pattern.test(line)) return line;
  }
  return text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
}

function hostKeyRemovalTarget(destination) {
  if (typeof destination !== 'string') return '';
  const at = destination.lastIndexOf('@');
  return (at >= 0 ? destination.slice(at + 1) : destination).trim();
}

export function isUnknownHostKeyError(error) {
  if (error && typeof error === 'object') {
    if (error.code === 'SSH_HOST_KEY_UNKNOWN') return true;
    if (
      error.code === 'SSH_HOST_KEY_CHANGED' ||
      error.code === 'SSH_HOST_KEY_REVOKED' ||
      error.code === 'SSH_HOST_KEY_STRICT'
    )
      return false;
  }
  const message = typeof error === 'string' ? error : error?.message ?? '';
  if (!/Host key verification failed/i.test(message)) return false;
  if (
    HOST_KEY_CHANGED_RE.test(message) ||
    HOST_KEY_REVOKED_RE.test(message) ||
    HOST_KEY_STRICT_RE.test(message)
  )
    return false;
  return true;
}

export function isRetryableSshDisconnect(error) {
  if (!error || typeof error !== 'object') return false;
  if (
    error.code === 'AUTH_REQUIRED' ||
    error.code === 'HOST_KEY_DECLINED' ||
    error.code === 'SSH_HOST_KEY_UNKNOWN' ||
    error.code === 'SSH_HOST_KEY_CHANGED' ||
    error.code === 'SSH_HOST_KEY_REVOKED' ||
    error.code === 'SSH_HOST_KEY_STRICT' ||
    error.code === 'SSH_AUTH_FAILED' ||
    error.code === 'SSH_FORWARD_FAILED'
  )
    return false;
  return Boolean(error.sshDisconnect || error.code === 'SSH_DISCONNECTED');
}

export function formatSshDisconnectError(host, status, diagnostics = '') {
  const diag = typeof diagnostics === 'string' ? diagnostics.trim() : '';
  const target = typeof host === 'string' && host.trim() ? host.trim() : '';
  const label = target ? '"' + target + '"' : 'the remote host';
  const make = (message, extra = {}) =>
    Object.assign(new Error(message), { sshExitStatus: status, sshDiagnostics: diag, ...extra });

  if (status === null) {
    return make('SSH protocol output closed.' + (diag ? ' ' + diag : ''), { sshDisconnect: true });
  }
  if (HOST_KEY_REVOKED_RE.test(diag)) {
    const detail = firstMatchingLine(diag, HOST_KEY_REVOKED_RE);
    return make(
      'SSH host key for ' +
        label +
        ' has been revoked' +
        (detail ? ' (' + detail + ')' : '') +
        '. Verify the host key and update ~/.ssh/known_hosts before retrying.',
      { code: 'SSH_HOST_KEY_REVOKED', sshDisconnect: false },
    );
  }
  if (HOST_KEY_CHANGED_RE.test(diag)) {
    const keyTarget = hostKeyRemovalTarget(target);
    return make(
      'SSH host key for ' +
        label +
        ' has changed (REMOTE HOST IDENTIFICATION HAS CHANGED). If this host was rebuilt or rotated its key, run ' +
        (keyTarget ? '"ssh-keygen -R ' + keyTarget + '"' : '"ssh-keygen -R <host>"') +
        ' and retry.',
      { code: 'SSH_HOST_KEY_CHANGED', sshDisconnect: false },
    );
  }
  if (HOST_KEY_STRICT_RE.test(diag) && (/Host key verification failed/i.test(diag) || /No .+ host key is known/i.test(diag))) {
    return make(
      'SSH host key for ' +
        label +
        ' is not in known_hosts and strict checking is enabled. Run ' +
        (target ? '"ssh ' + target + '"' : '"ssh <host>"') +
        ' once to trust it, then retry.',
      { code: 'SSH_HOST_KEY_STRICT', sshDisconnect: false },
    );
  }
  if (/Host key verification failed/i.test(diag)) {
    return make(
      'SSH host key for ' +
        label +
        ' is not trusted yet (Host key verification failed). Run ' +
        (target ? '"ssh ' + target + '"' : '"ssh <host>"') +
        ' once or refresh the connection in /remote-model to trust it.',
      { code: 'SSH_HOST_KEY_UNKNOWN', sshDisconnect: false },
    );
  }
  if (SSH_FORWARD_FAILED_RE.test(diag)) {
    const detail = firstMatchingLine(diag, SSH_FORWARD_FAILED_RE);
    return make(
      'SSH remote port forwarding (-R) failed on ' +
        label +
        (detail ? ' (' + detail + ')' : '') +
        '. Enable AllowTcpForwarding on the remote SSH server to bridge local Pi tools.',
      { code: 'SSH_FORWARD_FAILED', sshDisconnect: false },
    );
  }
  if (SSH_AUTH_FAILED_RE.test(diag)) {
    const detail = firstMatchingLine(diag, SSH_AUTH_FAILED_RE);
    return make(
      'SSH authentication failed for ' +
        label +
        (detail ? ' (' + detail + ')' : '') +
        '. Verify your SSH key or ssh-agent (for example, test ' +
        (target ? '"ssh -o BatchMode=yes ' + target + '"' : '"ssh -o BatchMode=yes <host>"') +
        ').',
      { code: 'SSH_AUTH_FAILED', sshDisconnect: false },
    );
  }
  if (SSH_UNREACHABLE_RE.test(diag)) {
    const detail = firstMatchingLine(diag, SSH_UNREACHABLE_RE);
    return make(
      'Could not reach SSH host ' +
        label +
        (detail ? ' (' + detail + ')' : '') +
        '. Check network/VPN connectivity, SSH daemon status, and your SSH config.',
      { code: 'SSH_UNREACHABLE', sshDisconnect: true },
    );
  }
  if (SSH_DISCONNECTED_RE.test(diag)) {
    const detail = firstMatchingLine(diag, SSH_DISCONNECTED_RE);
    return make(
      'SSH connection to ' +
        label +
        ' was interrupted' +
        (detail ? ' (' + detail + ')' : '') +
        '. Retry the prompt or check the remote host.',
      { code: 'SSH_DISCONNECTED', sshDisconnect: true },
    );
  }
  const base = target
    ? 'SSH connection to "' + target + '" ended (' + status + ').'
    : 'SSH connection ended (' + status + ').';
  return make(base + (diag ? ' ' + diag : ''), { sshDisconnect: true });
}

export function isHostKeyPrompt(prompt) {
  return (
    typeof prompt === 'string' &&
    /(?:authenticity of host|fingerprint|host key)/i.test(prompt) &&
    /continue connecting\s*\(yes\/no/i.test(prompt)
  );
}

function posixSingleQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function findCscExe() {
  const roots = [process.env.WINDIR, process.env.SystemRoot, 'C:\\Windows'].filter(Boolean);
  for (const root of new Set(roots)) {
    for (const arch of ['Framework64', 'Framework']) {
      const candidate = join(root, 'Microsoft.NET', arch, 'v4.0.30319', 'csc.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
}

function ensureWindowsAskpassExe() {
  if (!process.env.LOCALAPPDATA) return;
  const csc = findCscExe();
  if (!csc) return;
  const cacheDir = join(process.env.LOCALAPPDATA, 'pi-remote-model');
  const hash = createHash('sha256').update(WINDOWS_ASKPASS_CS).digest('hex').slice(0, 16);
  const exePath = join(cacheDir, 'askpass-' + hash + '.exe');
  if (existsSync(exePath)) return exePath;
  const nonce = process.pid + '-' + randomBytes(4).toString('hex');
  const srcPath = join(cacheDir, 'askpass-' + hash + '-' + nonce + '.cs');
  const tmpExe = join(cacheDir, 'askpass-' + hash + '-' + nonce + '.exe');
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(srcPath, WINDOWS_ASKPASS_CS);
    execFileSync(csc, ['/nologo', '/target:winexe', '/optimize+', '/out:' + tmpExe, srcPath], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 15_000,
    });
    try {
      renameSync(tmpExe, exePath);
    } catch {
      if (!existsSync(exePath)) return;
    }
    return exePath;
  } catch {
    return;
  } finally {
    try {
      rmSync(srcPath, { force: true });
    } catch {}
    try {
      rmSync(tmpExe, { force: true });
    } catch {}
  }
}

function writeAskpassExecutable(dir) {
  if (process.platform === 'win32') {
    // Only use a native Win32 executable on Windows; batch wrappers truncate multi-line
    // OpenSSH host-key prompts at the first newline and drop the fingerprint.
    return ensureWindowsAskpassExe();
  }
  const jsPath = join(dir, 'askpass.cjs');
  const shPath = join(dir, 'askpass.sh');
  writeFileSync(jsPath, NODE_ASKPASS_SCRIPT, { mode: 0o600 });
  writeFileSync(
    shPath,
    '#!/bin/sh\nunset NODE_USE_ENV_PROXY HTTP_PROXY http_proxy\nexec ' +
      posixSingleQuote(process.execPath) +
      ' ' +
      posixSingleQuote(jsPath) +
      ' "$@"\n',
    { mode: 0o700 },
  );
  chmodSync(shPath, 0o700);
  return shPath;
}

export async function createHostKeyAskpass({ onPrompt, onPromptStart, onPromptEnd }) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-askpass-'));
  const executable = writeAskpassExecutable(dir);
  if (!executable) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
    return;
  }
  const token = randomBytes(32).toString('hex');
  const expectedAuth = Buffer.from('Bearer ' + token, 'utf8');
  const dialogs = new Set();
  let promptCount = 0;
  let declined = false;
  let closed = false;

  const server = createServer((req, res) => {
    const auth = Buffer.from(String(req.headers.authorization ?? ''), 'utf8');
    if (
      req.method !== 'POST' ||
      req.url !== '/prompt' ||
      auth.length !== expectedAuth.length ||
      !timingSafeEqual(auth, expectedAuth)
    ) {
      res.writeHead(403);
      res.end();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_ASKPASS_BODY) {
        res.writeHead(413);
        res.end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (res.writableEnded || closed) return;
      let prompt;
      try {
        ({ prompt } = JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (!isHostKeyPrompt(prompt)) {
        res.writeHead(403);
        res.end();
        return;
      }
      promptCount++;
      onPromptStart?.();
      const dialog = new AbortController();
      dialogs.add(dialog);
      let accepted = false;
      try {
        accepted = Boolean(await onPrompt(prompt.trim(), dialog.signal));
      } catch {
        accepted = false;
      } finally {
        dialogs.delete(dialog);
        onPromptEnd?.();
      }
      if (closed || dialog.signal.aborted || res.writableEnded) return;
      if (!accepted) declined = true;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(accepted ? 'yes\n' : 'no\n');
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const { port } = server.address();
    return {
      env: {
        ...process.env,
        SSH_ASKPASS: executable,
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: process.env.DISPLAY || 'pi-remote-model:0',
        PI_REMOTE_ASKPASS_URL: `http://127.0.0.1:${port}/prompt`,
        PI_REMOTE_ASKPASS_TOKEN: token,
      },
      get promptCount() {
        return promptCount;
      },
      get declined() {
        return declined;
      },
      close() {
        if (closed) return;
        closed = true;
        for (const dialog of dialogs) dialog.abort();
        dialogs.clear();
        server.closeAllConnections();
        server.close();
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
      },
    };
  } catch (error) {
    closed = true;
    for (const dialog of dialogs) dialog.abort();
    dialogs.clear();
    server.closeAllConnections();
    server.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
    throw error;
  }
}
