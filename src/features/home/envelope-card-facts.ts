import { formatPHP } from '../../lib/money'

export interface EnvelopeCardFact {
  key: string
  text: string
  className: string
}

export function buildEnvelopeCardFacts(params: {
  red: boolean
  perDay: number
  showRate: boolean
  spentTodayCentavos: number
  balanceCentavos: number
}): EnvelopeCardFact[] {
  const facts: EnvelopeCardFact[] = []

  if (params.red) {
    facts.push({ key: 'over', text: 'overdrawn', className: 'text-neg' })
  } else if (params.balanceCentavos > 0 && params.balanceCentavos <= 5_000) {
    facts.push({
      key: 'low-balance',
      text: `Low balance — only ${formatPHP(params.balanceCentavos)} left`,
      className: 'whitespace-nowrap text-warn',
    })
  }

  if (params.showRate) {
    facts.push({
      key: 'rate',
      text: `${formatPHP(params.perDay)}/day`,
      className: 'whitespace-nowrap font-semibold text-ink',
    })
  }

  if (params.spentTodayCentavos > 0) {
    facts.push({
      key: 'today',
      text: `${formatPHP(params.spentTodayCentavos)} today`,
      className: 'whitespace-nowrap text-ink-soft',
    })
  }

  return facts
}
