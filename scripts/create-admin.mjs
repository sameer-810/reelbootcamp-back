// Creates an admin account, or resets its password. There is deliberately no HTTP sign-up.
//
//   npm run admin:create -- --email owner@example.com --name "Owner" [--role admin|viewer]
//
// The password is read from a hidden prompt (or ADMIN_PASSWORD for automation). Uses the same database as
// the server: MONGODB_URI from backend/.env, or the local development file store.
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { loadEnvFile } from '../src/config/env.mjs';

loadEnvFile();
const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string', default: 'admin' } } });
const { upsertAdmin, MIN_PASSWORD } = await import('../src/services/auth.mjs');
const { store } = await import('../src/store/index.mjs');

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer); });
  });
}

try {
  const s = await store();
  if (!s) throw new Error('No database configured. Set MONGODB_URI in backend/.env (production needs MongoDB).');
  const email = values.email || await ask('Admin email: ');
  let password = process.env.ADMIN_PASSWORD;
  if (!password) {
    password = await ask(`Password (min ${MIN_PASSWORD} characters): `, { hidden: true });
    const again = await ask('Repeat password: ', { hidden: true });
    if (password !== again) throw new Error('Passwords do not match.');
  }
  const admin = await upsertAdmin({ email, name: values.name, role: values.role, password });
  console.log(`Admin ready: ${admin.email} (${admin.role}) in the ${s.kind} store. Existing sessions for this account were signed out.`);
  process.exit(0);
} catch (error) {
  console.error(`Could not create the admin: ${error.message}`);
  process.exit(1);
}
