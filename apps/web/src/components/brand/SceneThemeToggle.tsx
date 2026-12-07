import { Moon, Sun } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

export type SceneTheme = 'day' | 'night';
const KEY = 'microagent-scene-theme';

/** Day / night for the 3D scene. Remembered in this browser; same choice on the landing and login pages. */
export function useSceneTheme(): [SceneTheme, () => void] {
  const [theme, setTheme] = useState<SceneTheme>(() => {
    try {
      return localStorage.getItem(KEY) === 'night' ? 'night' : 'day';
    } catch {
      return 'day';
    }
  });
  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (e.key === KEY) setTheme(e.newValue === 'night' ? 'night' : 'day'); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const toggle = useCallback(() => {
    setTheme((t) => {
      const n: SceneTheme = t === 'day' ? 'night' : 'day';
      try { localStorage.setItem(KEY, n); } catch { /* private mode */ }
      return n;
    });
  }, []);
  return [theme, toggle];
}

export function SceneThemeToggle({ theme, onToggle, className = '' }: { theme: SceneTheme; onToggle: () => void; className?: string }) {
  const night = theme === 'night';
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={night}
      aria-label={night ? 'Switch to day scene' : 'Switch to night scene'}
      className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-2 text-[13px] font-medium shadow-soft backdrop-blur-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-burgundy-500 ${night ? 'border-burgundy-700 bg-burgundy-950/70 text-burgundy-100 hover:bg-burgundy-900/80' : 'border-white/70 bg-white/85 text-burgundy-900 hover:bg-white'} ${className}`}
    >
      {night ? <Sun className="size-4" /> : <Moon className="size-4" />}
      {night ? 'Day' : 'Night'}
    </button>
  );
}
