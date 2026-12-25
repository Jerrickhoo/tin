import { useSyncExternalStore } from 'react'
import { getTexture, setTexture, subscribeTexture } from '../../lib/texture'
import { getTheme, setTheme, subscribeTheme, THEME_PRESETS } from '../../lib/theme'

/** These themes have no background texture, so there is nothing to reduce. */
const FLAT_THEMES: string[] = ['amber', 'sea-glass', 'iris', 'port', 'citron']

export function AppearanceSection() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme)
  const texture = useSyncExternalStore(subscribeTexture, getTexture, getTexture)

  return (
    <>
      <fieldset>
        <legend className="mb-3 text-sm text-ink-soft">Pick a theme for this device.</legend>
        <div className="grid grid-cols-3 gap-x-3 gap-y-4 max-[340px]:grid-cols-2 sm:grid-cols-4">
          {THEME_PRESETS.map((preset) => (
            <label key={preset.id} className="theme-option relative min-w-0 cursor-pointer">
              <input
                type="radio"
                name="color-theme"
                value={preset.id}
                checked={theme === preset.id}
                onChange={() => setTheme(preset.id)}
                className="peer sr-only"
                aria-label={preset.name}
                aria-describedby={`theme-${preset.id}-description`}
              />
              <span className="theme-option-frame block border-2 border-transparent p-1 peer-checked:border-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">
                <span data-theme={preset.id} aria-hidden="true" className="theme-preview">
                  <span className="theme-preview-rail">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="theme-preview-content">
                    <span className="theme-preview-heading" />
                    <span className="theme-preview-card">
                      <span />
                      <span />
                    </span>
                    <span className="theme-preview-button" />
                  </span>
                </span>
              </span>
              <span className="mt-1.5 flex items-center justify-center gap-1 text-sm text-ink-soft peer-checked:font-semibold peer-checked:text-ink">
                {preset.name}
                {theme === preset.id && (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="size-4 shrink-0 text-accent"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="m5 12 5 5 9-10" />
                  </svg>
                )}
              </span>
              <span id={`theme-${preset.id}-description`} className="sr-only">
                {preset.description}
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {!FLAT_THEMES.includes(theme) && (
        <label className="card flex cursor-pointer items-center justify-between gap-3 p-4">
          <span>
            Reduce texture
            <span className="mt-0.5 block text-sm text-ink-mute">
              A flatter look with fewer screen effects.
            </span>
          </span>
          <input
            type="checkbox"
            checked={texture === 'reduced'}
            onChange={(event) => setTexture(event.target.checked ? 'reduced' : 'full')}
            className="size-5 shrink-0 accent-[var(--color-accent)]"
          />
        </label>
      )}
    </>
  )
}
