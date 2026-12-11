// Loads backend/.env for local development. Hosts (Render, Vercel) set real environment variables,
// which always win over the file. No dependency: the format is plain KEY=value lines.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function loadEnvFile(path = fileURLToPath(new URL('../../.env', import.meta.url))) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match || match[1] in process.env) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}
