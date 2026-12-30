export function registerOfflineApp(basePath: string) {
  if (!navigator.serviceWorker) return;

  const workerUrl = new URL('service-worker.js', new URL(basePath, window.location.href));
  if (workerUrl.origin !== window.location.origin) return;

  const register = () => {
    void navigator.serviceWorker.register(workerUrl.href, { updateViaCache: 'none' }).catch((error: unknown) => {
      console.warn('Offline setup failed:', error);
    });
  };

  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
