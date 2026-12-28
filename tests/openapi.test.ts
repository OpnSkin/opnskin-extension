import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.join(__dirname, '..');
const spec = JSON.parse(fs.readFileSync(path.join(root, 'openapi.json'), 'utf8')) as { info: { version: string }; paths: Record<string, object> };
const shape = (p: string) => p.replace(/\$\{answer\}/, '{answer}').replace(/\$?\{(?!answer\})[^}]*\}/g, '{}');

/** Every opnskin.com address written in the code, comments left out. */
const called = new Set(
  fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .flatMap((f) => fs.readFileSync(path.join(root, 'src', f), 'utf8').split('\n'))
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .flatMap((line) => [...line.matchAll(/[`'"](?:\$\{(?:SITE_URL|OPNSKIN_BASE_URL)\})?(\/api\/(?:\$\{[^}]*\}|[^`'"?$])*)/g)].map((m) => shape(m[1])))
    .flatMap((p) => (p.endsWith('{answer}') ? ['accept-handshake', 'refuse'].map((a) => p.replace('{answer}', a)) : [p]))
    // Opened in a tab for the user to sign in: a page, not a call.
    .filter((p) => p !== '/api/auth/steam'),
);

describe('openapi.json', () => {
  it('documents every call to opnskin.com, and no other', () => {
    expect(Object.keys(spec.paths).map(shape).sort()).toEqual([...called].sort());
  });
  it('is dated with the version it describes', () => {
    expect(spec.info.version).toBe(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
  });
});
