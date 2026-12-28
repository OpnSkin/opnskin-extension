/** The message of anything thrown, for logs and for the panel; `fallback` when it carries none. */
export function errorMessage(err: unknown, fallback = String(err)): string {
  const message = typeof err === 'object' && err !== null && 'message' in err ? err.message : undefined;
  return typeof message === 'string' ? message : fallback;
}
