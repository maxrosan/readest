// Prints the settings for an Android app that only uses a private server:
//   node scripts/private-android-env.mjs https://books.example >> "$GITHUB_ENV"
// They come from the public settings the server already sends to browsers.
import { pathToFileURL } from 'node:url';

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/**
 * @param {string} source the server's /runtime-config.js
 * @param {string} site the server's address, without a slash at the end
 * @returns {Record<string, string>}
 */
export const buildEnv = (source, site) => {
  const config = JSON.parse(source.match(/__READEST_RUNTIME_CONFIG\s*=\s*(\{[^{}]*\})/)?.[1] ?? '{}');
  for (const name of ['supabaseUrl', 'apiBaseUrl']) {
    check(config[name] === site, `${name} is not ${site}`);
  }
  check(config.selfHosted === true, 'selfHosted is not on');
  // Anyone can download the app, so it must never have another key.
  const payload = String(config.supabaseAnonKey).split('.')[1] ?? '';
  const { role } = JSON.parse(Buffer.from(payload, 'base64url').toString() || '{}');
  check(role === 'anon', 'the key is not the public key');

  return {
    NEXT_PUBLIC_SUPABASE_URL: site,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: config.supabaseAnonKey,
    NEXT_PUBLIC_API_BASE_URL: site,
    NEXT_PUBLIC_NODE_BASE_URL: site,
    NEXT_PUBLIC_OBJECT_STORAGE_TYPE: String(config.objectStorageType),
    NEXT_PUBLIC_SELF_HOSTED: 'true',
    NEXT_PUBLIC_STORAGE_FIXED_QUOTA: String(config.storageFixedQuota ?? 0),
    NEXT_PUBLIC_TRANSLATION_FIXED_QUOTA: String(config.translationFixedQuota ?? 0),
    // Official updates have another signature, so Android would refuse them.
    NEXT_PUBLIC_DISABLE_UPDATER: '1',
    // Empty, so the app never starts Readest's usage statistics.
    NEXT_PUBLIC_DEFAULT_POSTHOG_KEY_BASE64: '',
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const site = process.argv[2];
  const response = await fetch(`${site}/runtime-config.js`);
  check(response.ok, `the server answered ${response.status}`);
  for (const [name, value] of Object.entries(buildEnv(await response.text(), site))) {
    check(!/[\r\n]/.test(value), `${name} has more than one line`);
    console.log(`${name}=${value}`);
  }
}
