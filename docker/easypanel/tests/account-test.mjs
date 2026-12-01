// Account test (CON). It runs account.mjs in a simulated terminal, against the
// real sign-in service, and looks for the passwords everywhere they could leak.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

const { SUPABASE_URL: url, ANON_KEY: anon } = process.env;
const GB = 1024 ** 3;
const HISTORY = '/tmp/history';
const EMAIL = 'reader@example.com';
const newPassword = () => 'Fake-' + crypto.randomBytes(12).toString('hex');
const first = newPassword();
const second = newPassword();
let screens = '';

const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
const finish = () => {
  console.log('RESULT passed=' + passed + ' failed=' + failed);
  process.exit(failed ? 1 : 0);
};
const check = async (name, run, stop = false) => {
  // Protects the other services on the server.
  const available = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/);
  if (Number(available[1]) * 1024 < 2 * GB) {
    console.log('ABORT memory below the safety limit');
    process.exit(3);
  }
  try {
    await run();
    passed += 1;
    console.log('PASS ' + name);
  } catch (error) {
    failed += 1;
    console.log('FAIL ' + name + ' | ' + error.message);
    if (stop) finish();
  }
};

const post = async (path, body, token = anon) => {
  const response = await fetch(url + '/auth/v1' + path, {
    method: 'POST',
    headers: {
      apikey: token,
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const signIn = (password) => post('/token?grant_type=password', { email: EMAIL, password });

// Types each answer once its prompt shows up, like a person at a terminal.
// `script` gives bash a real pseudo-terminal, and bash saves its own history.
const runInTerminal = (command, answers) =>
  new Promise((resolve, reject) => {
    const steps = [['READY> ', command], ...answers, ['READY> ', 'exit']];
    const child = spawn('script', ['-qefc', 'bash --norc -i', '/dev/null'], {
      env: { ...process.env, HISTFILE: HISTORY, PS1: 'READY> ', TERM: 'xterm' },
    });
    let screen = '';
    let from = 0;
    const next = () => {
      if (!steps.length) return;
      const at = screen.indexOf(steps[0][0], from);
      if (at < 0) return;
      from = at + steps[0][0].length;
      const [, text] = steps.shift();
      setTimeout(() => {
        child.stdin.write(text + '\r');
        next();
      }, 300);
    };
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('the terminal stopped at: ' + (steps[0]?.[0] ?? 'the end')));
    }, 60000);
    child.stdout.on('data', (data) => {
      screen += data;
      screens += data;
      next();
    });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(screen);
    });
  });
const asks = (email, password, repeated = password) => [
  ['Email: ', email],
  ['Password: ', password],
  ['Repeat the password: ', repeated],
];
const hasPassword = (text) => [first, second].some((password) => text.includes(password));

await check(
  'the sign-in service is ready',
  async () => {
    for (let i = 0; i < 120; i += 1) {
      const response = await fetch(url + '/auth/v1/health').catch(() => null);
      if (response?.ok) return;
      await sleep(1000);
    }
    throw new Error('it did not start');
  },
  true,
);

await check('sign-up is closed', async () => {
  const { status } = await post('/signup', { email: 'other@example.com', password: newPassword() });
  assert(status >= 400 && status < 500, 'returned ' + status);
});

await check('anonymous access is closed', async () => {
  const { status, body } = await post('/signup', {});
  assert(status >= 400 && status < 500 && !body.access_token, 'returned ' + status);
});

await check('the public key cannot create accounts', async () => {
  const { status } = await post('/admin/users', { email: 'other@example.com' });
  assert(status === 401 || status === 403, 'returned ' + status);
});

await check(
  'an account is created',
  async () => {
    const screen = await runInTerminal('node /account.mjs create', asks(EMAIL, first));
    assert(screen.includes('Account created.'), 'the script did not confirm it');
  },
  true,
);

await check('the account can sign in', async () => {
  const { status, body } = await signIn(first);
  assert(status === 200 && body.access_token, 'returned ' + status);
  assert(body.user?.email === EMAIL, 'another account signed in');
});

await check('the same account is not created twice', async () => {
  const screen = await runInTerminal('node /account.mjs create', [['Email: ', EMAIL]]);
  assert(screen.includes('already exists'), 'the script did not refuse it');
});

await check('different passwords change nothing', async () => {
  const answers = asks(EMAIL, second, second + 'x');
  const screen = await runInTerminal('node /account.mjs password', answers);
  assert(screen.includes('are different'), 'the script did not refuse it');
  assert((await signIn(first)).status === 200, 'the password changed');
});

await check('the password is changed', async () => {
  const screen = await runInTerminal('node /account.mjs password', asks(EMAIL, second));
  assert(screen.includes('Password changed.'), 'the script did not confirm it');
});

await check('only the new password works', async () => {
  const current = await signIn(second);
  const old = await signIn(first);
  assert(current.status === 200, 'the new password returned ' + current.status);
  assert(old.status === 400 && !old.body.access_token, 'the old one returned ' + old.status);
});

await check('the terminal never shows a password', async () => {
  assert(screens.includes('Password: '), 'the terminal output is missing');
  assert(!hasPassword(screens), 'a password was shown');
});

await check('the shell history has the commands, but no password', async () => {
  const history = fs.readFileSync(HISTORY, 'utf8');
  assert(history.includes('node /account.mjs create'), 'the history is missing');
  assert(!hasPassword(history), 'a password was saved');
});

await check('service logs have no password', async () => {
  // Shows that the collector gets new log lines, so finding nothing counts.
  const marker = 'marker-' + crypto.randomBytes(6).toString('hex');
  await fetch(url + '/auth/v1/health?' + marker);
  let logs = {};
  for (let i = 0; i < 20 && !logs.kong?.includes(marker); i += 1) {
    await sleep(500);
    logs = await (await fetch('http://collector:9002/')).json();
  }
  assert(logs.kong?.includes(marker), 'new gateway log lines are missing');
  assert(logs.auth?.includes('/token'), 'the sign-in log is missing');
  assert(logs.db?.length > 0, 'the database log is missing');
  for (const [name, log] of Object.entries(logs)) {
    assert(!hasPassword(log), 'a password is in the log: ' + name);
  }
});

finish();
