// Plain sentences for what a rejected draft would change.
import { INTENT_LABELS, intentOf, sumCentavos } from './financial'
import type { FinancialOperation } from './financial-operation'
import { monthLabel } from './dates'
import { formatPHP } from './money'
import { getMoneyTypeLabel } from './money-type'

const day = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
const CLAIMS = {
  expense_reimbursement: 'Reimbursement to collect',
  receivable_principal: 'Money owed to you',
  payable_principal: 'Money you owe',
}

export function draftSummary(
  op: FinancialOperation,
  envelopeName: (id: string) => string = () => 'an envelope',
): string[] {
  const lines = op.rows.map((row) =>
    [
      INTENT_LABELS[intentOf(row)],
      formatPHP(row.amount_centavos),
      envelopeName(row.envelope_id),
      row.money_type ? getMoneyTypeLabel(row.money_type) : 'Not tagged',
      day.format(new Date(row.occurred_at)),
      row.note,
    ]
      .filter(Boolean)
      .join(' · '),
  )
  if (op.action === 'void') lines.push('Void a saved entry')
  if (op.action === 'restore') lines.push('Restore a voided entry')
  if (op.action === 'cancel_claim') lines.push('Cancel a debt or reimbursement')
  if (op.obligation)
    lines.push(
      [
        CLAIMS[op.obligation.type],
        formatPHP(op.obligation.amount_centavos),
        op.obligation.person,
        op.obligation.due_on ? `due ${op.obligation.due_on}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    )
  const budget = op.budget_event
  if (budget?.type === 'assignment') lines.push(`Use this income for ${monthLabel(budget.month)}`)
  if (budget?.type === 'expected')
    lines.push(
      `${budget.state === 'canceled' ? 'Cancel expected money' : 'Expected money'} · ${budget.note || 'Allowance'} · ${formatPHP(budget.amount_centavos)} · ${monthLabel(budget.month)}`,
    )
  if (budget?.type === 'schedule')
    lines.push(
      `Spending days for ${envelopeName(budget.envelope_id)} · ${monthLabel(budget.month)}`,
    )
  for (const event of op.goal_events ?? []) {
    if (event.type === 'goal')
      lines.push(
        `Goal ${event.name} · target ${formatPHP(event.target_centavos)} · ${event.state === 'held' ? 'on hold' : event.state}`,
      )
    if (event.type === 'split')
      lines.push(
        `Share new income across ${event.shares.length} goals in ${envelopeName(event.envelope_id)}`,
      )
    if (event.type === 'rule')
      lines.push(
        `Monthly goal rule · ${event.method === 'fixed' ? formatPHP(event.value) : event.value / 100 + '%'} · day ${event.day} · ${event.state}`,
      )
    if (event.type === 'capture')
      lines.push(
        `Goal share of income · ${formatPHP(sumCentavos(event.allocations.map((a) => a.amount_centavos)))}`,
      )
    if (event.type === 'reserve')
      lines.push(`Set aside ${formatPHP(event.amount_centavos)} for a goal`)
    if (event.type === 'release')
      lines.push(`Take ${formatPHP(event.amount_centavos)} back out of a goal`)
    if (event.type === 'purchase') lines.push('Pay for this from a goal')
    if (event.type === 'occurrence')
      lines.push(
        `Monthly goal amount · ${formatPHP(event.amount_centavos)} · ${monthLabel(event.month)}`,
      )
  }
  for (const event of op.schedule_events ?? []) {
    if (event.type === 'schedule')
      lines.push(
        `${event.name} · ${event.kind} · ${event.state} · starts ${event.start_on} · ${formatPHP(sumCentavos([...event.amounts, ...event.fees]))}`,
      )
    if (event.type === 'occurrence')
      lines.push(
        `Due ${event.due_on} · ${formatPHP(sumCentavos([event.amount_centavos, event.fee_centavos]))}`,
      )
    if (event.type === 'payment')
      lines.push(
        `Pays ${formatPHP(sumCentavos(event.allocations.map((a) => a.amount_centavos)))} of what is due`,
      )
    if (event.type === 'reservation')
      lines.push(`Hold ${formatPHP(event.amount_centavos)} for a payment`)
    if (event.type === 'resolution')
      lines.push(
        event.state === 'open' ? 'Reopen a due payment' : `Mark a due payment ${event.state}`,
      )
  }
  if (op.check)
    lines.push(
      `Balance check · ${getMoneyTypeLabel(op.check.account)} · counted ${formatPHP(op.check.observed_centavos)}`,
    )
  if (op.action === 'import') lines.push('Restore from a backup file')
  return lines
}
