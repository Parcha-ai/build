import { useEffect, useState } from 'react';

/** Fired by the Auto Routing tab when the default Captain model changes. */
export const DEFAULT_CAPTAIN_MODEL_EVENT = 'build:default-captain-model';

/** The default Captain model from Auto Routing settings (undefined until loaded or when unset). */
export function useDefaultCaptainModel(): string | undefined {
  const [model, setModel] = useState<string | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void window.electronAPI.settings.get()
      .then((settings) => {
        const value = (settings as { defaultCaptainModel?: unknown }).defaultCaptainModel;
        if (alive) setModel(typeof value === 'string' && value.trim() ? value : undefined);
      })
      .catch(() => undefined);
    const onChange = (event: Event) => setModel((event as CustomEvent<string>).detail || undefined);
    window.addEventListener(DEFAULT_CAPTAIN_MODEL_EVENT, onChange);
    return () => {
      alive = false;
      window.removeEventListener(DEFAULT_CAPTAIN_MODEL_EVENT, onChange);
    };
  }, []);
  return model;
}
