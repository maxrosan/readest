// Storage compatibility test (STO). It runs in the tester container; see
// openspec/changes/host-readest-cloud/design.md.
// PHASE=1 tests the storage. PHASE=2 runs after every container is recreated.
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';

const env = process.env;
const require = createRequire(env.STO_MODULES || import.meta.url);
const s3 = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const PUBLIC = env.PUBLIC_URL || 'http://edge';
const STORAGE = env.STORAGE_URL || 'http://storage:7070';
const RESTORED = env.RESTORED_URL || 'http://restored:7070';
const CTL = env.CTL_DIR || '/ctl';
const BUCKET = 'readest-files';
const OTHER = 'readest-other';
const PREFIX = 'sto-test/';
const MB = 1024 * 1024;
const GB = 1024 * MB;
const BIG = Number(env.BIG_MB || 500) * MB;

const keys = JSON.parse(fs.readFileSync(CTL + '/keys.json', 'utf8'));
const client = (endpoint, id, secret) =>
  new s3.S3Client({
    forcePathStyle: true,
    region: 'us-east-1',
    endpoint,
    credentials: { accessKeyId: id, secretAccessKey: secret },
  });
const root = client(STORAGE, keys.rootId, keys.rootSecret);
const app = client(STORAGE, keys.appId, keys.appSecret);
const signer = client(PUBLIC, keys.appId, keys.appSecret);

// Same options as apps/readest-app/src/utils/s3.ts.
const signGet = (Key, expiresIn = 1800) =>
  getSignedUrl(signer, new s3.GetObjectCommand({ Bucket: BUCKET, Key }), { expiresIn });
const signPut = (Key, ContentLength, expiresIn = 1800) =>
  getSignedUrl(signer, new s3.PutObjectCommand({ Bucket: BUCKET, Key, ContentLength }), {
    expiresIn,
    signableHeaders: new Set(['content-length']),
  });

const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const refused = (status) => status >= 400 && status < 500;

// `via` connects to another host but keeps the signed Host header. `hold` sends
// only the start of the body, so the answer can't depend on the rest. `path` is
// sent as it is, while a URL would be cleaned up first.
const call = (method, url, { via = url, headers = {}, body, stream, hold, path } = {}) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const host = new URL(via);
    const req = http.request(
      {
        host: host.hostname,
        port: host.port || 80,
        method,
        path: path ?? target.pathname + target.search,
        headers: { host: target.host, ...headers },
      },
      (res) => {
        const hash = crypto.createHash('sha256');
        const head = [];
        let size = 0;
        res.on('data', (chunk) => {
          hash.update(chunk);
          if (size < 4096) head.push(chunk);
          size += chunk.length;
        });
        res.on('error', reject);
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            size,
            sha: hash.digest('hex'),
            body: Buffer.concat(head),
          });
          if (hold) req.destroy();
        });
      },
    );
    req.setTimeout(hold ? 15000 : 600000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (hold) req.write(hold);
    else if (stream) stream.pipe(req);
    else req.end(body);
  });
const put = (url, body, options = {}) =>
  call('PUT', url, { ...options, body, headers: { 'content-length': body.length } });

// Repeatable data that never needs to fit in memory or on the tester's disk.
function* fakeData(size) {
  const cipher = crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32, 7), Buffer.alloc(16));
  for (let left = size; left > 0; left -= MB) yield cipher.update(Buffer.alloc(Math.min(MB, left)));
}

const errorStatus = async (promise) => {
  try {
    await promise;
    return 200;
  } catch (error) {
    return error.$metadata?.httpStatusCode ?? 0;
  }
};
const readObject = async (from, Key) => {
  const result = await from.send(new s3.GetObjectCommand({ Bucket: BUCKET, Key }));
  const hash = crypto.createHash('sha256');
  for await (const chunk of result.Body) hash.update(chunk);
  return { sha: hash.digest('hex'), type: result.ContentType, metadata: result.Metadata };
};

// The only function that deletes anything.
const removeTestObject = async (from, Bucket, Key) => {
  if (!Key.startsWith(PREFIX) || Key.length === PREFIX.length) {
    throw new Error('refusing to delete a name outside ' + PREFIX);
  }
  await from.send(new s3.DeleteObjectCommand({ Bucket, Key }));
};

// Protects the other services on the server.
const guard = () => {
  if (env.STO_LOCAL === '1') return;
  const line = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/);
  const memory = Number(line[1]) * 1024;
  const disk = fs.statfsSync(CTL);
  const free = disk.bavail * disk.bsize;
  if (memory < 2 * GB || free < 20 * GB) {
    console.log('ABORT memory or disk below the safety limit');
    process.exit(3);
  }
};

let failed = 0;
let passed = 0;
const check = async (name, run, stop = false) => {
  guard();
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
const finish = () => {
  console.log('RESULT phase=' + (env.PHASE || '1') + ' passed=' + passed + ' failed=' + failed);
  process.exit(failed ? 1 : 0);
};

const waitFor = async (url) => {
  for (let i = 0; i < 60; i += 1) {
    try {
      return await call('GET', url + '/');
    } catch {
      await sleep(1000);
    }
  }
  throw new Error(url + ' did not start');
};

const epub = crypto.createHash('sha512').update('fake epub').digest();
const small = Buffer.alloc(MB, epub);
const book = PREFIX + 'hash/book.epub';
const big = PREFIX + 'hash/large.pdf';
const named = PREFIX + 'Memórias & Crônicas – edição 1.epub';
const statePath = CTL + '/state.json';

const unsignedAccess = async () => {
  const urls = [
    PUBLIC + '/' + BUCKET + '/' + book,
    PUBLIC + '/' + BUCKET + '/',
    PUBLIC + '/' + BUCKET + '?list-type=2',
    STORAGE + '/' + BUCKET + '/' + book,
    STORAGE + '/' + BUCKET + '?list-type=2',
    STORAGE + '/',
  ];
  for (const url of urls) {
    const { status } = await call('GET', url);
    assert(refused(status), 'unsigned request returned ' + status + ': ' + url);
  }
};

const setup = async () => {
  for (const Bucket of [BUCKET, OTHER]) {
    const status = await errorStatus(root.send(new s3.CreateBucketCommand({ Bucket })));
    assert(status === 200 || status === 409, 'could not create ' + Bucket + ': ' + status);
  }
  const Policy = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { AWS: [keys.appId] },
        Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        Resource: ['arn:aws:s3:::' + BUCKET + '/*'],
      },
    ],
  });
  await root.send(new s3.PutBucketPolicyCommand({ Bucket: BUCKET, Policy }));
  await root.send(
    new s3.PutObjectCommand({ Bucket: OTHER, Key: PREFIX + 'private.txt', Body: 'private' }),
  );
};

const otherBucketDenied = async (from) => {
  const Key = PREFIX + 'private.txt';
  const attempts = [
    ['read', new s3.GetObjectCommand({ Bucket: OTHER, Key })],
    ['write', new s3.PutObjectCommand({ Bucket: OTHER, Key, Body: 'changed' })],
    ['delete', new s3.DeleteObjectCommand({ Bucket: OTHER, Key })],
    ['list', new s3.ListObjectsV2Command({ Bucket: OTHER })],
    [
      'copy',
      new s3.CopyObjectCommand({
        Bucket: BUCKET,
        Key: PREFIX + 'stolen.txt',
        CopySource: OTHER + '/' + Key,
      }),
    ],
    ['policy', new s3.DeleteBucketPolicyCommand({ Bucket: BUCKET })],
  ];
  for (const [name, command] of attempts) {
    const status = await errorStatus(from.send(command));
    assert(status === 403, name + ' returned ' + status + ' instead of 403');
  }
};

const cleanLogs = async () => {
  const log = fs.readFileSync(CTL + '/edge.log', 'utf8');
  assert(log.includes('PUT /readest-files/'), 'the edge log is missing requests');
  assert(!/X-Amz-/i.test(log), 'the edge log has signed URLs');
};

const edgeRules = async () => {
  await check('edge configuration is valid', async () => {
    const log = fs.readFileSync(CTL + '/edge.log', 'utf8');
    assert(log.includes('test is successful'), 'nginx -t failed');
  });

  await check('edge blocks sign-in administration', async () => {
    const paths = [
      '/auth/v1/admin',
      '/auth/v1/admin/users',
      '/AUTH/v1/Admin/users',
      '/auth/v1/%61dmin/users',
      '//auth//v1/admin/users',
      '/auth/v1/x/../admin/users',
    ];
    for (const path of paths) {
      const { status } = await call('GET', PUBLIC, { path });
      assert(status === 403, path + ' returned ' + status);
    }
    // The stand-in app answers 404, so a 404 shows the request went through.
    for (const path of ['/auth/v1/health', '/rest/v1/books', '/library']) {
      const { status } = await call('GET', PUBLIC, { path });
      assert(status === 404, path + ' returned ' + status);
    }
  });

  await check('edge refuses app requests over 40 MB', async () => {
    const send = (size) =>
      call('POST', PUBLIC + '/api/sync', {
        headers: { 'content-length': size },
        hold: Buffer.alloc(1024),
      });
    const large = await send(40 * MB + 1);
    assert(large.status === 413, 'returned ' + large.status);
  });

  await check('edge limits sign-in attempts for each visitor', async () => {
    const attempt = async (visitor) =>
      (await call('POST', PUBLIC + '/auth/v1/token', { headers: { 'x-forwarded-for': visitor } }))
        .status;
    const statuses = [];
    for (let i = 0; i < 40; i += 1) statuses.push(await attempt('203.0.113.1'));
    assert(statuses[0] === 404, 'the first attempt returned ' + statuses[0]);
    assert(statuses.includes(429), 'no attempt was limited');
    const other = await attempt('203.0.113.2');
    assert(other === 404, 'another visitor got ' + other);
    return 'limited=' + statuses.filter((status) => status === 429).length + ' of 40';
  });
};

const phase1 = async () => {
  await check('cleanup refuses names outside the test prefix', async () => {
    for (const name of ['book.epub', PREFIX, 'other/' + PREFIX + 'x', '']) {
      let blocked = false;
      const fake = { send: async () => {} };
      await removeTestObject(fake, BUCKET, name).catch(() => {
        blocked = true;
      });
      assert(blocked, 'cleanup accepted "' + name + '"');
    }
  });
  await check('unsigned access is refused', unsignedAccess, true);
  await check('buckets and limited key are ready', setup, true);

  await check('signed upload and download', async () => {
    const up = await put(await signPut(book, small.length), small);
    assert(up.status === 200, 'upload returned ' + up.status + ' ' + up.body);
    const down = await call('GET', await signGet(book));
    assert(down.status === 200, 'download returned ' + down.status);
    assert(down.sha === sha256(small), 'SHA-256 differs');
  });

  await check('unsigned access to a stored file is refused', unsignedAccess);

  await check('expired links are refused', async () => {
    const getUrl = await signGet(book, 1);
    const putUrl = await signPut(book, 4, 1);
    await sleep(3000);
    for (const via of [PUBLIC, STORAGE]) {
      const down = await call('GET', getUrl, { via });
      const up = await put(putUrl, Buffer.from('late'), { via });
      assert(down.status === 403, 'expired download returned ' + down.status);
      assert(refused(up.status), 'expired upload returned ' + up.status);
    }
  });

  await check('changed links are refused', async () => {
    const getUrl = await signGet(book);
    const badSignature = getUrl.replace(/(X-Amz-Signature=)(.)/, (_, name, first) =>
      name + (first === '0' ? '1' : '0'),
    );
    const otherFile = getUrl.replace('book.epub', 'other.epub');
    assert(badSignature !== getUrl && otherFile !== getUrl, 'the links were not changed');
    for (const via of [PUBLIC, STORAGE]) {
      for (const url of [badSignature, otherFile]) {
        const { status } = await call('GET', url, { via });
        assert(status === 403, 'changed link returned ' + status);
      }
    }
  });

  await check('download links cannot write or delete', async () => {
    const url = await signGet(book);
    for (const via of [PUBLIC, STORAGE]) {
      const write = await put(url, Buffer.from('changed'), { via });
      const remove = await call('DELETE', url, { via });
      assert(refused(write.status), 'write returned ' + write.status);
      assert(refused(remove.status), 'delete returned ' + remove.status);
    }
    assert((await readObject(app, book)).sha === sha256(small), 'the file changed');
  });

  await check('uploads with another size are refused', async () => {
    const Key = PREFIX + 'wrong-size.epub';
    const url = await signPut(Key, MB);
    const notStored = async () => {
      const stored = await errorStatus(root.send(new s3.HeadObjectCommand({ Bucket: BUCKET, Key })));
      assert(stored === 404, 'the file was stored: ' + stored);
    };
    // The storage itself must refuse the size before it gets the whole body. Its
    // HTTP server reads the first 8 KB before it handles a request.
    const early = await call('PUT', url, {
      via: STORAGE,
      headers: { 'content-length': 2 * MB },
      hold: Buffer.alloc(64 * 1024, 1),
    });
    assert(refused(early.status), 'the storage returned ' + early.status);
    await notStored();
    const answers = [];
    for (const via of [PUBLIC, STORAGE]) {
      let status = 0;
      try {
        status = (await put(url, Buffer.alloc(2 * MB, 1), { via })).status;
      } catch (error) {
        if (!['ECONNRESET', 'EPIPE'].includes(error.code)) throw error;
      }
      // The storage closes the connection once it refuses the upload. A client
      // still sending sees a reset (0), which edge turns into a 502.
      const closed = via === PUBLIC ? status === 502 : status === 0;
      assert(refused(status) || closed, 'upload returned ' + status);
      await notStored();
      answers.push(status);
    }
    return 'storage=' + early.status + ' edge=' + answers[0] + ' direct=' + answers[1];
  });

  let bigSha = '';
  await check('large file keeps its content', async () => {
    const hash = crypto.createHash('sha256');
    for (const chunk of fakeData(BIG)) hash.update(chunk);
    bigSha = hash.digest('hex');
    const started = Date.now();
    const up = await call('PUT', await signPut(big, BIG), {
      headers: { 'content-length': BIG },
      stream: Readable.from(fakeData(BIG), { objectMode: false }),
    });
    assert(up.status === 200, 'upload returned ' + up.status + ' ' + up.body);
    const down = await call('GET', await signGet(big));
    assert(down.status === 200 && down.size === BIG, 'download is incomplete: ' + down.size);
    assert(down.sha === bigSha, 'SHA-256 differs');
    return BIG / MB + ' MB in ' + Math.round((Date.now() - started) / 1000) + ' s';
  });

  await check('partial download', async () => {
    const part = await call('GET', await signGet(big), { headers: { range: 'bytes=500-999' } });
    const expected = fakeData(BIG).next().value.subarray(500, 1000);
    assert(part.status === 206, 'returned ' + part.status);
    assert(part.headers['content-range'] === 'bytes 500-999/' + BIG, 'wrong Content-Range');
    assert(part.size === 500 && part.body.equals(expected), 'wrong bytes');
  });

  await check('head, copy, delete and special names', async () => {
    const up = await put(await signPut(named, small.length), small);
    assert(up.status === 200, 'upload returned ' + up.status + ' ' + up.body);
    const down = await call('GET', await signGet(named));
    assert(down.status === 200 && down.sha === sha256(small), 'download differs');
    const head = await app.send(new s3.HeadObjectCommand({ Bucket: BUCKET, Key: named }));
    assert(head.ContentLength === small.length, 'HeadObject returned another size');
    const copy = PREFIX + 'cópia & teste.epub';
    const CopySource = BUCKET + '/' + named.split('/').map(encodeURIComponent).join('/');
    await app.send(new s3.CopyObjectCommand({ Bucket: BUCKET, Key: copy, CopySource }));
    assert((await readObject(app, copy)).sha === sha256(small), 'the copy differs');
    for (const Key of [named, copy]) {
      await removeTestObject(app, BUCKET, Key);
      const left = await errorStatus(root.send(new s3.HeadObjectCommand({ Bucket: BUCKET, Key })));
      assert(left === 404, 'the file still exists: ' + left);
    }
  });

  await check('the app key only reaches its bucket', () => otherBucketDenied(app));

  await check('other sites are not allowed', async () => {
    const headers = { origin: 'https://other.example' };
    const down = await call('GET', await signGet(book), { headers });
    const preflight = await call('OPTIONS', await signPut(book, 4), {
      headers: { ...headers, 'access-control-request-method': 'PUT' },
    });
    assert(down.status === 200, 'the signed download returned ' + down.status);
    for (const { headers: h } of [down, preflight]) {
      assert(!h['access-control-allow-origin'], 'another site is allowed');
    }
  });

  await check('administration is not available', async () => {
    for (const path of ['/create-user', '/list-users', '/list-buckets', '/delete-user']) {
      for (const base of [PUBLIC, STORAGE]) {
        const { status } = await call('PATCH', base + path);
        assert(refused(status), base + path + ' returned ' + status);
      }
    }
  });

  const meta = PREFIX + 'metadata.epub';
  await check('a backup restores files, metadata and access', async () => {
    await app.send(
      new s3.PutObjectCommand({
        Bucket: BUCKET,
        Key: meta,
        Body: small,
        ContentType: 'application/epub+zip',
        Metadata: { test: 'restored' },
      }),
    );
    // cpSync does not copy extended attributes, so a pass shows they aren't needed.
    for (const name of ['data', 'meta']) {
      const target = '/copy-' + name;
      assert(fs.readdirSync(target).length === 0, target + ' is not empty');
      fs.cpSync('/' + name, target, { recursive: true });
    }
    fs.writeFileSync(CTL + '/restored', 'ready');
    await waitFor(RESTORED);
    const restored = client(RESTORED, keys.appId, keys.appSecret);
    const object = await readObject(restored, meta);
    assert(object.sha === sha256(small), 'the restored file differs');
    assert(object.type === 'application/epub+zip', 'Content-Type was lost: ' + object.type);
    assert(object.metadata?.test === 'restored', 'metadata was lost');
    assert((await readObject(restored, big)).sha === bigSha, 'the large file differs');
    await otherBucketDenied(restored);
    const Key = PREFIX + 'after-restore.epub';
    await restored.send(new s3.PutObjectCommand({ Bucket: BUCKET, Key, Body: small }));
    assert((await readObject(restored, Key)).sha === sha256(small), 'the new file differs');
    await removeTestObject(restored, BUCKET, Key);
    const original = await errorStatus(app.send(new s3.HeadObjectCommand({ Bucket: BUCKET, Key })));
    assert(original === 403 || original === 404, 'the original storage changed');
  });

  await edgeRules();
  await check('edge logs have no signed URLs', cleanLogs);

  fs.writeFileSync(
    statePath,
    JSON.stringify({
      boots: fs.readFileSync(CTL + '/boots', 'utf8').trim().split('\n'),
      objects: [
        [book, sha256(small)],
        [big, bigSha],
        [meta, sha256(small)],
      ],
    }),
  );
};

const phase2 = async () => {
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  await check('the storage container was recreated', async () => {
    const boots = fs.readFileSync(CTL + '/boots', 'utf8').trim().split('\n');
    assert(!state.boots.includes(boots.at(-1)), 'it is still the same container');
  });
  await check('files are unchanged', async () => {
    for (const [Key, sha] of state.objects) {
      const down = await call('GET', await signGet(Key));
      assert(down.status === 200 && down.sha === sha, Key + ' differs: ' + down.status);
    }
  });
  await check('metadata is unchanged', async () => {
    const object = await readObject(app, PREFIX + 'metadata.epub');
    assert(object.type === 'application/epub+zip', 'Content-Type was lost');
    assert(object.metadata?.test === 'restored', 'metadata was lost');
  });
  await check('unsigned access is still refused', unsignedAccess);
  await check('the app key is still limited', () => otherBucketDenied(app));
  await check('test files are removed', async () => {
    for (const [Key] of state.objects) await removeTestObject(app, BUCKET, Key);
    await removeTestObject(root, OTHER, PREFIX + 'private.txt');
    for (const Bucket of [BUCKET, OTHER]) {
      const list = await root.send(new s3.ListObjectsV2Command({ Bucket, Prefix: PREFIX }));
      assert(!list.KeyCount, Bucket + ' still has test files');
    }
  });
};

const report = () => {
  if (env.STO_LOCAL === '1') return;
  const samples = fs.readFileSync(CTL + '/memory', 'utf8').trim().split('\n').map(Number);
  console.log('INFO storage peak memory MB=' + Math.round(Math.max(...samples) / MB));
  const xattrs = execSync('getfattr -R -d -m - /data 2>/dev/null | grep -c "^# file" || true');
  console.log('INFO files with xattrs=' + xattrs.toString().trim());
  for (const dir of ['/data', '/meta']) {
    console.log('INFO ' + dir + '=' + fs.readdirSync(dir).join(','));
  }
};

guard();
await waitFor(STORAGE);
await waitFor(PUBLIC);
if (env.PHASE === '2') await phase2();
else await phase1();
report();
finish();
