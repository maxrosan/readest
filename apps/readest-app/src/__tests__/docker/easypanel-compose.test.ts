// @vitest-environment node
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * Guards the private Readest Cloud in docker/easypanel, which is reachable from
 * the internet. A wrong line there could open sign-ups, expose the database or
 * lose data on a deploy, and nothing on screen would show it.
 */

const REPO = resolve(process.cwd(), '../..');

/** File contents without comment lines, so a comment can't satisfy a check. */
const read = (file: string) =>
  readFileSync(resolve(REPO, file), 'utf8')
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

const compose = read('docker/easypanel/compose.yaml');
const upstream = read('docker/compose.yaml');
const nginx = read('docker/easypanel/edge/default.conf');
const example = read('docker/easypanel/.env.example');

/** A top-level section (`services:`, `volumes:`…) split into its entries. */
const entriesOf = (yaml: string, section: string) => {
  const body = yaml.match(new RegExp(`^${section}:\\n((?:(?:  .*)?\\n|  .*$)*)`, 'm'))?.[1] ?? '';
  const entries = new Map<string, string>();
  for (const part of body.split(/^(?= {2}[\w-]+:)/m)) {
    const name = part.match(/^ {2}([\w-]+):/)?.[1];
    if (name) entries.set(name, part);
  }
  return entries;
};

const services = entriesOf(compose, 'services');
const service = (name: string) => services.get(name) ?? '';
const servicesWith = (text: string) =>
  [...services]
    .filter(([, block]) => block.includes(text))
    .map(([name]) => name)
    .sort();
const imageOf = (block: string) => block.match(/^ +image: *(\S+)/m)?.[1] ?? '';

/** The body of an nginx block, found by its exact header. */
const nginxBlock = (header: string) => {
  const start = nginx.indexOf(`${header} {`);
  if (start < 0) return '';
  let depth = 0;
  for (let i = nginx.indexOf('{', start); i < nginx.length; i++) {
    if (nginx[i] === '{') depth++;
    if (nginx[i] === '}' && --depth === 0) return nginx.slice(start, i + 1);
  }
  return '';
};

describe('EasyPanel compose', () => {
  test('has every service', () => {
    expect([...services.keys()].sort()).toEqual([
      'auth',
      'backup',
      'backup-setup',
      'client',
      'db',
      'edge',
      'kong',
      'rest',
      'storage',
      'storage-setup',
    ]);
  });

  test('limits the memory of every service, up to 2 GB in total', () => {
    let total = 0;
    for (const [name, block] of services) {
      const limit = block.match(/^ {4}mem_limit: (\d+)m\n {4}memswap_limit: \1m$/m)?.[1];
      expect(limit, name).toBeDefined();
      total += Number(limit);
    }
    expect(total).toBeLessThanOrEqual(2048);
  });

  test('can run every migration before the sign-in service starts', () => {
    expect(service('db')).toMatch(/^ {6}PGOPTIONS: -c check_function_bodies=off$/m);
  });

  test('pins every external image to a version and digest', () => {
    const external = [...services].filter(([name]) => !['backup', 'client'].includes(name));
    const loose = external
      .map(([name, block]) => `${name}: ${imageOf(block)}`)
      .filter((image) => !/: [\w./-]+:(?!latest@)[\w.-]+@sha256:[0-9a-f]{64}$/.test(image));
    expect(loose).toEqual([]);
  });

  test('builds backups from pinned images and the same database version', () => {
    const images = [...read('docker/easypanel/backup/Dockerfile').matchAll(/^FROM (\S+)/gm)];
    expect(images).toHaveLength(3);
    for (const [, image] of images) expect(image).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(images[2]?.[1]).toBe(imageOf(service('db')));
    expect(imageOf(service('backup-setup'))).toBe(imageOf(service('db')));
  });

  test('only lets backups read the data', () => {
    const mounts = [...service('backup').matchAll(/^ {6}- ([\w-]+:\S+)$/gm)].map(([, m]) => m);
    expect(mounts.sort()).toEqual([
      'backup-config:/config',
      'control:/control',
      'db-config:/data/db-config:ro',
      'files-meta:/data/files-meta:ro',
      'files:/data/files:ro',
    ]);
    expect(service('backup')).toMatch(/^ {6}PGUSER: readest_backup$/m);
    expect(service('edge')).toMatch(/^ {6}- control:\/control:ro$/m);
    expect(read('docker/easypanel/backup/setup-db.sh')).toMatch(/ NOSUPERUSER /);
    const hba = read('docker/easypanel/backup/pg_hba.conf');
    expect(hba.match(/^.*replication.*$/gm)).toEqual([
      'host  replication  readest_backup  samenet  scram-sha-256',
    ]);
  });

  test('opens restored data in an isolated copy of the real services', () => {
    const copy = read('docker/easypanel/restore-app.compose.yaml');
    const copied = [...entriesOf(copy, 'services')];
    expect(copied.map(([name]) => name).sort()).toEqual(
      [...services.keys()].filter((name) => !name.startsWith('backup')).sort(),
    );
    for (const [name, block] of copied) {
      const extended = `    extends:\n      file: compose.yaml\n      service: ${name}`;
      expect(block.trimEnd()).toBe(`  ${name}:\n${extended}`);
    }
    expect(copy).not.toMatch(/readest-(db|files|control|backup)/);

    const networks = entriesOf(copy, 'networks');
    expect([...networks.keys()].sort()).toEqual(['backend', 'default']);
    for (const [, block] of networks) expect(block).toMatch(/^ {4}internal: true$/m);

    const volumes = entriesOf(copy, 'volumes');
    expect([...volumes.keys()].sort()).toEqual([
      'control',
      'db-config',
      'db-data',
      'files',
      'files-meta',
    ]);
    for (const [name, block] of volumes) {
      expect(block).toMatch(/^ {4}name: readest-restore-\$\{RESTORE_NAME:\?[^}]+\}-[\w-]+$/m);
      expect(block).toContain(`}-${name}\n`);
      // A missing volume must stop the copy, not start it with an empty one.
      if (name !== 'control') expect(block).toMatch(/^ {4}external: true$/m);
    }
  });

  test('refuses an alert address pasted twice', () => {
    expect(read('docker/easypanel/backup/backup.sh')).toContain(
      '[[ $address != *https://*https://* ]]',
    );
  });

  test('has its work folder before any space check', () => {
    // A new container has no /work, and without it the space warning is never sent.
    const script = read('docker/easypanel/backup/backup.sh');
    const created = script.indexOf('mkdir -p /work');
    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(script.indexOf('check_space() {'));
  });

  test('never restores to the real volumes', () => {
    const volumes = entriesOf(read('docker/easypanel/restore.compose.yaml'), 'volumes');
    expect(volumes.size).toBe(5);
    for (const [, block] of volumes) {
      expect(block).toMatch(/^ {4}name: readest-restore-\$\{RESTORE_NAME:\?[^}]+\}-[\w-]+$/m);
    }
  });

  test('uses the same Supabase versions as the upstream compose file', () => {
    const upstreamServices = entriesOf(upstream, 'services');
    for (const name of ['db', 'kong', 'auth']) {
      const expected = imageOf(upstreamServices.get(name) ?? '');
      expect(expected).not.toBe('');
      expect(imageOf(service(name)).split('@')[0]).toBe(expected);
    }
  });

  // After some time without requests, older versions compared a new sign-in
  // with an old time, and the first sync failed with "JWT issued at future".
  test('uses a database API with the fixed clock, newer than upstream', () => {
    const pinned = /^postgrest\/postgrest:v14\.(\d+)@sha256:[0-9a-f]{64}$/;
    const minor = imageOf(service('rest')).match(pinned)?.[1];
    expect(Number(minor)).toBeGreaterThanOrEqual(18);
  });

  test('pins the web image to a digest', () => {
    expect(imageOf(service('client'))).toMatch(/^ghcr\.io\/[\w-]+\/readest@sha256:[0-9a-f]{64}$/);
  });

  test('keeps data in volumes with fixed names', () => {
    const names = [...entriesOf(compose, 'volumes').values()].map(
      (block) => block.match(/^ {4}name: *(\S+)/m)?.[1],
    );
    expect(names.sort()).toEqual([
      'readest-backup-config',
      'readest-control',
      'readest-db-config',
      'readest-db-data',
      'readest-files',
      'readest-files-meta',
    ]);
    expect(service('db')).toMatch(/- db-data:\/var\/lib\/postgresql\/data$/m);
    expect(service('db')).toMatch(/- db-config:\/etc\/postgresql-custom$/m);
    expect(service('storage')).toMatch(/- files:\/data$/m);
    expect(service('storage')).toMatch(/- files-meta:\/meta$/m);
  });

  test('publishes no ports', () => {
    expect(compose).not.toMatch(/^ +ports:/m);
    expect(compose).not.toMatch(/network_mode: *["']?host/);
  });

  test('sets no container names', () => {
    expect(compose).not.toMatch(/container_name:/);
  });

  test('gives no service control of the server', () => {
    expect(services.size).toBeGreaterThan(0);
    expect(compose).not.toMatch(/docker\.sock|privileged: *true|pid: *["']?host/);
  });

  test('keeps internal services off networks with internet access', () => {
    const backend = entriesOf(compose, 'networks').get('backend') ?? '';
    expect(backend).toMatch(/^ {4}internal: true$/m);
    const internal = ['db', 'kong', 'auth', 'rest', 'storage', 'storage-setup', 'backup-setup'];
    for (const name of internal) {
      expect(service(name), name).toMatch(/^ {4}networks: \[backend\]$/m);
    }
  });

  test('closes sign-up and anonymous access, with no way to override it', () => {
    expect(service('auth')).toMatch(/^ +GOTRUE_DISABLE_SIGNUP: "true"$/m);
    expect(service('auth')).toMatch(/^ +GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED: "false"$/m);
  });

  test('keeps email sign-in on', () => {
    expect(service('auth')).toMatch(/^ +GOTRUE_EXTERNAL_EMAIL_ENABLED: "true"$/m);
  });

  test('gives each secret only to the services that need it', () => {
    expect(servicesWith('${STORAGE_ROOT_SECRET_KEY')).toEqual(['storage', 'storage-setup']);
    expect(servicesWith('${STORAGE_APP_SECRET_KEY')).toEqual(['client', 'storage']);
    expect(servicesWith('${SERVICE_ROLE_KEY')).toEqual(['client', 'kong']);
    expect(servicesWith('${POSTGRES_PASSWORD')).toEqual(['auth', 'backup-setup', 'db', 'rest']);
    expect(servicesWith('${BACKUP_DB_PASSWORD')).toEqual(['backup', 'backup-setup']);
    expect(servicesWith('${RESTIC_PASSWORD')).toEqual(['backup']);
    expect(servicesWith('${JWT_SECRET')).toEqual(['auth', 'db', 'rest']);
  });

  test('refuses to start while a setting is empty', () => {
    const variables = [...compose.matchAll(/(?<!\$)\$\{([^}]+)\}/g)].map(([, name]) => name!);
    expect(variables.length).toBeGreaterThan(0);
    expect(variables.filter((name) => !/^[A-Z_]+:\?/.test(name))).toEqual([]);
  });

  test('uses one public address, and internal ones between services', () => {
    const client = service('client');
    for (const name of ['SUPABASE_PUBLIC_URL', 'API_BASE_URL', 'S3_PUBLIC_ENDPOINT']) {
      expect(client, name).toMatch(new RegExp(`^ +${name}: \\$\\{PUBLIC_URL:\\?`, 'm'));
    }
    for (const name of ['API_EXTERNAL_URL', 'GOTRUE_SITE_URL']) {
      expect(service('auth'), name).toMatch(new RegExp(`^ +${name}: \\$\\{PUBLIC_URL:\\?`, 'm'));
    }
    expect(client).toMatch(/^ +SUPABASE_URL: http:\/\/kong:8000$/m);
    expect(client).toMatch(/^ +S3_ENDPOINT: http:\/\/storage:7070$/m);
    expect(client).toMatch(/^ +OBJECT_STORAGE_TYPE: s3$/m);
  });

  test('keeps the server away from private addresses and caps each file at 1 GB', () => {
    expect(service('client')).toMatch(/^ +READEST_TRUSTED_PRIVATE_HOSTS: ""$/m);
    expect(service('client')).toMatch(/^ +STORAGE_FIXED_QUOTA: "1073741824"$/m);
  });
});

describe('EasyPanel storage', () => {
  test('lets the app key read, write and delete files in its own bucket only', () => {
    const setup = read('docker/easypanel/storage/setup.sh');
    const policy = JSON.parse(setup.match(/<<POLICY\n([\s\S]*?)\nPOLICY/)?.[1] ?? '{}');
    expect(policy.Statement).toEqual([
      {
        Effect: 'Allow',
        Principal: { AWS: ['$STORAGE_APP_ACCESS_KEY'] },
        Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        Resource: ['arn:aws:s3:::readest-files/*'],
      },
    ]);
  });

  test('gives the app account no admin role and flushes files to disk', () => {
    const start = read('docker/easypanel/storage/start.sh');
    expect(start).toContain('"role":"user"');
    expect(start).not.toMatch(/"role":"(admin|userplus)"/);
    expect(start).toMatch(/--sidecar \/meta\/sidecar/);
    expect(start).toMatch(/--fsync/);
  });
});

describe('EasyPanel edge routes', () => {
  test('pauses every public route during a backup, but not the request count', () => {
    const [count, site] = nginx.split(/^server \{$/m).slice(1);
    expect(count).toMatch(/^ {4}listen 8080;$/m);
    expect(count).toContain('stub_status;');
    expect(count).not.toContain('proxy_pass');
    expect(site).toMatch(/^ {4}listen 80;$/m);
    expect(site).toMatch(/^ {4}if \(-f \/control\/paused\) \{\s+return 503;\s+\}$/m);
  });

  const files = nginxBlock('location ^~ /readest-files/');

  test('blocks sign-in administration before the other sign-in routes', () => {
    const header = 'location ~* ^/auth/v1/admin(/|$)';
    expect(nginxBlock(header)).toMatch(/return 403;/);
    const regexRoutes = [...nginx.matchAll(/location ~\*? [^{]+(?= \{)/g)].map(([route]) => route);
    expect(regexRoutes[0]).toBe(header);
  });

  test('sends each public route to its service', () => {
    expect(nginxBlock('location /auth/v1/')).toMatch(/proxy_pass http:\/\/\$kong;/);
    expect(nginxBlock('location /rest/v1/')).toMatch(/proxy_pass http:\/\/\$kong;/);
    expect(nginxBlock('location /')).toMatch(/proxy_pass http:\/\/\$client;/);
    expect(files).toMatch(/proxy_pass http:\/\/\$storage;/);
  });

  test('serves the backup pages as they are, without the app or an email address', () => {
    expect(service('edge')).toContain('- ./edge/pages:/pages:ro');
    for (const [route, file] of [
      ['/backup-info', 'backup-info.html'],
      ['/backup-info/privacy', 'backup-privacy.html'],
    ]) {
      const block = nginxBlock(`location = ${route}`);
      expect(block).toContain(`alias /pages/${file};`);
      expect(block).not.toContain('proxy_pass');
      const page = read(`docker/easypanel/edge/pages/${file}`);
      expect(page).toContain('<html lang="pt-BR">');
      expect(page).not.toMatch(/<script|https?:|@/);
    }
    expect(read('docker/easypanel/edge/pages/backup-privacy.html')).toContain('drive.file');
  });

  test('blocks requests for the bucket itself', () => {
    expect(nginxBlock('location = /readest-files')).toMatch(/return 403;/);
    expect(nginxBlock('location = /readest-files/')).toMatch(/return 403;/);
  });

  test('allows only downloads and uploads on files', () => {
    expect(files).toMatch(/limit_except GET PUT \{\s*deny all;\s*\}/);
  });

  test('keeps the signed Host and path', () => {
    expect(files).toMatch(/proxy_set_header Host \$http_host;/);
    expect(files).not.toMatch(/rewrite /);
    // A path after the address would replace the signed one.
    expect(files).not.toMatch(/proxy_pass http:\/\/[^;/]+\/[^;]*;/);
  });

  test('streams files without buffering or a size limit', () => {
    expect(files).toMatch(/proxy_request_buffering off;/);
    expect(files).toMatch(/proxy_buffering off;/);
    expect(files).toMatch(/client_max_body_size 0;/);
  });

  test('caps app requests, which the image would hold in memory up to 1 GB', () => {
    // Set once in `server`, so it covers every route but files.
    expect([...nginx.matchAll(/client_max_body_size [^;]+;/g)].map(([line]) => line)).toEqual([
      'client_max_body_size 40m;',
      'client_max_body_size 0;',
    ]);
    expect(files).toContain('client_max_body_size 0;');
  });

  test('never lets another site read a file', () => {
    const hidden = [...files.matchAll(/proxy_hide_header (\S+);/g)].map(([, name]) => name);
    expect(hidden.sort()).toEqual([
      'Access-Control-Allow-Credentials',
      'Access-Control-Allow-Headers',
      'Access-Control-Allow-Methods',
      'Access-Control-Allow-Origin',
      'Access-Control-Expose-Headers',
      'Access-Control-Max-Age',
    ]);
    expect(files).not.toMatch(/add_header Access-Control/);
  });

  test('never logs query strings, which can hold signatures and tokens', () => {
    const format = nginx.match(/log_format no_query ([^;]+);/)?.[1] ?? '';
    expect(format).toContain('$uri');
    expect(format).not.toMatch(/\$(request|request_uri|args|query_string|http_referer|arg_\w+)\b/);
    // Set in `server`: at the http level, the image's own log stays on too.
    const server = nginx.slice(nginx.indexOf('listen 80;'));
    expect([...nginx.matchAll(/access_log [^;]+;/g)].map(([line]) => line)).toEqual([
      'access_log off;',
      'access_log /dev/stdout no_query;',
    ]);
    expect(server).toContain('access_log /dev/stdout no_query;');
    // Error messages always include the full request line.
    expect([...nginx.matchAll(/error_log [^;]+;/g)].map(([line]) => line)).toEqual([
      'error_log /dev/null emerg;',
    ]);
    expect(server).toContain('error_log /dev/null emerg;');
  });

  test('limits sign-in attempts and routes that fetch other sites', () => {
    expect(nginx).toMatch(/limit_req_zone \$binary_remote_addr zone=login:/);
    expect(nginx).toMatch(/limit_req_zone \$binary_remote_addr zone=fetch:/);
    expect(
      nginxBlock('location ~* ^/auth/v1/(token|signup|otp|magiclink|recover|resend|verify)/?$'),
    ).toMatch(/limit_req zone=login /);
    expect(
      nginxBlock('location ~* ^/api/(opds/proxy|send/fetch-url|bookorbit|grimmory|kosync)(/|$)'),
    ).toMatch(/limit_req zone=fetch /);
    // Without this, every visitor would share EasyPanel's address and limit.
    expect(nginx).toMatch(/real_ip_header X-Forwarded-For;/);
    expect(nginx).toMatch(/real_ip_recursive on;/);
  });
});

describe('EasyPanel example settings', () => {
  const values = new Map(
    [...example.matchAll(/^([A-Z_]+)=(.*)$/gm)].map(([, name, value]) => [name!, value!.trim()]),
  );

  test('lists exactly the settings the compose file needs', () => {
    const used = [...compose.matchAll(/(?<!\$)\$\{([A-Z_]+)/g)].map(([, name]) => name!);
    expect([...values.keys()].sort()).toEqual([...new Set(used)].sort());
  });

  test('has no usable secrets', () => {
    expect(values.size).toBeGreaterThan(0);
    const filled = [...values].filter(
      ([name, value]) => /PASSWORD|SECRET|KEY/.test(name) && value !== '',
    );
    expect(filled.map(([name]) => name)).toEqual([]);
  });

  test('keeps the real settings out of Git', () => {
    expect(read('.gitignore').split('\n')).toContain('docker/easypanel/.env');
  });
});

describe('EasyPanel stack test', () => {
  const stack = read('docker/easypanel/tests/stack.compose.yaml');

  test('downloads the same database scripts as this repo', () => {
    const prepare = read('docker/easypanel/tests/stack-prepare.cjs');
    const list = prepare.match(/MIGRATIONS = \[([^\]]*)\]/)?.[1] ?? '';
    const migrations = [...list.matchAll(/'([^']+)'/g)].map(([, name]) => `${name}.sql`);
    const folder = resolve(REPO, 'docker/volumes/db');
    expect(migrations).toEqual(readdirSync(resolve(folder, 'migrations')).sort());

    const hash = createHash('sha256');
    const files = ['apply-migrations.sh', 'init/schema.sql', 'jwt.sql', 'roles.sql'];
    for (const file of [...files, ...migrations.map((name) => `migrations/${name}`)]) {
      hash.update(readFileSync(resolve(folder, file)));
    }
    expect(prepare.match(/SHA256 = '([0-9a-f]{64})'/)?.[1]).toBe(hash.digest('hex'));
  });

  test('replaces every real volume', () => {
    const names = (yaml: string) => [...entriesOf(yaml, 'volumes').keys()];
    expect(names(stack)).toEqual(expect.arrayContaining(names(compose)));
    for (const [, block] of entriesOf(stack, 'volumes')) {
      // Not used there
      if (block.includes('!reset null')) continue;
      expect(block).toMatch(/^ {4}name: readest-stk-\$\{STK_(SET|DATA):\?\}-[\w-]+$/m);
    }
  });

  test('uses the real memory limits', () => {
    for (const [name, block] of entriesOf(stack, 'services')) {
      if (block.includes('!reset null')) continue;
      if (services.has(name)) expect(block, name).not.toContain('mem_limit');
      else expect(block, name).toMatch(/^ {4}mem_limit: (\d+m)\n {4}memswap_limit: \1$/m);
    }
  });
});
