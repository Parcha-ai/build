import React, { useEffect, useState } from 'react';
import { Check, Palette } from 'lucide-react';
import { ACCENT_COLORS, AccentColorId, accentOption, applyAccentColor } from '../../utils/accent';

/** Settings → General → Accent colour. Applies instantly and persists to app settings. */
export default function AccentColorPicker() {
  const [selected, setSelected] = useState<AccentColorId>(() => accentOption(document.documentElement.dataset.accent).id);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.settings.get()
      .then((settings) => { if (!cancelled && settings?.accentColor) setSelected(accentOption(settings.accentColor).id); })
      .catch(() => { /* keep the applied accent */ });
    return () => { cancelled = true; };
  }, []);

  const choose = (id: AccentColorId) => {
    setSelected(applyAccentColor(id));
    void window.electronAPI.settings.set({ accentColor: id }).catch((error) => {
      console.error('[AccentColorPicker] Failed to save accent colour:', error);
    });
  };

  return (
    <div className="space-y-3" data-accent-picker>
      <div className="flex items-center gap-2">
        <Palette size={14} className="text-accent-text" />
        <h3 className="text-[11px] font-medium uppercase tracking-[0.04em] text-fg-4">Accent colour</h3>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        {ACCENT_COLORS.map((option) => {
          const active = option.id === selected;
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => choose(option.id)}
              title={option.label}
              aria-label={`${option.label} accent`}
              aria-pressed={active}
              data-accent-option={option.id}
              className={`flex h-6 w-6 items-center justify-center rounded-full transition-shadow ${
                active ? 'shadow-[0_0_0_2px_#0F0F0F,0_0_0_3.5px_rgba(255,255,255,0.7)]' : 'hover:shadow-[0_0_0_2px_#0F0F0F,0_0_0_3.5px_rgba(255,255,255,0.25)]'
              }`}
              style={{ backgroundColor: `rgb(${option.rgb})` }}
            >
              {active && <Check size={12} strokeWidth={3} className="text-black/70" />}
            </button>
          );
        })}
        <span className="ml-1 text-[12px] text-fg-3">{accentOption(selected).label}</span>
      </div>
    </div>
  );
}
