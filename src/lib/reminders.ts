import { personalKey } from './local-keys'
import { daysBetweenKeys, fromManilaInput, manilaDayKey, shiftDayKey } from './dates'
import { type EntryRow } from './groups'
import { type LedgerAudit, type Obligation } from './financial'
import { projectDebts } from './debts'
import { projectSchedules } from './schedules'
import { BALANCE_REMINDER_KEY, REMINDER_PREFS_KEY } from './local-keys'

export const subscriptionIcons = [
  'Initial',
  'Music',
  'Video',
  'Cloud',
  'Games',
  'Work',
  'Other',
] as const
export const subscriptionColors = ['Lilac', 'Mint', 'Rose', 'Gold'] as const
export const reminderTiming = [
  'Default',
  'On due date',
  '1 day before',
  '3 days before',
  '7 days before',
  'Off',
] as const
export interface SubscriptionPreference {
  icon: (typeof subscriptionIcons)[number]
  color: (typeof subscriptionColors)[number]
  timing: (typeof reminderTiming)[number]
}
export const defaultSubscriptionPreference: SubscriptionPreference = {
  icon: 'Initial',
  color: 'Lilac',
  timing: 'Default',
}
export interface ReminderPreferences {
  subscriptions: Record<string, SubscriptionPreference>
  enabled: boolean
  daysBefore: number
  balanceChecks: boolean
  muted: string[]
  snoozed: Record<string, string>
  dismissed: Record<string, string>
  seen: Record<string, string>
}
export interface Reminder {
  id: string
  title: string
  due: string
  href: string
  token: string
  stage: 'Due soon' | 'Due today' | 'Overdue'
}
export function defaultReminderPreferences(): ReminderPreferences {
  return {
    subscriptions: {},
    enabled: true,
    daysBefore: 3,
    balanceChecks: false,
    muted: [],
    snoozed: {},
    dismissed: {},
    seen: {},
  }
}
export function readReminderPreferences(owner: string): ReminderPreferences {
  const defaults = defaultReminderPreferences()
  try {
    const raw = localStorage.getItem(personalKey(REMINDER_PREFS_KEY))
    if (!raw)
      return {
        ...defaults,
        balanceChecks: localStorage.getItem(personalKey(BALANCE_REMINDER_KEY)) === '1',
      }
    const saved = JSON.parse(raw)
    if (saved.owner !== owner || !saved.preferences) return defaults
    const p = saved.preferences
    const records = (v: unknown): Record<string, string> =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? (Object.fromEntries(
            Object.entries(v).filter(
              ([k, value]) => k.length < 200 && typeof value === 'string' && value.length < 200,
            ),
          ) as Record<string, string>)
        : {}
    return {
      subscriptions: Object.fromEntries(
        Object.entries(p.subscriptions ?? {}).filter(([id, v]) => {
          const value = v as SubscriptionPreference
          return (
            /^[a-f0-9-]{36}$/i.test(id) &&
            value &&
            subscriptionIcons.includes(value.icon) &&
            subscriptionColors.includes(value.color) &&
            reminderTiming.includes(value.timing)
          )
        }),
      ) as Record<string, SubscriptionPreference>,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : true,
      daysBefore: [0, 1, 3, 7].includes(p.daysBefore) ? p.daysBefore : 3,
      balanceChecks: p.balanceChecks === true,
      muted: Array.isArray(p.muted) ? p.muted.filter((s: unknown) => typeof s === 'string') : [],
      snoozed: records(p.snoozed),
      dismissed: records(p.dismissed),
      seen: records(p.seen),
    }
  } catch {
    return defaults
  }
}
export function writeReminderPreferences(owner: string, preferences: ReminderPreferences): boolean {
  try {
    localStorage.setItem(personalKey(REMINDER_PREFS_KEY), JSON.stringify({ owner, preferences }))
    window.dispatchEvent(new Event('tin-reminders-changed'))
    return true
  } catch {
    return false
  }
}

/** Pure projection: reminders never issue financial commands or infer payment. */
export function reminderCandidates(
  rows: readonly EntryRow[],
  obligations: readonly Obligation[],
  audit: readonly LedgerAudit[],
  now: Date,
  preferences: ReminderPreferences,
): Reminder[] {
  const today = manilaDayKey(now)
  const result: Reminder[] = []
  function add(
    id: string,
    title: string,
    due: string,
    href: string,
    revision: string,
    daysBefore = preferences.daysBefore,
  ) {
    if (!fromManilaInput(due) || due > shiftDayKey(today, daysBefore)) return
    const stage = due < today ? 'Overdue' : due === today ? 'Due today' : 'Due soon'
    result.push({ id, title, due, href, stage, token: `${due}:${stage}:${revision}` })
  }
  for (const d of projectDebts(obligations, rows)) {
    if (d.remaining && d.obligation.due_on)
      add(
        `debt:${d.obligation.id}`,
        `${d.direction} · ${d.obligation.person ?? 'Unnamed'}${d.obligation.type === 'expense_reimbursement' ? ' · Reimbursement' : ''}`,
        d.obligation.due_on,
        `/debts?debt=${d.obligation.id}`,
        String(d.remaining),
      )
  }
  for (const item of projectSchedules(rows, audit, now)) {
    const timing = preferences.subscriptions[item.definition.schedule_id]?.timing
    if (timing === 'Off') continue
    const days =
      !timing || timing === 'Default'
        ? preferences.daysBefore
        : timing === 'On due date'
          ? 0
          : parseInt(timing, 10)
    if (item.remaining && !['paid', 'canceled', 'skipped'].includes(item.status))
      add(
        item.occurrence.key,
        item.definition.name,
        item.occurrence.due_on,
        `/recurring#${item.occurrence.key}`,
        String(item.remaining),
        days,
      )
  }
  if (preferences.balanceChecks) {
    for (const account of ['reallife', 'online']) {
      const last = audit
        .filter(
          (a) =>
            a.action === 'reconcile' &&
            a.details.account === account &&
            typeof a.details.as_of === 'string' &&
            Date.parse(a.details.as_of) <= now.getTime(),
        )
        .map((a) => String(a.details.as_of))
        .sort()
        .at(-1)
      if (!last || daysBetweenKeys(manilaDayKey(new Date(last)), today) >= 30) {
        // Stable identity for a never-checked account, then one identity per actual check.
        add(
          `balance:${account}`,
          `Check ${account === 'reallife' ? 'Cash' : 'Online'} balance`,
          last ? shiftDayKey(manilaDayKey(new Date(last)), 30) : '2000-01-01',
          '/settings#current-money',
          last ?? 'never',
        )
      }
    }
  }
  return result.sort((a, b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id))
}
export function visibleReminders(items: Reminder[], p: ReminderPreferences, now: Date): Reminder[] {
  if (!p.enabled) return []
  const today = manilaDayKey(now)
  return items.filter(
    (r) =>
      !p.muted.includes(r.id) &&
      p.dismissed[r.id] !== r.token &&
      !(fromManilaInput(p.snoozed[r.id] ?? '') && p.snoozed[r.id] > today),
  )
}
