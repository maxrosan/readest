// Creates one-time keys for the storage compatibility test (STO).
const crypto = require('node:crypto');
const fs = require('node:fs');

if (!fs.existsSync('/ctl/keys.json')) {
  const random = (bytes) => crypto.randomBytes(bytes).toString('hex');
  const keys = {
    rootId: random(10),
    rootSecret: random(24),
    appId: random(10),
    appSecret: random(24),
  };
  const account = {
    access: keys.appId,
    secret: keys.appSecret,
    role: 'user',
    userID: 0,
    groupID: 0,
    projectID: 0,
  };
  fs.mkdirSync('/meta/iam', { recursive: true });
  fs.mkdirSync('/meta/sidecar', { recursive: true });
  fs.writeFileSync(
    '/meta/iam/users.json',
    JSON.stringify({ accessAccounts: { [keys.appId]: account } }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    '/ctl/keys.sh',
    'export ROOT_ACCESS_KEY_ID=' +
      keys.rootId +
      '\nexport ROOT_SECRET_ACCESS_KEY=' +
      keys.rootSecret +
      '\n',
    { mode: 0o600 },
  );
  fs.writeFileSync('/ctl/keys.json', JSON.stringify(keys), { mode: 0o600 });
}
