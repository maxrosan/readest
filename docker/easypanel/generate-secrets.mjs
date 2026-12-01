// Writes .env from .env.example with new secrets: node generate-secrets.mjs
// It never prints a secret. With an existing .env, it only adds the backup
// secrets that are missing and never changes the other lines.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const example = new URL('./.env.example', import.meta.url);
const target = new URL('./.env', import.meta.url);

const random = (bytes) => crypto.randomBytes(bytes).toString('hex');
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (role, secret) => {
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ role })}`;
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
};

const jwtSecret = random(32);
const secrets = {
  POSTGRES_PASSWORD: random(32),
  JWT_SECRET: jwtSecret,
  ANON_KEY: token('anon', jwtSecret),
  SERVICE_ROLE_KEY: token('service_role', jwtSecret),
  STORAGE_ROOT_ACCESS_KEY: random(10),
  STORAGE_ROOT_SECRET_KEY: random(32),
  STORAGE_APP_ACCESS_KEY: random(10),
  STORAGE_APP_SECRET_KEY: random(32),
  BACKUP_DB_PASSWORD: random(32),
  RESTIC_PASSWORD: random(32),
};

const content = fs
  .readFileSync(example, 'utf8')
  .replace(/^([A-Z_]+)=$/gm, (line, name) => line + (secrets[name] ?? ''));

try {
  // `wx` fails if the file exists. Replacing it would lock the server out of
  // its own database.
  fs.writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  // The other secrets depend on each other or are already in use.
  const current = fs.readFileSync(target, 'utf8');
  const missing = ['BACKUP_DB_PASSWORD', 'RESTIC_PASSWORD'].filter(
    (name) => !new RegExp(`^${name}=`, 'm').test(current),
  );
  if (!missing.length) {
    console.error('.env already exists, so nothing was changed.');
    process.exit(1);
  }
  const lines = missing.map((name) => `${name}=${secrets[name]}\n`).join('');
  fs.appendFileSync(target, (current.endsWith('\n') ? '' : '\n') + lines);
  console.log(`Added to the existing .env: ${missing.join(', ')}`);
  process.exit(0);
}
console.log(`Secrets saved to ${fileURLToPath(target)}`);
console.log('Now fill in PUBLIC_URL in that file.');
