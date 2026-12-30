import { useEffect, useState } from 'react';
import { version } from '../../package.json';

export function Footer() {
  const [offlineReady, setOfflineReady] = useState(false);
  useEffect(() => {
    if (!import.meta.env.PROD || !navigator.serviceWorker) return;
    let active = true;
    void navigator.serviceWorker.ready.then(() => { if (active) setOfflineReady(true); });
    return () => { active = false; };
  }, []);
  return (
    <footer className="workspace-footer">
      <span>© {new Date().getFullYear()} l0ee. · AnyFormat v{version} · Files stay on your device.{offlineReady && ' · Ready offline'}</span>
      <div className="workspace-footer-links">
        <a href="https://github.com/l0ee/anyformat" target="_blank" rel="noreferrer">Source on GitHub</a>
        <a href="https://github.com/l0ee/anyformat/issues" target="_blank" rel="noreferrer">Feedback</a>
        <span>App code is MIT licensed</span>
        <a href={`${import.meta.env.BASE_URL}image-tool-notices.txt`} target="_blank" rel="noreferrer">Image tool notices</a>
      </div>
    </footer>
  );
}

export default Footer;
