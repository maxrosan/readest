// Creates an account or sets a new password, over the internal network. Run it
// in the client container's terminal:
//   node /account.mjs create
//   node /account.mjs password
// The password is typed here without being shown, so it never ends up in a
// command, the shell history or a log.
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const MIN_LENGTH = 12;
const { SUPABASE_URL: url, SUPABASE_ADMIN_KEY: key } = process.env;
const action = process.argv[2];

/** A problem to show to the user, as opposed to a bug. */
class Stop extends Error {}
const check = (ok, message) => {
  if (!ok) throw new Stop(message);
};

let terminal;
let hidden = false;
const openTerminal = () => {
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  terminal = createInterface({
    input: process.stdin,
    output,
    terminal: true,
    historySize: 0,
  });
  terminal.on('SIGINT', () => {
    console.error('\nCancelled.');
    process.exit(1);
  });
};
const ask = async (question) => (await terminal.question(question)).trim();
const askHidden = async (question) => {
  process.stdout.write(question);
  hidden = true;
  const answer = await terminal.question('');
  hidden = false;
  process.stdout.write('\n');
  return answer;
};

// Errors show only the status, because a response could repeat what was sent.
const request = async (method, path, body) => {
  const response = await fetch(`${url}/auth/v1/admin/users${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
  });
  check(response.ok, `The sign-in service refused the request (${response.status}).`);
  return response.json();
};

const findAccount = async (email) => {
  for (let page = 1; ; page += 1) {
    const { users } = await request('GET', `?page=${page}&per_page=100`);
    const account = users.find((user) => user.email?.toLowerCase() === email);
    if (account || users.length < 100) return account;
  }
};

const main = async () => {
  check(
    process.argv.length === 3 && ['create', 'password'].includes(action),
    'Usage: node /account.mjs create|password',
  );
  check(url && key, 'Run this in the client container.');
  // Piping the password in would leave it in the command or a file.
  check(process.stdin.isTTY, 'Run this in an interactive terminal.');
  openTerminal();

  const email = (await ask('Email: ')).toLowerCase();
  check(/^\S+@\S+$/.test(email), 'That is not an email address.');
  const account = await findAccount(email);
  if (action === 'create') check(!account, 'This account already exists.');
  else check(account, 'There is no account with this email.');

  const password = await askHidden('Password: ');
  check(password.length >= MIN_LENGTH, `Use at least ${MIN_LENGTH} characters.`);
  check(
    password === (await askHidden('Repeat the password: ')),
    'The passwords are different.',
  );

  if (action === 'create') {
    await request('POST', '', { email, password, email_confirm: true });
    console.log('Account created.');
  } else {
    await request('PUT', `/${account.id}`, { password });
    console.log('Password changed.');
  }
};

try {
  await main();
} catch (error) {
  // Other errors can hold what was typed, so only their type is shown.
  console.error(error instanceof Stop ? error.message : `Failed: ${error.name}`);
  process.exitCode = 1;
} finally {
  terminal?.close();
}
