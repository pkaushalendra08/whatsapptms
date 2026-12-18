import { api, ApiError } from './api';
import { getSessionIdentity } from './auth';

export const notificationMenuOpened = 'tms-notification-menu-opened';
const promptedKey = 'tms-push-permission-requested';
const disabledKey = 'tms-device-push-disabled'; // Opt-outs saved by the former account control.
type Status = { publicKey: string | null; subscribed: boolean };

async function activeRegistration() {
  const workers = navigator.serviceWorker;
  const registration = await workers.getRegistration('/') ??
    await workers.register('/sw.js', { updateViaCache: 'none' });
  if (registration.active) return registration;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([workers.ready, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Worker unavailable')), 10000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export function watchDevicePush(identity: string, token: string) {
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) ||
      !('Notification' in window)) return;
  const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (appleMobile && !matchMedia('(display-mode: standalone)').matches) return;

  const controller = new AbortController();
  const { signal } = controller;
  let permission = Notification.permission;
  let known: PushSubscription | null = null;
  let onGesture: (() => Promise<void>) | undefined;
  let busy = false;
  let changed = false;
  let retry = false;

  function current() {
    if (signal.aborted || getSessionIdentity() !== identity) throw new DOMException('Session changed', 'AbortError');
  }
  function post<T>(action: string, body: unknown) {
    current();
    return api<T>('/push/' + action, {
      method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : signal,
    });
  }
  function allowed() {
    return Notification.permission === 'granted' && localStorage.getItem(disabledKey) !== '1';
  }

  async function retire(manager: PushManager, subscription: PushSubscription) {
    await post('unsubscribe', { endpoint: subscription.endpoint });
    current();
    if (!await subscription.unsubscribe() && (await manager.getSubscription())?.endpoint === subscription.endpoint)
      throw new Error('Subscription is still active');
    known = null;
  }

  async function sync() {
    current();
    onGesture = undefined;
    if (!allowed()) {
      // Revoke any leftover endpoint once. Do not create a worker or poll registration while blocked.
      const registration = await navigator.serviceWorker.getRegistration('/');
      const existing = await registration?.pushManager.getSubscription();
      const previous = existing ?? known;
      if (registration && previous) await retire(registration.pushManager, previous);
      current();
      if (Notification.permission !== 'granted' && localStorage.getItem(disabledKey) === '1') {
        localStorage.setItem(promptedKey, '1');
        localStorage.removeItem(disabledKey);
      }
      if (Notification.permission !== 'default' || localStorage.getItem(promptedKey)) return;
      const status = await post<Status>('status', {});
      current();
      if (status.publicKey) onGesture = async () => {
        if (Notification.permission !== 'default' || localStorage.getItem(promptedKey)) return;
        localStorage.setItem(promptedKey, '1');
        await Notification.requestPermission();
        permissionChanged();
      };
      return;
    }

    const { pushManager: manager } = await activeRegistration();
    const existing = await manager.getSubscription();
    if (known && existing?.endpoint !== known.endpoint) {
      await post('unsubscribe', { endpoint: known.endpoint });
      known = null;
    }
    const json = existing?.toJSON();
    let usableKeys = !!json?.keys?.p256dh && !!json.keys.auth;
    let status: Status;
    try {
      status = await post<Status>('status', usableKeys ? json : { endpoint: existing?.endpoint });
    } catch (error) {
      if (!usableKeys || !(error instanceof ApiError && error.status === 400)) throw error;
      usableKeys = false;
      status = await post<Status>('status', { endpoint: existing?.endpoint });
    }
    current();
    if (!status.publicKey || !allowed()) return;
    const key = Uint8Array.from(atob(status.publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    const options = { userVisibleOnly: true, applicationServerKey: key };
    if (existing) {
      const used = new Uint8Array(existing.options.applicationServerKey ?? new ArrayBuffer(0));
      const valid = usableKeys && (existing.expirationTime === null || existing.expirationTime > Date.now()) &&
        key.length === used.length && key.every((byte, i) => used[i] === byte);
      if (valid) {
        try {
          if (!status.subscribed) await post('subscribe', json);
          known = existing;
          return;
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 409)) throw error;
        }
      }
      await retire(manager, existing);
    }

    async function subscribe() {
      current();
      if (!allowed()) return;
      const subscription = await manager.subscribe(options);
      current();
      known = subscription;
      if (!allowed()) return retire(manager, subscription);
      await post('subscribe', subscription.toJSON());
    }

    const state = await manager.permissionState?.(options).catch(() => 'prompt');
    current();
    if (state === 'denied') return;
    if (state === 'granted') {
      try {
        await subscribe();
        return;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotAllowedError')) throw error;
      }
    }
    // Some browsers require subscribe() itself to start inside the original click.
    onGesture = subscribe;
  }

  async function run(action?: () => Promise<void>) {
    if (busy || signal.aborted || getSessionIdentity() !== identity) return;
    busy = true;
    retry = false;
    try {
      if (action) await action();
      else if (navigator.locks) await navigator.locks.request('tms-device-push', { signal }, sync);
      else await sync();
    } catch {
      retry = Notification.permission !== 'denied';
    } finally {
      busy = false;
      if (changed) {
        changed = false;
        void run();
      }
    }
  }
  function permissionChanged() {
    if (permission === Notification.permission) return;
    permission = Notification.permission;
    onGesture = undefined;
    if (busy) changed = true;
    else void run();
  }
  async function resume() {
    if (permission !== Notification.permission) permissionChanged();
    else if (retry) void run();
    else if (!busy && known && permission === 'granted') {
      const previous = known;
      try {
        const registration = await navigator.serviceWorker.getRegistration('/');
        const subscription = await registration?.pushManager.getSubscription();
        if (known === previous && (subscription?.endpoint !== previous.endpoint ||
            (subscription.expirationTime != null && subscription.expirationTime <= Date.now()))) void run();
      } catch {
        retry = true;
      }
    }
  }
  function opened() {
    if (busy || !onGesture || navigator.userActivation?.isActive === false) return;
    const action = onGesture;
    onGesture = undefined;
    void run(action);
  }

  void navigator.permissions?.query({ name: 'notifications' }).then(status => {
    if (!signal.aborted) {
      status.addEventListener('change', permissionChanged, { signal });
      permissionChanged();
    }
  }).catch(() => {});
  window.addEventListener('focus', resume, { signal });
  window.addEventListener('online', resume, { signal });
  window.addEventListener(notificationMenuOpened, opened, { signal });
  void run();
  return () => controller.abort();
}
