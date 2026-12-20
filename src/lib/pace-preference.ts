import { PACE_LINE_KEY, personalKey } from './local-keys'

// Whether an envelope shows its pace on Home. This follows the envelope itself,
// never its name, so renaming Wants to Luho changes nothing but the name.

type Choices = Record<string, boolean>

export function readPaceChoices(): Choices {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(personalKey(PACE_LINE_KEY)) ?? '{}')
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {}
    return Object.fromEntries(
      Object.entries(saved).filter((entry): entry is [string, boolean] => {
        return typeof entry[1] === 'boolean'
      }),
    )
  } catch {
    return {}
  }
}

/** Returns false when this device could not remember the choice. */
export function savePaceChoice(envelopeId: string, shown: boolean): boolean {
  try {
    localStorage.setItem(
      personalKey(PACE_LINE_KEY),
      JSON.stringify({ ...readPaceChoices(), [envelopeId]: shown }),
    )
    return true
  } catch {
    return false
  }
}

/**
 * Until someone chooses, only the first envelope (Needs) shows its pace. Tin
 * creates the three envelopes in a fixed order and never reorders them, so
 * every device agrees without anything extra to sync.
 */
export function showsPace(
  envelope: { id: string; sort_order: number },
  choices: Choices = {},
): boolean {
  return choices[envelope.id] ?? envelope.sort_order === 0
}
