import { Link } from 'react-router-dom'
import { ArrowRight, CalendarDays, Check, LockKeyhole, Users } from 'lucide-react'

import { useAuth } from '@/lib/use-auth'
import { Wordmark } from '@/components/brand'
import { Button } from '@/components/ui/button'
import { ThemeToggle } from '@/components/theme-toggle'

const steps = [
  { number: '01', title: 'Find a business', body: 'Choose a service, provider and an available time.' },
  { number: '02', title: 'Confirm your time', body: 'Your time is held for five minutes while you confirm. Join the waitlist if it is full.' },
  { number: '03', title: 'Manage your booking', body: 'Use your booking link to reschedule or cancel within the business policy.' },
]

export function LandingPage() {
  const { status } = useAuth()
  const isAuthed = status === 'authenticated'
  const ownerRoute = isAuthed ? '/dashboard' : '/signup'

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border/80">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-4 py-3 sm:px-8">
          <Link to="/" aria-label="AtomicQueue home" className="shrink-0"><Wordmark /></Link>
          <nav className="flex items-center gap-1.5 sm:gap-2" aria-label="Main navigation">
            <ThemeToggle />
            <Button asChild variant="ghost" size="sm" className="hidden sm:inline-flex">
              <Link to="/manage">Manage booking</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to={isAuthed ? '/dashboard' : '/login'}>{isAuthed ? 'Dashboard' : 'Business log in'}</Link>
            </Button>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 sm:px-8">
        <section className="grid items-center gap-6 py-8 sm:py-12 md:grid-cols-[1.1fr_0.9fr] md:gap-10 lg:py-16" aria-labelledby="landing-title">
          <div>
            <p className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-accent-foreground">
              <span className="size-2 rounded-full bg-primary" aria-hidden="true" /> Appointment booking
            </p>
            <h1 id="landing-title" className="max-w-xl text-[2.35rem] font-semibold leading-[1.08] tracking-tight sm:text-5xl">
              Find a time.<span className="block text-accent-foreground">Make it yours.</span>
            </h1>
            <p className="mt-4 max-w-md text-base leading-relaxed text-muted-foreground sm:text-lg">
              Find a business, choose an open time, and book without creating an account.
            </p>
            <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center">
              <Button asChild size="xl"><Link to="/businesses">Find a business <ArrowRight aria-hidden="true" /></Link></Button>
              <Button asChild variant="outline" size="xl"><Link to="/manage">Manage booking</Link></Button>
            </div>
            <p className="mt-4 text-sm text-muted-foreground">
              Running a business?{' '}
              <Link to={ownerRoute} className="font-semibold text-accent-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                {isAuthed ? 'Go to your dashboard' : 'Set up your schedule'}
              </Link>
            </p>
          </div>
          <figure className="w-full rounded-lg border border-border bg-card p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <figcaption className="flex items-center gap-2 text-sm font-semibold">
                <CalendarDays className="size-5 text-accent-foreground" aria-hidden="true" /> Consultation
              </figcaption>
              <p className="text-xs text-muted-foreground">30 min · Example schedule</p>
            </div>
            <dl className="mt-3 divide-y divide-border">
              <div className="flex items-center justify-between gap-2 py-2.5">
                <dt className="font-semibold tabular-nums">09:00</dt><dd className="text-sm text-muted-foreground">Available</dd>
              </div>
              <div className="-mx-2 flex items-center justify-between gap-2 rounded-sm bg-accent px-2 py-2.5">
                <dt className="flex items-center gap-2 font-semibold tabular-nums"><Check className="size-4 text-accent-foreground" aria-hidden="true" />10:30</dt>
                <dd className="text-sm font-semibold text-accent-foreground">Held for you</dd>
              </div>
              <div className="flex items-center justify-between gap-2 py-2.5">
                <dt className="font-semibold tabular-nums text-muted-foreground">11:00</dt><dd className="text-sm text-muted-foreground">Waitlist</dd>
              </div>
            </dl>
            <div className="mt-2 flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
              <LockKeyhole className="size-4 shrink-0 text-accent-foreground" aria-hidden="true" /> Your selected time is held for five minutes.
            </div>
          </figure>
        </section>

        <section className="border-t border-border py-6 sm:py-8" aria-labelledby="booking-steps">
          <h2 id="booking-steps" className="text-lg font-semibold tracking-tight">How booking works</h2>
          <ol className="mt-3 grid gap-4 sm:grid-cols-3 sm:gap-6">
            {steps.map(({ number, title, body }) => (
              <li key={number} className="flex items-start gap-3">
                <span className="mt-0.5 text-xs font-semibold tabular-nums text-accent-foreground">{number}</span>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold">{title}</h3>
                  <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{body}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
        <section className="flex flex-col gap-3 border-t border-border py-6 sm:flex-row sm:items-center sm:justify-between sm:py-7" aria-labelledby="business-title">
          <div className="flex items-start gap-3">
            <Users className="mt-1 size-5 shrink-0 text-accent-foreground" aria-hidden="true" />
            <div>
              <h2 id="business-title" className="font-semibold">For business owners and front desks</h2>
              <p className="mt-1 max-w-lg text-sm leading-relaxed text-muted-foreground">Manage services, staff, appointments, walk-ins and waitlists from one calendar.</p>
            </div>
          </div>
          <Button asChild variant="outline" className="sm:shrink-0"><Link to={ownerRoute}>{isAuthed ? 'Open dashboard' : 'Create a business'} <ArrowRight aria-hidden="true" /></Link></Button>
        </section>
      </main>
      <footer className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-muted-foreground sm:px-8">
          <Wordmark showGlyph={false} />
          <span>Appointment booking and queue management</span>
        </div>
      </footer>
    </div>
  )
}
