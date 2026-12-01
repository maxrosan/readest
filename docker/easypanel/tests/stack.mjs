// Full stack test (STK). It runs in the tester container; see
// openspec/changes/host-readest-cloud/design.md. Requests go through edge, as
// they do for visitors, except for creating the fake accounts.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';

const env = process.env;
const PHASE = Number(env.STK_PHASE);
const PUBLIC = env.PUBLIC_URL;
const STATE = '/ctl/state.json';
const SERVICES = ['edge', 'client', 'kong', 'auth', 'rest', 'db', 'storage'];
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const MAX_STACK = 2 * GB;
const MIN_FREE = 1.5 * GB;

// None of these may show up in what browsers receive, or in the logs. Passwords,
// sign-in tokens and link signatures are added as the test goes.
const secrets = new Map(
  [
    'SERVICE_ROLE_KEY',
    'POSTGRES_PASSWORD',
    'JWT_SECRET',
    'STORAGE_ROOT_ACCESS_KEY',
    'STORAGE_ROOT_SECRET_KEY',
    'STORAGE_APP_SECRET_KEY',
  ].map((name) => [name, env[name]]),
);
const findSecrets = (text) =>
  [...secrets].filter(([, value]) => text.includes(value)).map(([name]) => name);

const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const refused = (status) => status >= 400 && status < 500;

let passed = 0;
let failed = 0;
const finish = () => {
  console.log('RESULT phase=' + PHASE + ' passed=' + passed + ' failed=' + failed);
  process.exit(failed ? 1 : 0);
};

// Protects the other services on the server, even in the middle of a check.
let lowest = Infinity;
const guard = () => {
  const memory = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/);
  const available = Number(memory[1]) * 1024;
  const disk = fs.statfsSync('/ctl');
  lowest = Math.min(lowest, available);
  if (available < MIN_FREE || disk.bavail * disk.bsize < 20 * GB) {
    console.log('ABORT memory or disk below the safety limit: stop the service');
    process.exit(3);
  }
};
guard();
setInterval(guard, 1000).unref();

const check = async (name, run, stop = false) => {
  try {
    const note = await run();
    passed += 1;
    console.log('PASS ' + name + (note ? ' | ' + note : ''));
  } catch (error) {
    failed += 1;
    console.log('FAIL ' + name + ' | ' + error.message);
    if (stop) finish();
  }
};

// Connects to edge but sends the public address, like EasyPanel's proxy. Paths
// are sent as they are.
const call = (method, path, { headers = {}, body, stream } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { host: 'edge', method, path, headers: { host: new URL(PUBLIC).host, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      },
    );
    req.setTimeout(600000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (stream) stream.on('error', reject).pipe(req);
    else req.end(body);
  });

// Every request to the app, sign-in service or database API.
const api = async (method, path, { token, key, body, headers = {} } = {}) => {
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const response = await call(method, path, {
    body: data,
    headers: {
      ...(data && { 'content-type': 'application/json', 'content-length': data.length }),
      ...(key && { apikey: key }),
      ...(token && { authorization: 'Bearer ' + token }),
      ...headers,
    },
  });
  let json = null;
  try {
    json = JSON.parse(response.body.toString());
  } catch {
    // Not every response is JSON.
  }
  return { status: response.status, json };
};
const rest = (method, path, token, body) =>
  api(method, '/rest/v1/' + path, {
    token,
    body,
    key: env.ANON_KEY,
    headers: { prefer: 'return=representation' },
  });

// Only for what visitors can't do. It skips edge and uses the secret key.
const internal = (path, body) =>
  fetch('http://kong:8000' + path, {
    method: 'POST',
    headers: {
      apikey: env.SERVICE_ROLE_KEY,
      authorization: 'Bearer ' + env.SERVICE_ROLE_KEY,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });

const signIn = async ({ email, password }) => {
  const { status, json } = await api('POST', '/auth/v1/token?grant_type=password', {
    key: env.ANON_KEY,
    body: { email, password },
  });
  if (json?.access_token) {
    secrets.set('access token of ' + email, json.access_token);
    secrets.set('refresh token of ' + email, json.refresh_token);
  }
  return { status, token: json?.access_token };
};

const signedPath = (link) => {
  const url = new URL(link);
  assert(url.origin === new URL(PUBLIC).origin, 'the link uses another address');
  assert(url.pathname.startsWith('/readest-files/'), 'the link uses another path');
  const expires = url.searchParams.get('X-Amz-Expires');
  assert(expires === '1800', 'the link is valid for ' + expires + ' s');
  const signature = url.searchParams.get('X-Amz-Signature');
  assert(signature, 'the link has no signature');
  secrets.set('link signature ' + secrets.size, signature);
  return url.pathname + url.search;
};
const upload = async (token, fileName, size, content) => {
  const body = { fileName, fileSize: size, bookHash: BOOK };
  const { status, json } = await api('POST', '/api/storage/upload', { token, body });
  assert(status === 200, 'the upload link returned ' + status);
  const sent = await call('PUT', signedPath(json.uploadUrl), {
    ...content,
    headers: { 'content-length': size },
  });
  assert(sent.status === 200, 'the upload returned ' + sent.status);
  return json.fileKey;
};
const fileApi = (method, action, token, fileKey) =>
  api(method, '/api/storage/' + action + '?fileKey=' + encodeURIComponent(fileKey), { token });
const downloadLink = async (token, fileKey) => {
  const { status, json } = await fileApi('GET', 'download', token, fileKey);
  assert(status === 200, 'the download link returned ' + status);
  return signedPath(json.downloadUrl);
};
const checkFile = async (token, fileKey, sha) => {
  const { status, body } = await call('GET', await downloadLink(token, fileKey));
  assert(status === 200, 'the download returned ' + status);
  assert(sha256(body) === sha, 'SHA-256 differs');
};

// Repeatable data that never needs to fit in memory.
function* fakeData(size) {
  const cipher = crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32, 7), Buffer.alloc(16));
  for (let left = size; left > 0; left -= MB) yield cipher.update(Buffer.alloc(Math.min(MB, left)));
}

const BOOK = sha256('fake book').slice(0, 32);
const TITLE = 'Memórias & Crônicas';
const FILE = 'Readest/Books/' + BOOK + '/Memórias & Crônicas.epub';
const PLACE = 'epubcfi(/6/4!/4/2)';
const NOTE = 'a fake note';
const pull = async (token) => {
  const { status, json } = await api('GET', '/api/sync?since=1000', { token });
  assert(status === 200, 'sync returned ' + status);
  return json;
};
const checkLibrary = async (token) => {
  const { books, configs, notes } = await pull(token);
  assert(books.length === 1 && books[0].title === TITLE, 'the book is missing or different');
  assert(configs.length === 1 && configs[0].location === PLACE, 'the reading position differs');
  assert(notes.length === 1 && notes[0].note === NOTE, 'the note is missing or different');
};

const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n');
const boots = () => Object.fromEntries(SERVICES.map((name) => [name, lines('/ctl/boots/' + name)]));
const samples = (name) =>
  lines('/ctl/memory/' + name).map((line) => {
    const [time, used, killed] = line.split(' ').map(Number);
    return { time, used, killed };
  });
const now = () => Math.floor(Date.now() / 1000);

// Adds the peak of each service, even if they happened at different times, so
// the real total can only be lower.
const measure = (from, to) => {
  const peaks = SERVICES.map((name) => {
    const used = samples(name)
      .filter(({ time }) => time >= from && time <= to)
      .map((sample) => sample.used);
    assert(used.length > 0, 'there is no measurement of ' + name);
    return [name, Math.max(...used)];
  });
  const total = peaks.reduce((sum, [, used]) => sum + used, 0);
  const note = [...peaks, ['total', total]]
    .map(([name, used]) => name + '=' + Math.round(used / MB))
    .join(' ');
  assert(total <= MAX_STACK, 'above 2 GB: ' + note);
  return note + ' MB';
};

const servicesAreUp = () =>
  check(
    'the app, sign-in service and database API are ready',
    async () => {
      const paths = [
        '/runtime-config.js',
        '/auth/v1/health',
        '/rest/v1/books?select=title&limit=1',
      ];
      let statuses;
      for (let i = 0; i < 300; i += 1) {
        statuses = await Promise.all(
          paths.map((path) =>
            api('GET', path, { key: env.ANON_KEY }).then(
              ({ status }) => status,
              () => 0,
            ),
          ),
        );
        // Closed access also shows that the database API is ready.
        const restReady = [200, 401, 403].includes(statuses[2]);
        if (statuses[0] === 200 && statuses[1] === 200 && restReady) return;
        await sleep(1000);
      }
      throw new Error('returned ' + statuses);
    },
    true,
  );

const signUpIsClosed = () =>
  check('sign-up is closed', async () => {
    const password = crypto.randomBytes(16).toString('hex');
    const email = 'other-' + crypto.randomBytes(4).toString('hex') + '@example.com';
    const body = { email, password };
    const { status, json } = await api('POST', '/auth/v1/signup', { key: env.ANON_KEY, body });
    secrets.set('password used to sign up', password);
    if (json?.access_token) secrets.set('sign-up token', json.access_token);
    assert(refused(status) && status !== 429, 'returned ' + status);
  });

const logsAreClean = () =>
  check('service logs have no secrets', async () => {
    const marker = 'marker-' + crypto.randomBytes(6).toString('hex');
    await call('GET', '/auth/v1/' + marker);
    await sleep(2000);
    const found = [];
    for (const name of SERVICES) {
      const log = fs.readFileSync('/ctl/logs/' + name + '.log', 'utf8');
      // Shows that new lines get here, so finding nothing counts.
      if (['edge', 'kong'].includes(name)) assert(log.includes(marker), name + ' has no new lines');
      // Storage only logs errors.
      else if (name !== 'storage') assert(log.length > 0, 'the log of ' + name + ' is empty');
      found.push(...findSecrets(log).map((secret) => secret + ' in ' + name));
      if (/X-Amz-Signature=/i.test(log)) found.push('signed link in ' + name);
    }
    assert(found.length === 0, found.join(', '));
  });

const servicesStayedUp = () =>
  check('every service is still running, and none ran out of memory', async () => {
    for (const name of SERVICES) {
      const last = samples(name).at(-1);
      assert(now() - last.time < 15, name + ' stopped');
      assert(!samples(name).some(({ killed }) => killed > 0), name + ' ran out of memory');
    }
    return 'lowest free memory on the server=' + Math.round(lowest / MB) + ' MB';
  });

const saveState = (state) =>
  fs.writeFileSync(STATE, JSON.stringify({ ...state, boots: boots() }), { mode: 0o600 });

const firstPhase = async () => {
  const id = crypto.randomBytes(4).toString('hex');
  const account = (name) => ({
    email: name + '-' + id + '@example.com',
    password: crypto.randomBytes(16).toString('hex'),
  });
  const [ana, bia] = [account('ana'), account('bia')];
  for (const { email, password } of [ana, bia]) secrets.set('password of ' + email, password);

  await servicesAreUp();
  await signUpIsClosed();

  await check('anonymous access is closed', async () => {
    const { status, json } = await api('POST', '/auth/v1/signup', { key: env.ANON_KEY, body: {} });
    assert(refused(status) && status !== 429 && !json?.access_token, 'returned ' + status);
  });

  await check('edge blocks sign-in administration, even with the secret key', async () => {
    for (const path of ['/auth/v1/admin/users', '/AUTH/v1/Admin/users', '/auth/v1/%61dmin/users']) {
      const key = env.SERVICE_ROLE_KEY;
      const { status } = await api('GET', path, { key, token: key });
      assert(status === 403, path + ' returned ' + status);
    }
  });

  await check(
    'fake accounts are created on the internal network',
    async () => {
      for (const { email, password } of [ana, bia]) {
        const body = { email, password, email_confirm: true };
        const response = await internal('/auth/v1/admin/users', body);
        assert(response.ok, 'returned ' + response.status);
      }
    },
    true,
  );

  let a;
  let b;
  await check(
    'both accounts can sign in',
    async () => {
      const results = [await signIn(ana), await signIn(bia)];
      [a, b] = results.map(({ token }) => token);
      assert(a && b, 'returned ' + results.map(({ status }) => status));
    },
    true,
  );
  const userOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sub;

  await check('every migration ran, and the ones that use sign-in tables work', async () => {
    const log = fs.readFileSync('/ctl/logs/db.log', 'utf8');
    for (const name of fs.readdirSync('/ctl/db/migrations')) {
      assert(log.includes('readest-migrations: applying ' + name), name + ' did not run');
    }
    const call = async (name, body) => (await internal('/rest/v1/rpc/' + name, body)).json();
    const found = await call('gift_user_id_for_email', { p_email: ana.email });
    assert(found === userOf(a), 'migration 034 did not find the account');
    const sessions = await call('list_user_sessions', { p_user_id: userOf(a) });
    assert(sessions?.length === 1, 'migration 035 did not find the session');
  });

  await check('a wrong password is refused', async () => {
    const { status, token } = await signIn({ ...ana, password: bia.password });
    assert(status === 400 && !token, 'returned ' + status);
  });

  await check('books, reading position and notes are synced', async () => {
    const at = Date.now();
    const common = { createdAt: at, updatedAt: at };
    const body = {
      books: [
        { hash: BOOK, format: 'EPUB', title: TITLE, author: 'Ana', uploadedAt: at, ...common },
      ],
      configs: [{ bookHash: BOOK, location: PLACE, progress: [4, 10], ...common }],
      notes: [
        {
          bookHash: BOOK,
          id: 'note1',
          type: 'annotation',
          cfi: PLACE,
          text: 'text',
          note: NOTE,
          ...common,
        },
      ],
    };
    const { status } = await api('POST', '/api/sync', { token: a, body });
    assert(status === 200, 'returned ' + status);
    await checkLibrary(a);
  });

  const content = Buffer.alloc(MB, crypto.createHash('sha512').update(BOOK).digest());
  let fileKey;
  await check(
    'a file is uploaded and downloaded with links valid for 30 minutes',
    async () => {
      fileKey = await upload(a, FILE, content.length, { body: content });
      await checkFile(a, fileKey, sha256(content));
    },
    true,
  );

  await check('unsigned and changed links are refused', async () => {
    const link = await downloadLink(a, fileKey);
    const changed = link.replace(
      /(X-Amz-Signature=)(.)/,
      (_, name, c) => name + (c === '0' ? 1 : 0),
    );
    assert(changed !== link, 'the link was not changed');
    for (const path of [
      link.split('?')[0],
      changed,
      '/readest-files/',
      '/readest-files?list-type=2',
    ]) {
      const { status } = await call('GET', path);
      assert(refused(status), 'returned ' + status);
    }
  });

  const TABLES = ['books', 'book_configs', 'book_notes', 'files'];
  await check('nothing can be read without signing in', async () => {
    const fileName = 'Readest/Books/x.epub';
    const requests = [
      ['GET', '/api/sync?since=1000'],
      ['POST', '/api/sync', { books: [] }],
      ['GET', '/api/storage/list'],
      ['GET', '/api/storage/download?fileKey=' + encodeURIComponent(fileKey)],
      ['POST', '/api/storage/upload', { fileName, fileSize: 1 }],
      ['DELETE', '/api/storage/delete?fileKey=' + encodeURIComponent(fileKey)],
    ];
    // The public keys are tokens too, but they don't belong to any account.
    for (const token of [undefined, env.ANON_KEY]) {
      for (const [method, path, body] of requests) {
        const { status } = await api(method, path, { token, body });
        assert(status === 401 || status === 403, method + ' ' + path + ' returned ' + status);
      }
    }
    for (const table of TABLES) {
      const noKey = await api('GET', '/rest/v1/' + table);
      assert(noKey.status === 401, table + ' without a key returned ' + noKey.status);
      const { status, json } = await rest('GET', table + '?select=*', env.ANON_KEY);
      assert(refused(status) || (status === 200 && json?.length === 0), table + ' returned data');
    }
  });

  await check('another account cannot read the data', async () => {
    const own = await pull(b);
    assert(
      !own.books?.length && !own.configs?.length && !own.notes?.length,
      'sync returned data from another account',
    );
    for (const table of TABLES) {
      const mine = await rest('GET', table + '?select=*', a);
      assert(mine.json?.length === 1, table + ' is not visible to its own account');
      const { status, json } = await rest('GET', table + '?select=*', b);
      assert(status === 200 && json?.length === 0, table + ' returned ' + status);
    }
  });

  await check('another account cannot change the data', async () => {
    const user = userOf(a);
    const changes = {
      books: { title: 'x' },
      book_configs: { location: 'x' },
      book_notes: { note: 'x' },
    };
    for (const [table, change] of Object.entries(changes)) {
      for (const [method, body] of [['PATCH', change], ['DELETE']]) {
        const path = table + '?book_hash=eq.' + BOOK;
        const { status, json } = await rest(method, path, b, body);
        const none = status === 200 && json?.length === 0;
        assert(none || refused(status), method + ' ' + table + ' returned ' + status);
      }
    }
    const book = { user_id: user, book_hash: sha256('intruder').slice(0, 32), title: 'x' };
    const added = await rest('POST', 'books', b, book);
    assert(added.status === 403, 'adding a book returned ' + added.status);
    // Not even the account that owns a file may change its record directly.
    for (const token of [a, b]) {
      const file = { user_id: userOf(token), file_key: user + '/x', file_size: 1 };
      const record = await rest('POST', 'files', token, file);
      assert(record.status === 403, 'adding a file record returned ' + record.status);
    }
    await checkLibrary(a);
  });

  await check('another account cannot use the file', async () => {
    for (const [method, action] of [
      ['GET', 'download'],
      ['DELETE', 'delete'],
    ]) {
      const { status } = await fileApi(method, action, b, fileKey);
      assert(status === 403 || status === 404, action + ' returned ' + status);
    }
    const many = await api('POST', '/api/storage/download', {
      token: b,
      body: { fileKeys: [fileKey] },
    });
    assert(many.status === 200 && !many.json.downloadUrls[fileKey], 'the second way to download');
    const { status, json } = await api('GET', '/api/storage/list', { token: b });
    assert(status === 200 && !JSON.stringify(json).includes(userOf(a)), 'the file list');
    for (const fileName of ['../' + fileKey, '%2e%2e/' + fileKey]) {
      const body = { fileName, fileSize: 1 };
      const escaped = await api('POST', '/api/storage/upload', { token: b, body });
      assert(escaped.status === 400, 'an upload outside its folder returned ' + escaped.status);
    }
    await checkFile(a, fileKey, sha256(content));
  });

  await check('a file above 1 GB is refused', async () => {
    const body = { fileName: 'Readest/Books/large.pdf', fileSize: 2 * GB };
    const { status } = await api('POST', '/api/storage/upload', { token: a, body });
    assert(status === 403, 'returned ' + status);
  });

  await check('the app storage key only works on files', async () => {
    // Sent on stdin, so the key never shows up in the process list.
    const user = env.STORAGE_APP_ACCESS_KEY + ':' + env.STORAGE_APP_SECRET_KEY;
    const request = (method, path) =>
      execFileSync(
        'curl',
        ['--config', '-', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '-X', method].concat(
          ['--aws-sigv4', 'aws:amz:us-east-1:s3'],
          'http://storage:7070' + path,
        ),
        { input: 'user = "' + user + '"\n', encoding: 'utf8' },
      );
    const file = '/readest-files/' + fileKey.split('/').map(encodeURIComponent).join('/');
    assert(request('GET', file) === '200', 'the key cannot read a file');
    const answers = [
      ['GET', '/readest-files?list-type=2'],
      ['GET', '/readest-files?policy='],
      ['DELETE', '/readest-files?policy='],
      ['PUT', '/readest-stk-other'],
    ].map(([method, path]) => method + ' ' + path + ' returned ' + request(method, path));
    const wrong = answers.filter((answer) => !answer.endsWith(' 403'));
    assert(wrong.length === 0, wrong.join(', '));
  });

  await check('browsers receive the right settings and no secrets', async () => {
    const config = (await call('GET', '/runtime-config.js')).body.toString();
    for (const value of [PUBLIC, env.ANON_KEY]) {
      assert(config.includes(JSON.stringify(value)), 'a setting is missing');
    }
    const scripts = new Set(['/runtime-config.js']);
    const search = (path, text) => {
      const found = findSecrets(text);
      assert(found.length === 0, found.join(', ') + ' in ' + path);
    };
    for (const path of ['/', '/library', '/auth', '/reader']) {
      const { status, body } = await call('GET', path);
      assert(status < 400, path + ' returned ' + status);
      const html = body.toString();
      search(path, html);
      for (const [name] of html.matchAll(/\/_next\/static\/[\w./%()[\]~-]+\.js(?![\w.-])/g))
        scripts.add(name);
    }
    assert(scripts.size > 5, 'only found ' + scripts.size + ' scripts');
    for (const path of scripts) {
      const { status, body } = await call('GET', path);
      assert(status === 200, path + ' returned ' + status);
      search(path, body.toString());
    }
    return 'scripts=' + scripts.size;
  });

  await check('at rest, the stack uses at most 2 GB', async () => {
    await sleep(40000);
    return measure(now() - 20, now());
  });

  let large;
  await check('during a 500 MB upload, the stack uses at most 2 GB', async () => {
    const from = now();
    const stream = Readable.from(fakeData(500 * MB));
    large = await upload(a, 'Readest/Books/large/large.pdf', 500 * MB, { stream });
    const seconds = now() - from;
    await sleep(2000);
    return 'seconds=' + seconds + ' ' + measure(from, now());
  });

  await check('a deleted file can no longer be downloaded', async () => {
    const link = await downloadLink(a, large);
    const { status } = await fileApi('DELETE', 'delete', a, large);
    assert(status === 200, 'deleting returned ' + status);
    const again = await fileApi('GET', 'download', a, large);
    assert(again.status === 404, 'a new link returned ' + again.status);
    const old = await call('GET', link);
    // S3 may answer 403 for a missing file when the key can't list files.
    assert(refused(old.status), 'the old link returned ' + old.status);
  });

  await logsAreClean();
  await servicesStayedUp();
  saveState({ ana, fileKey, sha: sha256(content) });
};

const laterPhase = async () => {
  const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  secrets.set('password of ' + state.ana.email, state.ana.password);
  await servicesAreUp();

  const expected = PHASE === 2 ? ['client'] : SERVICES;
  await check('these containers were recreated: ' + expected.join(', '), async () => {
    const current = boots();
    for (const name of SERVICES) {
      const added = current[name].slice(state.boots[name].length);
      const before = state.boots[name].at(-1);
      const recreated = added.length === 1 && added[0] !== before;
      const ok = expected.includes(name) ? recreated : added.length === 0;
      assert(ok, name + ' started ' + added.length + ' times, last in ' + current[name].at(-1));
    }
  });

  let token;
  await check('the account can still sign in', async () => {
    const result = await signIn(state.ana);
    token = result.token;
    assert(token, 'returned ' + result.status);
  });
  await check('the book, reading position and note are still there', () => checkLibrary(token));
  await check('the file is still the same', () => checkFile(token, state.fileKey, state.sha));
  await check('a new file can be uploaded, downloaded and deleted', async () => {
    const content = crypto.randomBytes(MB);
    const name = 'Readest/Books/new/phase' + PHASE + '.epub';
    const fileKey = await upload(token, name, content.length, { body: content });
    await checkFile(token, fileKey, sha256(content));
    const { status } = await fileApi('DELETE', 'delete', token, fileKey);
    assert(status === 200, 'deleting returned ' + status);
  });
  await signUpIsClosed();
  await logsAreClean();
  await check('at rest, the stack uses at most 2 GB', async () => {
    await sleep(40000);
    return measure(now() - 20, now());
  });
  await servicesStayedUp();
  saveState(state);
};

if (![1, 2, 3].includes(PHASE) || (PHASE === 1) === fs.existsSync(STATE)) {
  console.log('ABORT phase 1 needs a new STK_SET, and the others need the one from phase 1');
  process.exit(2);
}
await (PHASE === 1 ? firstPhase() : laterPhase());
finish();
