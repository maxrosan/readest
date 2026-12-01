// Prints a compose file from this folder with its config files inlined, ready
// to paste into EasyPanel: node render.mjs storage.compose.yaml > out.yaml
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = process.argv[2];
let base = new URL(file, import.meta.url);
let compose;
if (file === 'stack.compose.yaml') {
  // Changes to the real compose file. Merging doesn't need Docker to be running.
  const changes = base;
  base = new URL('../compose.yaml', import.meta.url);
  const files = [base, changes].flatMap((url) => ['-f', fileURLToPath(url)]);
  const options = ['config', '--no-interpolate', '--no-path-resolution'];
  compose = execFileSync('docker', ['compose', ...files, ...options], { encoding: 'utf8' })
    // Compose adds fixed names to networks, which the real service could share.
    .replace(/^ *name: readest-cloud(_.+)?\n/gm, '');
  // Server folders don't exist there, and real volumes or networks are off limits.
  const names = [...compose.matchAll(/^ *name: (.+)$/gm)].map(([, name]) => name);
  if (
    /type: bind|published:|docker\.sock/.test(compose) ||
    names.length !== 5 ||
    !names.every((name) => /^readest-stk-\$\{STK_(SET|DATA):\?\}-/.test(name))
  ) {
    throw new Error('the test would use server folders, ports or real resources');
  }
} else {
  compose = fs.readFileSync(base, 'utf8');
}

const inlined = compose.replace(/^( +)file: (.+)$/gm, (_, indent, source) => {
  // Compose replaces $ in inline content, so a literal $ is written as $$.
  const content = fs.readFileSync(new URL(source, base), 'utf8').replaceAll('$', '$$$$');
  const lines = content.trimEnd().split('\n');
  return [`${indent}content: |`, ...lines.map((line) => line && `${indent}  ${line}`)].join('\n');
});
process.stdout.write(inlined);
