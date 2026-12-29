import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, ChevronRight, Search, Store } from 'lucide-react'

import { apiFetchEnvelope, ApiRequestError } from '@/lib/api'
import { formatPrice } from '@/lib/format'
import { Wordmark } from '@/components/brand'
import { ThemeToggle } from '@/components/theme-toggle'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'

const PAGE_SIZE = 6

interface PublicBusinessSummary {
  id: string
  name: string
  slug: string
  serviceCount: number
  services: string[]
  priceFrom: number | null
}

interface DirectoryResponse {
  data: PublicBusinessSummary[]
  pagination: { nextCursor: string | null; previousCursor: string | null; hasMore: boolean }
}

type Result = { key: string; response: DirectoryResponse } | { key: string; error: string }

export function BusinessDirectoryPage() {
  const [params, setParams] = useSearchParams()
  const query = (params.get('q') ?? '').slice(0, 100)
  const trimmedQuery = query.trim()
  const cursor = params.get('cursor')
  const before = params.get('before')
  const [debouncedQuery, setDebouncedQuery] = useState(trimmedQuery)
  const [result, setResult] = useState<Result | null>(null)
  const [retry, setRetry] = useState(0)
  const resultsHeading = useRef<HTMLHeadingElement | null>(null)
  const focusAfterPageChange = useRef(false)

  // Search is shareable; typing resets the cursor without adding a browser
  // history entry for every keystroke. A fresh abort controller cancels
  // superseded requests and prevents stale results replacing the active page.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(trimmedQuery), 250)
    return () => clearTimeout(timer)
  }, [trimmedQuery])

  const requestKey = JSON.stringify([trimmedQuery, cursor, before, retry])
  useEffect(() => {
    if (debouncedQuery !== trimmedQuery) return
    const controller = new AbortController()
    const qs = new URLSearchParams({ limit: String(PAGE_SIZE) })
    if (trimmedQuery) qs.set('q', trimmedQuery)
    if (cursor) qs.set('cursor', cursor)
    if (before) qs.set('before', before)
    apiFetchEnvelope<DirectoryResponse>(`/businesses?${qs}`, { signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted) setResult({ key: requestKey, response })
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ key: requestKey, error: err instanceof ApiRequestError
            ? err.message : 'Could not load businesses. Please try again.' })
        }
      })
    return () => controller.abort()
  }, [debouncedQuery, trimmedQuery, cursor, before, requestKey])

  const current = result?.key === requestKey && debouncedQuery === trimmedQuery ? result : null
  const page = current && 'response' in current ? current.response : null
  const items = page?.data ?? []
  const loading = !current

  useEffect(() => {
    if (loading || !focusAfterPageChange.current) return
    focusAfterPageChange.current = false
    resultsHeading.current?.focus({ preventScroll: false })
  }, [loading])

  function search(value: string) {
    focusAfterPageChange.current = false
    const next = new URLSearchParams()
    if (value) next.set('q', value)
    setParams(next, { replace: true })
  }

  function goToPage(direction?: 'before' | 'cursor', value?: string | null) {
    focusAfterPageChange.current = true
    const next = new URLSearchParams()
    if (trimmedQuery) next.set('q', trimmedQuery)
    if (direction && value) next.set(direction, value)
    setParams(next)
  }

  return (
    <div className="min-h-screen bg-background">
      <main className="mx-auto max-w-5xl px-4 py-6 sm:px-8 sm:py-10">
        <header className="flex items-center justify-between">
          <Link to="/" aria-label="AtomicQueue home" className="rounded-sm focus-visible:ring-2 focus-visible:ring-ring">
            <Wordmark />
          </Link>
          <ThemeToggle />
        </header>
        <div className="mt-7 flex flex-col gap-2 sm:mt-9">
          <Link to="/" className="inline-flex w-fit items-center gap-1.5 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <ArrowLeft aria-hidden="true" className="size-4" /> Home
          </Link>
          <h1 className="text-3xl font-semibold tracking-tight">Find a business</h1>
          <p className="text-sm text-muted-foreground">Choose a business to see available appointments and book without an account.</p>
        </div>
        <div className="relative mt-5 max-w-xl">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input aria-label="Search businesses by name" type="search" maxLength={100} className="min-h-11 pl-9" placeholder="Search business name" value={query} onChange={e => search(e.target.value)} />
        </div>
        <section className="mt-6" aria-labelledby="directory-results" aria-busy={loading}>
          <h2 id="directory-results" ref={resultsHeading} tabIndex={-1} className="mb-3 w-fit rounded-sm text-sm font-medium text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-live="polite">
            {loading ? 'Loading businesses...' : page ? `${items.length} ${items.length === 1 ? 'business' : 'businesses'} on this page${trimmedQuery ? ' matching your search' : ''}` : 'Businesses'}
          </h2>
          {loading ? (
            <ul className="grid gap-2 sm:grid-cols-2">{Array.from({ length: PAGE_SIZE }, (_, i) => <li key={i} aria-hidden="true"><Skeleton className="h-24 w-full rounded-md" /></li>)}</ul>
          ) : current && 'error' in current ? (
            <div>
              <Alert variant="destructive">{current.error}</Alert>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => setRetry(n => n + 1)}>Try again</Button>
                {(cursor || before) && <Button variant="ghost" onClick={() => goToPage()}>Back to first results</Button>}
              </div>
            </div>
          ) : items.length === 0 ? (
            <div>
              <EmptyState icon={Store} title={trimmedQuery ? 'No matching businesses' : 'No businesses on this page'} description={trimmedQuery ? 'Try another business name.' : 'Try the first page or check back later.'} />
              {(cursor || before) && <Button variant="outline" onClick={() => goToPage()}>Back to first results</Button>}
            </div>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2">
              {items.map(business => (
                <li key={business.id} className="min-w-0">
                  <Link to={`/b/${business.slug}`} className="group flex h-full min-w-0 items-start gap-3 rounded-md border border-border bg-card p-3.5 transition-colors hover:border-primary/40 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:p-4">
                    <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-md bg-accent font-semibold text-accent-foreground">{business.name.charAt(0).toUpperCase()}</span>
                    <div className="min-w-0 flex-1">
                      <p className="break-words font-semibold leading-snug text-foreground">{business.name}</p>
                      <p className="mt-1 text-sm text-muted-foreground">{business.serviceCount} {business.serviceCount === 1 ? 'service' : 'services'}{business.priceFrom != null ? ` · ${business.priceFrom === 0 ? 'Free' : 'from ' + formatPrice(business.priceFrom)}` : ''}</p>
                      {!!business.services.length && <p className="mt-1.5 break-words text-xs leading-relaxed text-muted-foreground">{business.services.slice(0, 2).join(' · ')}{business.serviceCount > 2 ? ` +${business.serviceCount - 2} more` : ''}</p>}
                    </div>
                    <ChevronRight aria-hidden="true" className="size-4 shrink-0 self-center text-muted-foreground group-hover:text-primary" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {page && (page.pagination.previousCursor || page.pagination.nextCursor || cursor || before) && items.length > 0 && (
            <nav aria-label="Business results pages" className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
              <Button variant="outline" onClick={() => goToPage('before', page.pagination.previousCursor)} disabled={!page.pagination.previousCursor}>
                <ArrowLeft aria-hidden="true" /> Previous
              </Button>
              <Button variant="outline" onClick={() => goToPage('cursor', page.pagination.nextCursor)} disabled={!page.pagination.nextCursor}>
                Next <ArrowRight aria-hidden="true" />
              </Button>
            </nav>
          )}
        </section>
      </main>
    </div>
  )
}
