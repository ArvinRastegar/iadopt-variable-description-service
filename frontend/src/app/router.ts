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

/**
 * Keep a view although a link or the browser's Back changes the address, until the returned function is called.
 * With `ask`, the address goes back at once, and `ask` gets the way to go on.
 */
export function holdRoute(route: Route, ask?: (go: () => void) => void): () => void {
  held = route;
  let holding = true;
  const stop = () => {
    holding = false;
    held = null;
    window.removeEventListener('hashchange', back);
  };
  function back() {
    const wanted = parse(window.location.hash);
    if (!ask || wanted === route) return;
    navigate(route);
    ask(() => {
      if (holding) stop();
      navigate(wanted);
    });
  }
  window.addEventListener('hashchange', back);
  return () => {
    if (!holding) return;
    stop();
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
