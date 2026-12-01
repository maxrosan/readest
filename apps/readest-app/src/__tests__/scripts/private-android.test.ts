// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStoragePlanData } from '@/utils/access';
import { buildEnv } from '../../../scripts/private-android-env.mjs';

const SITE = 'https://books.example';
const REPO = resolve(process.cwd(), '../..');

const jwt = (payload: object) =>
  `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
const siteConfig = (changes: object = {}) =>
  `window.__READEST_RUNTIME_CONFIG = ${JSON.stringify({
    supabaseUrl: SITE,
    apiBaseUrl: SITE,
    supabaseAnonKey: jwt({ role: 'anon' }),
    objectStorageType: 's3',
    selfHosted: true,
    storageFixedQuota: 1073741824,
    translationFixedQuota: 50000,
    ...changes,
  })};`;

describe('private Android settings', () => {
  it('points the whole app at the private server, without updates or statistics', () => {
    expect(buildEnv(siteConfig(), SITE)).toEqual({
      NEXT_PUBLIC_SUPABASE_URL: SITE,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: jwt({ role: 'anon' }),
      NEXT_PUBLIC_API_BASE_URL: SITE,
      NEXT_PUBLIC_NODE_BASE_URL: SITE,
      NEXT_PUBLIC_OBJECT_STORAGE_TYPE: 's3',
      NEXT_PUBLIC_SELF_HOSTED: 'true',
      NEXT_PUBLIC_STORAGE_FIXED_QUOTA: '1073741824',
      NEXT_PUBLIC_TRANSLATION_FIXED_QUOTA: '50000',
      NEXT_PUBLIC_DISABLE_UPDATER: '1',
      NEXT_PUBLIC_DEFAULT_POSTHOG_KEY_BASE64: '',
    });
  });

  // The key ends up in an APK that anyone can download.
  it('refuses any key but the public one', () => {
    const key = jwt({ role: 'service_role' });
    expect(() => buildEnv(siteConfig({ supabaseAnonKey: key }), SITE)).toThrow('public key');
  });

  it('refuses a site that sends the app somewhere else', () => {
    for (const name of ['supabaseUrl', 'apiBaseUrl']) {
      expect(() => buildEnv(siteConfig({ [name]: 'https://web.readest.com' }), SITE)).toThrow(name);
    }
    expect(() => buildEnv(siteConfig({ selfHosted: undefined }), SITE)).toThrow('selfHosted');
  });
});

describe('private Android quota', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('shows the limit built into the app, which has no runtime config', () => {
    vi.stubEnv('NEXT_PUBLIC_STORAGE_FIXED_QUOTA', '1073741824');
    expect(getStoragePlanData(jwt({ plan: 'free' })).quota).toBe(1073741824);
  });
});

describe('private Android build', () => {
  const workflow = readFileSync(resolve(REPO, '.github/workflows/private-android.yml'), 'utf8');

  it('runs only on the android branch, read-only and without secrets', () => {
    expect(workflow).toMatch(/^on:\n {2}push:\n {4}branches: \[android\]\n\n/m);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    expect(workflow).toContain("if: github.repository == 'maxrosan/readest'");
    expect(workflow).toContain('persist-credentials: false');
    expect(workflow).not.toMatch(/secrets\.|keystore|contents: write/);
    for (const [, action] of workflow.matchAll(/uses: (\S+)/g)) {
      expect(action).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it('uses its own app ID, and official builds keep theirs', () => {
    expect(workflow).toContain('READEST_ANDROID_APP_ID: com.maxrosan.readest');
    const gradle = readFileSync('src-tauri/gen/android/app/build.gradle.kts', 'utf8');
    expect(gradle).toMatch(
      /applicationId = System\.getenv\("READEST_ANDROID_APP_ID"\)\?\.takeIf \{ it\.isNotBlank\(\) \}\s+\?: "com\.bilingify\.readest"/,
    );
  });
});
