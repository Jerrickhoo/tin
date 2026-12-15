import { SavingsTin, Wordmark } from '../../components/Tin'
import type { ReactNode } from 'react'

export const fieldClass =
  'w-full rounded-xl border border-line bg-base/60 px-4 py-3 text-ink outline-none placeholder:text-ink-mute transition-colors focus:border-accent'

export const buttonClass =
  'press w-full rounded-xl bg-accent px-4 py-3.5 font-display text-[0.6875rem] leading-relaxed text-on-accent shadow-[0_8px_20px_-8px_var(--color-accent)] transition-[opacity,filter] hover:brightness-105 disabled:opacity-50 disabled:shadow-none disabled:hover:brightness-100'

export function AuthShell({
  title,
  children,
  footer,
}: {
  title?: string
  children: ReactNode
  footer?: ReactNode
}) {
  return (
    <main className="auth-screen mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-6 px-6 py-10">
      <header className="auth-heading">
        <h1>
          <span className="sr-only">Tin</span>
          <Wordmark />
        </h1>
        <SavingsTin />
        {title && <p className="auth-title">{title}</p>}
      </header>
      <section className="card p-5">{children}</section>
      {footer && <footer className="text-center text-sm text-ink-mute">{footer}</footer>}
    </main>
  )
}
