/** OpnSkin's own address: production builds talk to the site, development builds to a local one. */
const PRODUCTION_URL = 'https://opnskin.com';
const DEVELOPMENT_URL = 'http://localhost:3000';

export const SITE_URL = process.env.NODE_ENV === 'production' ? PRODUCTION_URL : DEVELOPMENT_URL;

/** The tabs showing OpnSkin, for `chrome.tabs.query`. */
export const SITE_TAB_PATTERNS = [`${PRODUCTION_URL}/*`, `${DEVELOPMENT_URL}/*`];
