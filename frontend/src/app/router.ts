import * as React from 'react';

/*
 * Views of the main page live in the URL hash (#/workspace, #/similar, #/publications), so the page keeps
 * working behind any static file server and the existing nginx rules need no change.
 */

export type Route = 'start' | 'workspace' | 'similar' | 'publications';

function parse(hash: string): Route {
  const path = hash.replace(/^#\/?/, '').split(/[?#]/)[0];
  if (path === 'workspace') return 'workspace';
  if (path === 'similar') return 'similar';
  if (path === 'publications') return 'publications';
  return 'start';
}

function subscribe(callback: () => void) {
  window.addEventListener('hashchange', callback);
  return () => window.removeEventListener('hashchange', callback);
}

// The view that stays whatever the address says.
let held: Route | null = null;

/** Keep a view although the browser's Back changes the address, until the returned function is called. */
export function holdRoute(route: Route): () => void {
  held = route;
  return () => {
    held = null;
    if (parse(window.location.hash) !== route) navigate(route);
  };
}

export function useRoute(): Route {
  return parse(React.useSyncExternalStore(subscribe, () => (held ? routeHref(held) : window.location.hash), () => ''));
}

export function routeHref(route: Route): string {
  return route === 'start' ? '#/' : `#/${route}`;
}

export function navigate(route: Route): void {
  const target = routeHref(route);
  if (window.location.hash !== target) window.location.hash = target;
  window.scrollTo({ top: 0 });
}
