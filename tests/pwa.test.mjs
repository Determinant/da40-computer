import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const serviceWorker = await readFile(
  new URL("../dist/sw.js", import.meta.url),
  "utf8",
);
const pwaClient = await readFile(
  new URL("../dist/assets/js/pwa.js", import.meta.url),
  "utf8",
);
const cacheNameMatch = serviceWorker.match(/static-([a-f0-9]{16})/);
assert.ok(cacheNameMatch);
const currentCacheName = `da40-static-${cacheNameMatch[1]}`;
const precacheMatch = serviceWorker.match(/const PRECACHE_URLS = (\[[\s\S]*?\]);/);
assert.ok(precacheMatch);
const precacheUrls = JSON.parse(precacheMatch[1]);
const buildId = cacheNameMatch[1];
const shellFiles = new Map(await Promise.all(precacheUrls.map(async url => [
  new URL(url, "https://example.test/app/").href,
  await readFile(new URL(url, new URL("../dist/", import.meta.url))),
])));

const createHarness = ({
  addAllError,
  cacheMatch = async () => undefined,
  cacheNames = [],
  fetchResponse,
} = {}) => {
  const listeners = new Map();
  const addedRequests = [];
  const deletedCaches = [];
  let claimedClients = 0;
  let skippedWaiting = 0;
  let fetchCalls = 0;
  const cacheFiles = new Map(shellFiles);

  const context = {
    self: {
      registration: { scope: "https://example.test/app/" },
      location: { origin: "https://example.test" },
      addEventListener: (type, listener) => listeners.set(type, listener),
      skipWaiting: async () => { skippedWaiting += 1; },
      clients: {
        claim: async () => { claimedClients += 1; },
      },
    },
    caches: {
      open: async name => {
        assert.equal(name, currentCacheName);
        return {
          addAll: async requests => {
            if (addAllError) {
              throw addAllError;
            }
            addedRequests.push(...requests);
          },
          match: async url => cacheFiles.has(String(url)) ? new Response(cacheFiles.get(String(url))) : undefined,
          put: async (url, response) => cacheFiles.set(String(url), Buffer.from(await response.arrayBuffer())),
        };
      },
      keys: async () => cacheNames,
      delete: async name => {
        deletedCaches.push(name);
        if (name === currentCacheName) cacheFiles.clear();
        return true;
      },
      match: (request, options) => {
        assert.equal(options.cacheName, currentCacheName, "Fetches must not read an incomplete or obsolete cache.");
        return cacheMatch(request);
      },
    },
    fetch: async request => {
      fetchCalls += 1;
      return typeof fetchResponse === "function" ? fetchResponse(request) : fetchResponse;
    },
    Request,
    AbortSignal,
    URL,
    crypto: webcrypto,
  };
  vm.createContext(context);
  vm.runInContext(serviceWorker, context);

  return {
    addedRequests,
    deletedCaches,
    listeners,
    cacheFiles,
    get claimedClients() { return claimedClients; },
    get fetchCalls() { return fetchCalls; },
    get skippedWaiting() { return skippedWaiting; },
  };
};

const dispatchExtendableEvent = async listener => {
  let completion;
  listener({ waitUntil: promise => { completion = promise; } });
  assert.ok(completion, "The service worker event must extend its lifetime.");
  await completion;
};

const dispatchFetch = (listener, request) => {
  let response;
  listener({
    request,
    respondWith: promise => { response = promise; },
  });
  return response;
};

const workerMessage = async (harness, type, options = {}) => {
  let reply;
  let completion;
  harness.listeners.get("message")({
    data: { type, ...options },
    ports: [{ postMessage: value => { reply = value; } }],
    waitUntil: promise => { completion = promise; },
  });
  await completion;
  return reply;
};

test("mixed deployment bytes never activate or advertise an update", async () => {
  const harness = createHarness();
  harness.cacheFiles.set("https://example.test/app/assets/js/da62.js", Buffer.from("another release"));
  await assert.rejects(dispatchExtendableEvent(harness.listeners.get("install")), /mismatched/);
  assert.equal(harness.skippedWaiting, 0);
  assert.deepEqual(harness.deletedCaches, [currentCacheName]);
  assert.equal((await workerMessage(harness, "app-release")).release, null);
});

test("release replies and activation retries require every cached file, even after eviction", async () => {
  const harness = createHarness();
  assert.equal((await workerMessage(harness, "app-release")).release, buildId);
  await workerMessage(harness, "activate-update");
  assert.equal(harness.skippedWaiting, 1);
  harness.cacheFiles.delete("https://example.test/app/assets/js/da40.js");
  assert.equal((await workerMessage(harness, "app-release")).release, null);
  await workerMessage(harness, "activate-update");
  assert.equal(harness.skippedWaiting, 1);
});

test("online readiness checks repair missing and corrupt files before offering a release", async () => {
  const harness = createHarness({
    fetchResponse: request => {
      assert.equal(request.cache, "reload");
      return new Response(shellFiles.get(request.url));
    },
  });
  const missing = "https://example.test/app/assets/js/da40.js";
  const corrupt = "https://example.test/app/assets/js/da62.js";
  harness.cacheFiles.delete(missing);
  harness.cacheFiles.set(corrupt, Buffer.from("corrupt"));
  assert.equal((await workerMessage(harness, "app-release")).release, null);
  assert.equal(harness.fetchCalls, 0, "Offline inspections must not fetch.");
  const replies = await Promise.all([
    workerMessage(harness, "app-release", { repair: true }),
    workerMessage(harness, "app-release", { repair: true }),
  ]);
  assert.ok(replies.every(reply => reply.release === buildId));
  assert.equal(harness.fetchCalls, 2, "Concurrent checks share one repair.");
  assert.deepEqual(harness.cacheFiles.get(missing), shellFiles.get(missing));
  assert.deepEqual(harness.cacheFiles.get(corrupt), shellFiles.get(corrupt));
});

test("failed or mixed-version repairs preserve good files and can be retried", async () => {
  let networkResult = () => new Response("different deployment");
  const harness = createHarness({ fetchResponse: request => networkResult(request) });
  const missing = "https://example.test/app/assets/js/da40.js";
  harness.cacheFiles.delete(missing);
  for (const fail of [() => new Response("different deployment"), () => { throw new Error("offline"); }]) {
    networkResult = fail;
    assert.equal((await workerMessage(harness, "app-release", { repair: true })).release, null);
    assert.equal(harness.cacheFiles.has(missing), false);
    assert.equal(harness.cacheFiles.size, shellFiles.size - 1);
  }
  networkResult = request => new Response(shellFiles.get(request.url));
  assert.equal((await workerMessage(harness, "app-release", { repair: true })).release, buildId);
});

test("install atomically caches every local file before activating", async () => {
  const harness = createHarness();
  await dispatchExtendableEvent(harness.listeners.get("install"));

  assert.equal(harness.addedRequests.length, precacheUrls.length);
  assert.ok(harness.addedRequests.every(request =>
    request.url.startsWith("https://example.test/app/") && request.cache === "reload",
  ));
  assert.equal(harness.skippedWaiting, 1);
});

test("a failed precache prevents the new worker from activating", async () => {
  const harness = createHarness({ addAllError: new Error("missing asset") });
  await assert.rejects(
    dispatchExtendableEvent(harness.listeners.get("install")),
    /missing asset/,
  );
  assert.equal(harness.skippedWaiting, 0);
});

test("activate removes only obsolete DA40 caches", async () => {
  const harness = createHarness({
    cacheNames: ["unrelated-app", "da40-v25", currentCacheName],
  });
  await dispatchExtendableEvent(harness.listeners.get("activate"));

  assert.deepEqual(harness.deletedCaches, ["da40-v25"]);
  assert.equal(harness.claimedClients, 1);
});

test("saved app URLs fall back to the cached document while offline", async () => {
  const appShell = { source: "offline app shell" };
  const harness = createHarness({
    cacheMatch: async request => {
      const url = String(request.url ?? request);
      return url === "https://example.test/app/da40.html" ? appShell : undefined;
    },
    fetchResponse: () => { throw new Error("network must not be used"); },
  });
  const response = dispatchFetch(harness.listeners.get("fetch"), {
    method: "GET",
    mode: "navigate",
    url: "https://example.test/app/da40.html?s=saved-state",
  });

  assert.equal(await response, appShell);
  assert.equal(harness.fetchCalls, 0);
});

test("saved DA62 URLs fall back to the DA62 document while offline", async () => {
  const appShell = { source: "offline DA62 app shell" };
  const harness = createHarness({
    cacheMatch: async request => {
      const url = String(request.url ?? request);
      return url === "https://example.test/app/da62.html" ? appShell : undefined;
    },
    fetchResponse: () => { throw new Error("network must not be used"); },
  });
  const response = dispatchFetch(harness.listeners.get("fetch"), {
    method: "GET",
    mode: "navigate",
    url: "https://example.test/app/da62.html?s=saved-state",
  });

  assert.equal(await response, appShell);
  assert.equal(harness.fetchCalls, 0);
});

test("precached resources are returned without using the network", async () => {
  const cachedResponse = { source: "cache" };
  const harness = createHarness({
    cacheMatch: async request =>
      request.url.endsWith("/assets/js/da40.js") ? cachedResponse : undefined,
    fetchResponse: () => { throw new Error("network must not be used"); },
  });
  const response = dispatchFetch(harness.listeners.get("fetch"), {
    method: "GET",
    mode: "cors",
    url: "https://example.test/app/assets/js/da40.js",
  });

  assert.equal(await response, cachedResponse);
  assert.equal(harness.fetchCalls, 0);
});

test("uncached same-origin requests use the network and external requests are ignored", async () => {
  const networkResponse = { source: "network" };
  const harness = createHarness({ fetchResponse: networkResponse });
  const sameOriginResponse = dispatchFetch(harness.listeners.get("fetch"), {
    method: "GET",
    mode: "cors",
    url: "https://example.test/app/new-file.txt",
  });
  assert.equal(await sameOriginResponse, networkResponse);
  assert.equal(harness.fetchCalls, 1);

  const externalResponse = dispatchFetch(harness.listeners.get("fetch"), {
    method: "GET",
    mode: "cors",
    url: "https://outside.example/file.txt",
  });
  assert.equal(externalResponse, undefined);
  assert.equal(harness.fetchCalls, 1);
});

test("pages opened directly from disk skip service-worker setup without an error banner", () => {
  const listeners = new Map();
  const status = { hidden: true, textContent: "" };
  let registrations = 0;
  const context = {
    document: {
      getElementById: id => id === "pwa-status" ? status : null,
      querySelector: () => null,
    },
    navigator: {
      serviceWorker: {
        controller: null,
        register: () => {
          registrations += 1;
          throw new Error("service workers are unavailable for file URLs");
        },
      },
      standalone: false,
    },
    window: {
      addEventListener: (type, listener) => listeners.set(type, listener),
      clearTimeout: () => undefined,
      location: { protocol: "file:" },
      matchMedia: () => ({ matches: false }),
      setTimeout: () => 0,
    },
    console,
  };
  vm.createContext(context);
  vm.runInContext(pwaClient, context);

  listeners.get("load")();

  assert.equal(registrations, 0);
  assert.equal(status.hidden, true);
  assert.equal(status.textContent, "");
});

const eventTarget = (properties = {}) => {
  const listeners = new Map();
  return Object.assign({
    addEventListener(type, listener) {
      const handlers = listeners.get(type) ?? [];
      handlers.push(listener);
      listeners.set(type, handlers);
    },
    emit(type) { for (const listener of listeners.get(type) ?? []) listener(); },
  }, properties);
};

const createWorker = (release = buildId, state = "activated") => eventTarget({
  release,
  state,
  pending: [],
  holdReplies: false,
  activationRequests: 0,
  postMessage(message, ports) {
    if (message.type === "activate-update") {
      this.activationRequests += 1;
    } else {
      const reply = () => ports[0].postMessage({ release: this.release });
      if (this.holdReplies) this.pending.push(reply);
      else queueMicrotask(reply);
    }
  },
  transition(state) { this.state = state; this.emit("statechange"); },
  reply() { for (const reply of this.pending.splice(0)) reply(); },
});

const flushClient = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
};

const createClient = async ({
  pageBuild = buildId,
  worker = createWorker(),
  existing = true,
  online = true,
  installing = null,
  waiting = null,
} = {}) => {
  let now = 100000;
  let timerId = 0;
  let reloads = 0;
  let registrations = 0;
  let updateChecks = 0;
  const timers = new Map();
  const intervals = [];
  const elements = new Map([
    "pwa-status", "pwa-update", "pwa-update-error", "pwa-update-now",
    "pwa-update-later", "pwa-update-check", "pwa-update-open",
  ].map(id => [id, eventTarget({ hidden: true, disabled: false, textContent: "", focus() {} })]));
  const registration = eventTarget({
    installing, waiting,
    onUpdate: async () => undefined,
    async update() { updateChecks += 1; await this.onUpdate(); return this; },
  });
  const serviceWorker = eventTarget({
    controller: worker,
    getRegistration: async () => existing ? registration : undefined,
    register: async (script, options) => {
      assert.equal(script, "./sw.js");
      assert.equal(options.updateViaCache, "none");
      registrations += 1;
      return registration;
    },
    ready: Promise.resolve(registration),
  });
  const document = eventTarget({
    visibilityState: "visible",
    getElementById: id => elements.get(id),
    querySelector: () => ({ content: pageBuild }),
  });
  const window = eventTarget({
    location: { protocol: "https:", href: "https://example.test/app/da62.html?s=saved", reload: () => { reloads += 1; } },
    matchMedia: () => ({ matches: false }),
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => { intervals.push({ callback, delay }); return intervals.length; },
  });
  const navigator = { onLine: online, serviceWorker };
  const context = {
    document, window, navigator, console,
    Date: { now: () => now },
    MessageChannel: class {
      constructor() {
        this.port1 = { onmessage: null, close() {} };
        this.port2 = { postMessage: data => this.port1.onmessage?.({ data }), close() {} };
      }
    },
  };
  vm.runInNewContext(pwaClient, context);
  window.emit("load");
  await flushClient();
  return {
    elements, window, document, navigator, registration, intervals,
    async click(id) { if (!elements.get(id).disabled) elements.get(id).emit("click"); await flushClient(); },
    async control(worker) { serviceWorker.controller = worker; serviceWorker.emit("controllerchange"); await flushClient(); },
    async advance(ms) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at <= now) { timers.delete(id); timer.callback(); }
      }
      await flushClient();
    },
    get reloads() { return reloads; },
    get registrations() { return registrations; },
    get updateChecks() { return updateChecks; },
  };
};

test("first installation identifies the page build and never offers itself as an update", async () => {
  const client = await createClient({ existing: false, worker: null });
  assert.equal(client.registrations, 1);
  assert.equal(client.elements.get("pwa-update").hidden, true);
  const worker = createWorker(buildId, "activating");
  await client.control(worker);
  assert.equal(client.elements.get("pwa-status").hidden, true);
  worker.transition("activated");
  await flushClient();
  assert.equal(client.elements.get("pwa-status").textContent, "Ready for offline use");
  assert.equal(client.elements.get("pwa-update").hidden, true);
  assert.equal(client.reloads, 0);
});

test("a new controlling build prompts without reloading; Later persists until another release", async () => {
  const client = await createClient();
  const next = createWorker("1111111111111111", "activating");
  await client.control(next);
  assert.equal(client.elements.get("pwa-update").hidden, true);
  next.transition("activated");
  await flushClient();
  assert.equal(client.elements.get("pwa-update").hidden, false);
  assert.equal(client.reloads, 0);
  await client.click("pwa-update-later");
  assert.equal(client.elements.get("pwa-update").hidden, true);
  assert.equal(client.elements.get("pwa-update-open").hidden, false);
  await client.advance(31000);
  client.window.emit("focus");
  await flushClient();
  assert.equal(client.elements.get("pwa-update").hidden, true);
  await client.click("pwa-update-open");
  assert.equal(client.elements.get("pwa-update").hidden, false);
  await client.click("pwa-update-later");
  await client.control(createWorker("2222222222222222"));
  assert.equal(client.elements.get("pwa-update").hidden, false);
  assert.equal(client.reloads, 0);
});

test("an offline launch detects an already installed update and reloads only once on request", async () => {
  const client = await createClient({ online: false, worker: createWorker("1111111111111111") });
  assert.equal(client.registrations, 0);
  assert.equal(client.updateChecks, 0);
  assert.equal(client.elements.get("pwa-update").hidden, false);
  assert.equal(client.reloads, 0);
  const href = client.window.location.href;
  await client.click("pwa-update-now");
  await client.click("pwa-update-now");
  assert.equal(client.reloads, 1);
  assert.equal(client.window.location.href, href, "Saved inputs in the URL survive the reload.");
  assert.equal(client.elements.get("pwa-update-now").disabled, true);
});

test("missing cached files prevent reload and allow a later retry", async () => {
  const worker = createWorker("1111111111111111");
  const client = await createClient({ worker });
  worker.release = null;
  await client.click("pwa-update-now");
  assert.equal(client.reloads, 0);
  assert.equal(client.elements.get("pwa-update-error").hidden, false);
  assert.equal(client.elements.get("pwa-update-now").disabled, false);
  worker.release = "1111111111111111";
  await client.click("pwa-update-now");
  assert.equal(client.reloads, 1);
});

test("delayed replies from an outgoing worker cannot hide or replace the latest notice", async () => {
  const old = createWorker();
  old.holdReplies = true;
  const client = await createClient({ worker: old });
  await client.control(createWorker("1111111111111111"));
  old.reply();
  await flushClient();
  assert.equal(client.elements.get("pwa-update").hidden, false);
  await client.click("pwa-update-now");
  assert.equal(client.reloads, 1);
});

test("a controller change during Update now requires a fresh click", async () => {
  const old = createWorker("1111111111111111");
  const client = await createClient({ worker: old });
  old.holdReplies = true;
  await client.click("pwa-update-now");
  await client.control(createWorker("2222222222222222"));
  old.reply();
  await flushClient();
  assert.equal(client.reloads, 0);
  assert.equal(client.elements.get("pwa-update-error").hidden, false);
  await client.click("pwa-update-now");
  assert.equal(client.reloads, 1);
});

test("manual checks require an online check and verified release before saying up to date", async () => {
  const client = await createClient();
  await client.click("pwa-update-check");
  assert.equal(client.updateChecks, 2, "Manual checks bypass the foreground throttle.");
  assert.equal(client.elements.get("pwa-status").textContent, "Up to date");
  client.registration.onUpdate = async () => { throw new Error("network down"); };
  await client.click("pwa-update-check");
  assert.match(client.elements.get("pwa-status").textContent, /Could not check/);
  client.navigator.onLine = false;
  await client.click("pwa-update-check");
  assert.match(client.elements.get("pwa-status").textContent, /Reconnect to check/);
  await client.control(createWorker("invalid"));
  assert.equal(client.elements.get("pwa-update").hidden, true);
});

test("overlapping inspections of the same controller do not invalidate a manual check", async () => {
  const worker = createWorker();
  const client = await createClient({ worker });
  worker.holdReplies = true;
  await client.click("pwa-update-check");
  await client.control(worker);
  worker.reply();
  await flushClient();
  assert.equal(client.elements.get("pwa-status").textContent, "Up to date");
  assert.equal(client.elements.get("pwa-update-check").disabled, false);
});

test("a manual check follows a replacement controller instead of reporting a stale failure", async () => {
  const old = createWorker();
  const client = await createClient({ worker: old });
  old.holdReplies = true;
  await client.click("pwa-update-check");
  await client.control(createWorker());
  old.reply();
  await flushClient();
  assert.equal(client.elements.get("pwa-status").textContent, "Up to date");
  assert.equal(client.reloads, 0);
});

test("the client repairs an incomplete offline cache on an online manual check", async () => {
  const harness = createHarness({ fetchResponse: request => new Response(shellFiles.get(request.url)) });
  const missing = "https://example.test/app/assets/js/da40.js";
  harness.cacheFiles.delete(missing);
  const pendingMessages = [];
  const worker = createWorker();
  worker.postMessage = (message, ports) => harness.listeners.get("message")({
    data: message, ports,
    waitUntil: promise => pendingMessages.push(promise),
  });
  const client = await createClient({ worker, online: false });
  await Promise.all(pendingMessages);
  await flushClient();
  assert.equal(harness.fetchCalls, 0);
  assert.equal(client.elements.get("pwa-update").hidden, true);
  client.navigator.onLine = true;
  await client.click("pwa-update-check");
  await Promise.all(pendingMessages);
  await flushClient();
  assert.equal(harness.fetchCalls, 1);
  assert.equal(client.elements.get("pwa-status").textContent, "Up to date");
  assert.equal(client.reloads, 0);
});

test("a manual check during first activation reports setup in progress", async () => {
  const client = await createClient({ worker: null });
  await client.click("pwa-update-check");
  assert.equal(client.elements.get("pwa-status").textContent, "Preparing the app for offline use…");
  const worker = createWorker(buildId, "activating");
  await client.control(worker);
  await client.click("pwa-update-check");
  assert.equal(client.elements.get("pwa-status").textContent, "Preparing the app for offline use…");
  worker.transition("activated");
  await flushClient();
  await client.click("pwa-update-check");
  assert.equal(client.elements.get("pwa-status").textContent, "Up to date");
});

test("foreground checks are throttled, coalesced, and pause while hidden", async () => {
  const client = await createClient();
  client.window.emit("focus");
  client.window.emit("pageshow");
  await flushClient();
  assert.equal(client.updateChecks, 1);
  await client.advance(31000);
  client.document.visibilityState = "hidden";
  client.window.emit("focus");
  client.document.emit("visibilitychange");
  client.intervals[0].callback();
  await flushClient();
  assert.equal(client.updateChecks, 1);
  client.document.visibilityState = "visible";
  client.document.emit("visibilitychange");
  client.window.emit("focus");
  client.window.emit("pageshow");
  await flushClient();
  assert.equal(client.updateChecks, 2);
  client.window.emit("online");
  await flushClient();
  assert.equal(client.updateChecks, 3);
  assert.equal(client.intervals[0].delay, 300000);
  await client.advance(300000);
  client.intervals[0].callback();
  await flushClient();
  assert.equal(client.updateChecks, 4);
});

test("waiting-worker activation is retried at startup, installation, and manual checks", async () => {
  const waiting = createWorker("1111111111111111", "installed");
  const client = await createClient({ waiting });
  assert.equal(waiting.activationRequests, 1);
  await client.click("pwa-update-check");
  assert.equal(waiting.activationRequests, 2);
  assert.notEqual(client.elements.get("pwa-status").textContent, "Up to date");
  const installing = createWorker("2222222222222222", "installing");
  client.registration.installing = installing;
  client.registration.emit("updatefound");
  client.registration.waiting = installing;
  client.registration.installing = null;
  installing.transition("installed");
  assert.equal(installing.activationRequests, 1);
  assert.equal(client.reloads, 0);
});

test("failed installation leaves the current page running without an update prompt", async () => {
  const installing = createWorker("1111111111111111", "installing");
  const client = await createClient({ installing });
  installing.transition("redundant");
  await flushClient();
  assert.equal(client.elements.get("pwa-update").hidden, true);
  assert.match(client.elements.get("pwa-status").textContent, /Could not download/);
  assert.equal(client.elements.get("pwa-update-check").disabled, false);
  assert.equal(client.reloads, 0);
});

test("a failed install during a manual check cannot be reported as up to date", async () => {
  const client = await createClient();
  client.registration.onUpdate = async () => {
    const worker = createWorker("1111111111111111", "installing");
    client.registration.installing = worker;
    client.registration.emit("updatefound");
    worker.transition("redundant");
    client.registration.installing = null;
  };
  await client.click("pwa-update-check");
  assert.match(client.elements.get("pwa-status").textContent, /Could not download/);
  assert.equal(client.elements.get("pwa-update").hidden, true);
  assert.equal(client.reloads, 0);
});

test("worker replies and network checks time out without leaving controls stuck", async () => {
  const worker = createWorker("1111111111111111");
  const client = await createClient({ worker });
  worker.holdReplies = true;
  await client.click("pwa-update-now");
  await client.advance(15001);
  assert.equal(client.reloads, 0);
  assert.equal(client.elements.get("pwa-update-now").disabled, false);
  worker.holdReplies = false;
  client.registration.onUpdate = () => new Promise(() => {});
  await client.click("pwa-update-check");
  await client.advance(15001);
  assert.equal(client.elements.get("pwa-update-check").disabled, false);
  assert.match(client.elements.get("pwa-status").textContent, /Could not check/);
  assert.equal(client.elements.get("pwa-update").hidden, false);
});
