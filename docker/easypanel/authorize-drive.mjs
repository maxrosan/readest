// Authorizes backups to use Google Drive. Run it on a computer with rclone and a
// browser, not on the server:
//   node docker/easypanel/authorize-drive.mjs
// The client secret is typed without being shown. The result goes to a private
// file, because by default rclone shows the access on the screen.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const file = join(homedir(), 'readest-gdrive.conf');

const stop = (message) => {
  console.error(message);
  process.exit(1);
};

if (!process.stdin.isTTY) stop('Run this in an interactive terminal.');
if (existsSync(file)) stop(`${file} already exists. Nothing was changed.`);
if (spawnSync('rclone', ['version']).status !== 0) {
  stop('rclone was not found. Install it and open a new terminal.');
}

let hidden = false;
const terminal = createInterface({
  input: process.stdin,
  output: new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  }),
  terminal: true,
  historySize: 0,
});
terminal.on('SIGINT', () => stop('\nCancelled.'));
const id = (await terminal.question('Client ID: ')).trim();
process.stdout.write('Client secret (not shown): ');
hidden = true;
const secret = (await terminal.question('')).trim();
terminal.close();
process.stdout.write('\n');
if (!/^\S+\.apps\.googleusercontent\.com$/.test(id)) stop('That is not a client ID.');
if (!/^\S+$/.test(secret)) stop('That is not a client secret.');

writeFileSync(file, '', { mode: 0o600 });
console.log('Continue in the browser.');
const { status } = spawnSync(
  'rclone',
  [
    ...['config', 'create', 'gdrive', 'drive', '--no-output', '--config', file],
    ...['scope=drive.file', `client_id=${id}`, `client_secret=${secret}`],
  ],
  { stdio: 'inherit' },
);
if (status !== 0 || !/^token *= *\{.*"refresh_token"/m.test(readFileSync(file, 'utf8'))) {
  stop(`Google Drive was not authorized. Delete ${file} before trying again.`);
}
console.log(`Saved to ${file}. Don't show it to anyone.`);
