/**
 * Links the iOS widgets open, such as `pbj://open?path=/plan`.
 *
 * Only these screens can be opened from outside the app, so a link from
 * anywhere else cannot send someone to an arbitrary route.
 */
export const WIDGET_LINK_SCHEME = 'pbj';

const ALLOWED_PATHS = new Set([
  '/',
  '/plan',
  '/routines',
  '/journal',
  '/ai-coach',
  '/health/mood',
  '/health/cycle',
  '/challenges',
  '/shopping-list',
]);
const ALLOWED_PARAMS = new Set(['capture', 'prompt', 'routine', 'day', 'tab']);
/** A single meal: /meal/<id>, with the same id characters the app generates. */
const MEAL_PATH = /^\/meal\/[A-Za-z0-9_-]{1,40}$/;

/** Turn a widget link into an in-app route (`/journal?prompt=p1`), or null. */
export const widgetLinkToRoute = (link: string): string | null => {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${WIDGET_LINK_SCHEME}:`) return null;
  // `pbj://open?path=…` parses with host "open"; accept `pbj:open?…` too.
  const target = url.host || url.pathname.replace(/^\/+/, '');
  if (target !== 'open') return null;

  const path = url.searchParams.get('path') || '/';
  if (!ALLOWED_PATHS.has(path) && !MEAL_PATH.test(path)) return null;

  const query = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (key === 'path' || !ALLOWED_PARAMS.has(key)) continue;
    if (!/^[A-Za-z0-9_:.-]{1,80}$/.test(value)) continue;
    query.set(key, value);
  }
  const search = query.toString();
  return search ? `${path}?${search}` : path;
};
