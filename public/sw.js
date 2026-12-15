const CACHE_PREFIX = "da40-";
const CACHE_NAME = `${CACHE_PREFIX}static-__DA40_BUILD_ID__`;
const APP_BUILD = "__DA40_BUILD_ID__";
const PRECACHE_URLS = /* __DA40_PRECACHE_URLS__ */ [];
const PRECACHE_HASHES = /* __DA40_PRECACHE_HASHES__ */ {};
const APP_URLS = [
  new URL("./da40.html", self.registration.scope),
  new URL("./da62.html", self.registration.scope),
];
const SCOPE_URL = new URL(self.registration.scope);

// Recheck cached bytes when asked, including after the browser evicts an asset.
// This also rejects a download spanning two deployments with stable file names.
const matchesBuild = async (response, relativeUrl) => {
  if (!response?.ok) return false;
  const digest = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return hash === PRECACHE_HASHES[relativeUrl];
};

const hasCompleteShell = async (repair = false) => {
  const cache = await caches.open(CACHE_NAME);
  const results = await Promise.all(PRECACHE_URLS.map(async relativeUrl => {
    try {
      const url = new URL(relativeUrl, self.registration.scope);
      if (await matchesBuild(await cache.match(url), relativeUrl)) return true;
      if (!repair) return false;
      // An unchanged worker does not reinstall after cache eviction. Restore only
      // missing or corrupt files, and never write bytes from a different build.
      const response = await fetch(new Request(url, { cache: "reload", signal: AbortSignal.timeout(10000) }));
      if (!await matchesBuild(response, relativeUrl)) return false;
      await cache.put(url, response);
      return true;
    } catch {
      return false;
    }
  }));
  return results.every(Boolean);
};

let shellRepair;
const checkShell = (repair) => {
  if (shellRepair) return shellRepair;
  if (!repair) return hasCompleteShell();
  shellRepair = hasCompleteShell(true).finally(() => { shellRepair = undefined; });
  return shellRepair;
};

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const requests = PRECACHE_URLS.map(relativeUrl => new Request(
      new URL(relativeUrl, self.registration.scope),
      { cache: "reload" },
    ));
    try {
      await cache.addAll(requests);
      if (!await hasCompleteShell()) throw new Error("Offline build is incomplete or mismatched.");
    } catch (error) {
      await caches.delete(CACHE_NAME);
      throw error;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("message", event => {
  if (event.data?.type === "app-release") {
    event.waitUntil((async () => {
      const ready = await checkShell(event.data.repair === true).catch(() => false);
      event.ports[0]?.postMessage({ release: ready ? APP_BUILD : null });
    })());
  } else if (event.data?.type === "activate-update") {
    event.waitUntil((async () => {
      if (await hasCompleteShell()) await self.skipWaiting();
    })());
  }
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const cacheNames = await caches.keys();
    await Promise.all(cacheNames
      .filter(cacheName => cacheName.startsWith(CACHE_PREFIX) && cacheName !== CACHE_NAME)
      .map(cacheName => caches.delete(cacheName)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") {
    return;
  }

  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) {
    return;
  }

  event.respondWith((async () => {
    const cachedResponse = await caches.match(event.request, { cacheName: CACHE_NAME });
    if (cachedResponse) {
      return cachedResponse;
    }

    const requestedAppUrl = APP_URLS.find(appUrl => requestUrl.pathname === appUrl.pathname);
    const isAppNavigation = event.request.mode === "navigate" &&
      (requestedAppUrl !== undefined || requestUrl.pathname === SCOPE_URL.pathname);
    if (isAppNavigation) {
      const appShell = await caches.match(requestedAppUrl ?? APP_URLS[0], { cacheName: CACHE_NAME });
      if (appShell) {
        return appShell;
      }
    }

    return fetch(event.request);
  })());
});
