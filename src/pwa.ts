const pwaStatus = document.getElementById('pwa-status');
const pwaUpdate = document.getElementById('pwa-update');
const pwaUpdateError = document.getElementById('pwa-update-error');
const pwaUpdateNow = document.getElementById('pwa-update-now') as HTMLButtonElement | null;
const pwaUpdateLater = document.getElementById('pwa-update-later') as HTMLButtonElement | null;
const pwaUpdateCheck = document.getElementById('pwa-update-check') as HTMLButtonElement | null;
const pwaUpdateOpen = document.getElementById('pwa-update-open') as HTMLButtonElement | null;
const pwaPageBuild = document.querySelector<HTMLMetaElement>('meta[name="app-build"]')?.content;
let pwaStatusTimer: number | undefined;
let pwaRegistration: ServiceWorkerRegistration | undefined;
let pwaAvailableBuild: string | null = null;
let pwaDismissedBuild: string | null = null;
let pwaApplying = false;
let pwaChecking: Promise<void> | undefined;
let pwaManualCheck = false;
let pwaLastCheck = -Infinity;
let pwaOfflineReady = false;
let pwaFailedInstalls = 0;
const pwaObservedWorkers = new WeakSet<ServiceWorker>();
const pwaReleaseRequests = new WeakMap<ServiceWorker, Promise<string | null>>();

const showPwaStatus = (message: string, persistent = false) => {
    if (!pwaStatus) {
        return;
    }

    window.clearTimeout(pwaStatusTimer);
    pwaStatus.textContent = message;
    pwaStatus.hidden = false;
    if (!persistent) {
        pwaStatusTimer = window.setTimeout(() => {
            pwaStatus.hidden = true;
        }, 5000);
    }
};

const isInstalledPwa = () =>
    window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const supportsServiceWorkerRegistration = () =>
    window.location.protocol === 'http:' || window.location.protocol === 'https:';

const requestPersistentStorage = async () => {
    if (!isInstalledPwa() || !navigator.storage?.persisted || !navigator.storage.persist) {
        return;
    }

    if (!await navigator.storage.persisted()) {
        await navigator.storage.persist();
    }
};

const renderPwaUpdate = () => {
    if (pwaUpdate) pwaUpdate.hidden = !pwaAvailableBuild || pwaDismissedBuild === pwaAvailableBuild;
    if (pwaUpdateNow) {
        pwaUpdateNow.disabled = pwaApplying;
        pwaUpdateNow.textContent = pwaApplying ? 'Updating…' : 'Update now';
    }
    if (pwaUpdateLater) pwaUpdateLater.disabled = pwaApplying;
    if (pwaUpdateOpen) {
        pwaUpdateOpen.hidden = !pwaAvailableBuild;
        pwaUpdateOpen.disabled = pwaApplying;
    }
    if (pwaUpdateCheck) {
        pwaUpdateCheck.hidden = !pwaRegistration;
        pwaUpdateCheck.disabled = pwaApplying || !!pwaChecking;
        pwaUpdateCheck.textContent = pwaChecking ? 'Checking…' : 'Check for updates';
    }
};

const requestPwaRelease = (worker: ServiceWorker): Promise<string | null> => new Promise(resolve => {
    const channel = new MessageChannel();
    let finished = false;
    const finish = (release: string | null) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timeout);
        channel.port1.close();
        channel.port2.close();
        resolve(release);
    };
    const timeout = window.setTimeout(() => finish(null), 15000);
    channel.port1.onmessage = event => {
        const release: unknown = event.data?.release;
        finish(typeof release === 'string' && /^[a-f0-9]{16}$/.test(release) ? release : null);
    };
    channel.port1.onmessageerror = () => finish(null);
    try {
        worker.postMessage({ type: 'app-release', repair: navigator.onLine }, [channel.port2]);
    } catch {
        finish(null);
    }
});

const readPwaRelease = (worker: ServiceWorker): Promise<string | null> => {
    const pending = pwaReleaseRequests.get(worker);
    if (pending) return pending;
    const request = requestPwaRelease(worker).finally(() => pwaReleaseRequests.delete(worker));
    pwaReleaseRequests.set(worker, request);
    return request;
};

const inspectPwaController = async (): Promise<string | null> => {
    const worker = navigator.serviceWorker.controller;
    if (!worker || worker.state !== 'activated') {
        pwaAvailableBuild = null;
        pwaOfflineReady = false;
        renderPwaUpdate();
        return null;
    }
    const release = await readPwaRelease(worker);
    // Follow a replacement controller; overlapping checks of the same worker share
    // its reply instead of cancelling the manual check's readiness result.
    if (navigator.serviceWorker.controller !== worker) return inspectPwaController();
    if (worker.state !== 'activated') return null;
    const available = release && release !== pwaPageBuild ? release : null;
    if (available !== pwaAvailableBuild && pwaUpdateError) pwaUpdateError.hidden = true;
    pwaAvailableBuild = available;
    if (release && !pwaOfflineReady) {
        showPwaStatus(navigator.onLine ? 'Ready for offline use' : 'Working offline', !navigator.onLine);
    }
    pwaOfflineReady = !!release;
    renderPwaUpdate();
    return release;
};

const activatePwaWaitingWorker = () => {
    try {
        pwaRegistration?.waiting?.postMessage({ type: 'activate-update' });
    } catch {
        // A worker can become redundant between inspection and this request.
    }
};

const observePwaWorker = (worker: ServiceWorker | null) => {
    if (!worker || pwaObservedWorkers.has(worker)) return;
    pwaObservedWorkers.add(worker);
    let previousState = worker.state;
    worker.addEventListener('statechange', () => {
        if (worker.state === 'installed') activatePwaWaitingWorker();
        if (worker.state === 'activated') void inspectPwaController();
        if (worker.state === 'redundant' && previousState === 'installing') {
            pwaFailedInstalls += 1;
            showPwaStatus('Could not download the update. Reconnect and check for updates again.', true);
        }
        previousState = worker.state;
    });
};

const updatePwaRegistration = (registration: ServiceWorkerRegistration): Promise<void> =>
    new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('Update check timed out.')), 15000);
        registration.update().then(() => resolve(), reject).finally(() => window.clearTimeout(timeout));
    });

const checkPwaUpdates = (force = false, manual = false): Promise<void> | undefined => {
    if (!pwaRegistration) return undefined;
    pwaManualCheck ||= manual;
    if (pwaChecking) return pwaChecking;
    const now = Date.now();
    if (!force && now >= pwaLastCheck && now - pwaLastCheck < 30000) return undefined;
    pwaLastCheck = now;
    const registration = pwaRegistration;
    const failuresBeforeCheck = pwaFailedInstalls;
    pwaChecking = (async () => {
        let checkedOnline = false;
        activatePwaWaitingWorker();
        try {
            if (navigator.onLine) {
                await updatePwaRegistration(registration);
                checkedOnline = true;
            }
            const release = await inspectPwaController();
            if (pwaManualCheck && !pwaAvailableBuild) {
                showPwaStatus(!navigator.onLine ? 'Working offline. Reconnect to check for updates.' :
                    pwaFailedInstalls > failuresBeforeCheck ? 'Could not download the update. Try again.' :
                    registration.installing || registration.waiting ? 'Downloading the update…' :
                    navigator.serviceWorker.controller?.state !== 'activated' ? 'Preparing the app for offline use…' :
                    checkedOnline && release === pwaPageBuild ? 'Up to date' :
                    'Could not verify offline files. Reconnect and check for updates again.');
            }
        } catch {
            await inspectPwaController();
            if (pwaManualCheck) showPwaStatus('Could not check for updates. Try again when connected.');
        }
    })().finally(() => {
        pwaChecking = undefined;
        pwaManualCheck = false;
        renderPwaUpdate();
    });
    renderPwaUpdate();
    return pwaChecking;
};

const applyPwaUpdate = async () => {
    if (pwaApplying || !pwaAvailableBuild) return;
    const worker = navigator.serviceWorker.controller;
    const release = pwaAvailableBuild;
    pwaApplying = true;
    if (pwaUpdateError) pwaUpdateError.hidden = true;
    renderPwaUpdate();
    if (worker && worker.state === 'activated' && await readPwaRelease(worker) === release &&
        navigator.serviceWorker.controller === worker && worker.state === 'activated') {
        window.location.reload();
        return;
    }
    pwaApplying = false;
    const message = 'The update is not ready. Reconnect and check for updates again.';
    if (pwaUpdateError) {
        pwaUpdateError.textContent = message;
        pwaUpdateError.hidden = false;
    }
    if (!pwaAvailableBuild) showPwaStatus(message, true);
    renderPwaUpdate();
};

const registerServiceWorker = async () => {
    if (!supportsServiceWorkerRegistration() || !('serviceWorker' in navigator)) {
        return;
    }

    try {
        // Reuse the registration offline, when fetching the worker script may fail.
        pwaRegistration = await navigator.serviceWorker.getRegistration('./') ??
            await navigator.serviceWorker.register('./sw.js', {
                scope: './',
                updateViaCache: 'none',
            });
        pwaRegistration.addEventListener('updatefound', () => observePwaWorker(pwaRegistration?.installing ?? null));
        observePwaWorker(pwaRegistration.installing);
        observePwaWorker(pwaRegistration.waiting);
        observePwaWorker(navigator.serviceWorker.controller);
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            observePwaWorker(navigator.serviceWorker.controller);
            void inspectPwaController();
        });
        const foregroundCheck = () => {
            if (document.visibilityState === 'visible') void checkPwaUpdates();
        };
        document.addEventListener('visibilitychange', foregroundCheck);
        window.addEventListener('focus', foregroundCheck);
        window.addEventListener('pageshow', foregroundCheck);
        window.addEventListener('online', () => {
            if (document.visibilityState === 'visible') void checkPwaUpdates(true);
        });
        window.setInterval(foregroundCheck, 5 * 60 * 1000);
        void inspectPwaController();
        void checkPwaUpdates(true);
        void navigator.serviceWorker.ready.then(requestPersistentStorage).catch(() => undefined);
        renderPwaUpdate();
    } catch (error) {
        console.error('Could not prepare the app for offline use.', error);
        showPwaStatus('Offline setup unavailable. Reconnect and reopen the app.', true);
    }
};

pwaUpdateNow?.addEventListener('click', () => void applyPwaUpdate());
pwaUpdateLater?.addEventListener('click', () => {
    pwaDismissedBuild = pwaAvailableBuild;
    renderPwaUpdate();
    pwaUpdateOpen?.focus();
});
pwaUpdateOpen?.addEventListener('click', () => {
    if (pwaAvailableBuild) {
        pwaDismissedBuild = null;
        renderPwaUpdate();
        pwaUpdateNow?.focus();
    }
});
pwaUpdateCheck?.addEventListener('click', () => void checkPwaUpdates(true, true));

window.addEventListener('offline', () => showPwaStatus('Working offline', true));
window.addEventListener('online', () => showPwaStatus('Back online'));
window.addEventListener('load', () => void registerServiceWorker(), { once: true });
