import { globSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

// OpenSSH aliases can contain punctuation beyond the DNS hostname alphabet.
// Exclude option prefixes, Host patterns, whitespace, and shell command syntax.
function isLiteralName(name) {
  return /^(?![-!])[\p{L}\p{M}\p{N}_.+~:/%=#!\[\]-]+$/u.test(name);
}

export function isSshDestination(value) {
  if (typeof value !== 'string') return false;
  // OpenSSH splits at the last @, so a login can itself be a user principal name.
  const names = value.split('@');
  if (process.platform === 'win32' && names.length === 2) {
    // Windows OpenSSH also accepts a domain-qualified account before the host.
    const account = names[0].split('\\');
    if (account.length === 2) return account.every(isLiteralName) && isLiteralName(names[1]);
  }
  return names.every(isLiteralName);
}

function configWords(line) {
  const words = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i === line.length || line[i] === '#') break;
    let word = '';
    let quote;
    while (i < line.length) {
      const char = line[i++];
      const next = line[i];
      if (!quote && (char === ' ' || char === '\t')) break;
      // OpenSSH escapes either quote and backslash everywhere, and a space outside quotes.
      if (char === '\\' && (next === '"' || next === "'" || next === '\\' || (!quote && next === ' '))) {
        word += next;
        i++;
      } else if (!quote && (char === '"' || char === "'")) quote = char;
      else if (char === quote) quote = undefined;
      else word += char;
    }
    if (quote) return [];
    words.push(word);
  }
  return words;
}

const MAX_INCLUDE_FILES = 256;
const MAX_CONFIG_BYTES = 1024 * 1024;

export function sshAliases(sshDir = join(homedir(), '.ssh')) {
  const aliases = new Set();
  const visited = new Set();
  function visit(file, depth) {
    let text;
    try {
      const path = realpathSync(file);
      if (depth > 16 || visited.size >= MAX_INCLUDE_FILES || visited.has(path)) return;
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return;
      visited.add(path);
      text = readFileSync(path, 'utf8');
    } catch {
      return;
    }
    for (const line of text.split(/\r?\n/)) {
      const directive = /^\s*(Host|Include)(?:\s*=\s*|\s+)(.*)$/i.exec(line);
      if (!directive) continue;
      // Only literal Host names can be offered in the picker. OpenSSH handles the connection itself.
      for (const value of configWords(directive[2])) {
        if (directive[1].toLowerCase() === 'host') {
          if (isLiteralName(value)) aliases.add(value);
          continue;
        }
        // Relative Include paths in user configuration are always relative to ~/.ssh,
        // including directives in nested files. Quoted paths may contain spaces.
        const isHomeRelative = value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'));
        const pattern = isHomeRelative
          ? resolve(sshDir, '..', value.slice(2))
          : resolve(sshDir, value);
        try {
          for (const match of globSync(pattern.split(sep).join('/'))) {
            if (visited.size >= MAX_INCLUDE_FILES) break;
            visit(match, depth + 1);
          }
        } catch {
          // An unreadable or unmatched include still leaves aliases from the other files usable.
        }
      }
    }
  }
  visit(join(sshDir, 'config'), 0);
  return [...aliases];
}
