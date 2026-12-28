import { vi } from 'vitest';

type Store = Record<string, unknown>;

const area = (store: Store) => ({
  get: async (key: string) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
  set: async (values: Store) => void Object.assign(store, structuredClone(values)),
  remove: async (key: string) => void delete store[key],
});

export interface FakeChrome {
  local: Store;
  session: Store;
  /** Cookie values by name. */
  cookies: Record<string, string>;
  /** Host permissions the user granted. */
  origins: Set<string>;
}

/** An in-memory `chrome` with the parts the Steam modules use. */
export function installChrome(): FakeChrome {
  const fake: FakeChrome = { local: {}, session: {}, cookies: {}, origins: new Set() };
  vi.stubGlobal('chrome', {
    storage: { local: area(fake.local), session: area(fake.session) },
    cookies: { get: async ({ name }: { name: string }) => (name in fake.cookies ? { value: fake.cookies[name] } : null) },
    permissions: { contains: async ({ origins }: { origins: string[] }) => origins.every((o) => fake.origins.has(o)) },
  });
  return fake;
}

/** A Steam-shaped access token (unsigned): only its payload is read. */
export function steamJwt(sub: string, expiresAtMs: number): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ sub, exp: Math.floor(expiresAtMs / 1000) })}.sig`;
}
