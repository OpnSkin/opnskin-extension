import * as Sentry from '@sentry/browser';

const DSN = 'https://583fb447831a7c2f9f01b73bd3908524@o4510994512019456.ingest.de.sentry.io/4510994540265552';

let initialized = false;

export function initSentry(context: 'background' | 'content' | 'popup') {
  if (initialized || !DSN) return;
  initialized = true;

  Sentry.init({
    dsn: DSN,
    release: `opnskin-extension@${chrome.runtime.getManifest().version}`,
    environment: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    initialScope: {
      tags: { context },
    },
    // Service workers don't support popstate, error, unhandledrejection listeners
    // at init time — disable the integrations that try to add them.
    integrations: context === 'background'
      ? (defaults) => defaults.filter((i) =>
          !['GlobalHandlers', 'BrowserApiErrors', 'Breadcrumbs', 'TryCatch'].includes(i.name)
        )
      : undefined,
    beforeSend(event) {
      if (event.request?.url) event.request.url = redact(event.request.url);
      for (const ex of event.exception?.values ?? []) {
        if (ex.value) ex.value = redact(ex.value);
      }
      if (event.message) event.message = redact(event.message);
      return event;
    },
    beforeBreadcrumb(crumb) {
      if (typeof crumb.data?.url === 'string') crumb.data.url = redact(crumb.data.url);
      if (crumb.message) crumb.message = redact(crumb.message);
      return crumb;
    },
  });
}

/** Steam Web API keys and access tokens travel in query strings: never let them reach Sentry. */
function redact(text: string): string {
  return text
    .replace(/\b(key|access_token)=[^&\s"']+/g, '$1=REDACTED')
    // Marketplace keys (cross-listing) never travel in a URL, but never in a report either:
    // Authorization / X-Api-Key values and long hex secrets.
    .replace(/\b(authorization|x-api-key|x-request-sign)(["']?\s*[:=]\s*["']?)[^"',}\s]+/gi, '$1$2REDACTED')
    .replace(/\b[0-9a-fA-F]{40,}\b/g, 'REDACTED');
}

export function captureError(error: unknown, extra?: Record<string, unknown>) {
  if (!DSN) {
    console.error('[OPNSKIN:Sentry] (no DSN)', error, extra);
    return;
  }
  Sentry.withScope((scope) => {
    if (extra) scope.setExtras(extra);
    Sentry.captureException(error);
  });
}

export function captureMessage(msg: string, level: Sentry.SeverityLevel = 'info') {
  if (!DSN) return;
  Sentry.captureMessage(msg, level);
}
