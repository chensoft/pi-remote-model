import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MAX_OSC52_BASE64_BYTES = 100_000;

export function isWsl(platform = process.platform, env = process.env) {
  return platform === 'linux' && Boolean(env?.WSL_DISTRO_NAME || env?.WSL_INTEROP);
}

export function isSafeHttpsUrl(url) {
  if (typeof url !== 'string' || !url || /[\s\x00-\x1f\x7f-\x9f]/.test(url)) return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildOsc52Sequence(text, env = process.env) {
  if (typeof text !== 'string' || !text) return undefined;
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  if (encoded.length > MAX_OSC52_BASE64_BYTES) return undefined;
  if (env?.TMUX) {
    return `\x1bPtmux;\x1b\x1b]52;c;${encoded}\x07\x1b\\`;
  }
  return `\x1b]52;c;${encoded}\x07`;
}

export function clipboardCandidates(platform = process.platform, env = process.env) {
  if (platform === 'darwin') return [['pbcopy', []]];
  if (platform === 'win32') return [['clip', []]];
  if (platform === 'linux') {
    const out = [];
    // On WSL2 (WSLg), WAYLAND_DISPLAY/DISPLAY are set, but users paste into the Windows host clipboard.
    if (isWsl(platform, env)) out.push(['clip.exe', []]);
    if (env?.WAYLAND_DISPLAY) out.push(['wl-copy', ['-t', 'text/plain']]);
    if (env?.DISPLAY) {
      out.push(['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]);
    }
    return out;
  }
  return [];
}

function defaultRunClipboard(command, args, input) {
  try {
    const res = spawnSync(command, args, {
      input,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

function writeTempUrlFile(url) {
  try {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-remote-login-'));
    const file = path.join(dir, 'login-url.txt');
    writeFileSync(file, url + '\n', { encoding: 'utf8', mode: 0o600 });
    return {
      file,
      cleanup() {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup failures.
        }
      },
    };
  } catch {
    return undefined;
  }
}

export function deliverAuthLink(
  { url, instructions, deviceCode },
  {
    isTTY = Boolean(process.stdout.isTTY),
    platform = process.platform,
    env = process.env,
    writeStdout = (seq) => process.stdout.write(seq),
    runClipboard = defaultRunClipboard,
    saveTempFile = writeTempUrlFile,
  } = {},
) {
  const safeUrl = isSafeHttpsUrl(url) ? url : undefined;
  if (!isTTY) {
    const message =
      instructions && !url
        ? instructions
        : url
          ? instructions
            ? instructions + '\n' + url
            : url
          : '';
    return { message, copied: false, copyMethod: undefined, urlFile: undefined, cleanup: () => {} };
  }

  const copyTarget = deviceCode || safeUrl;
  let copyMethod;
  if (copyTarget) {
    for (const [cmd, args] of clipboardCandidates(platform, env)) {
      if (runClipboard(cmd, args, copyTarget)) {
        copyMethod = 'native';
        break;
      }
    }
    if (!copyMethod || env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.WT_SESSION || env?.TMUX) {
      const seq = buildOsc52Sequence(copyTarget, env);
      if (seq) {
        try {
          writeStdout(seq);
          if (!copyMethod) copyMethod = 'osc52';
        } catch {
          // Ignore terminal write errors.
        }
      }
    }
  }

  const copied = Boolean(copyMethod);
  const saved = safeUrl && !deviceCode ? saveTempFile(safeUrl) : undefined;
  const cleanup = saved?.cleanup ?? (() => {});

  const lines = [];
  if (copied) {
    lines.push(
      deviceCode
        ? '✓ Device code copied to clipboard.'
        : '✓ Sign-in URL copied to clipboard (single line, ready to paste on the remote host).',
    );
  }
  if (instructions) lines.push(instructions);
  if (saved?.file) {
    lines.push('Single-line URL file (auto-deleted after sign-in): ' + saved.file);
  } else if (url) {
    lines.push(url);
  }

  return {
    message: lines.join('\n'),
    copied,
    copyMethod,
    urlFile: saved?.file,
    cleanup,
  };
}
