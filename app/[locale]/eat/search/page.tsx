'use client'

import './search.css'
// gb-* design FOUNDATION (Agent 168) — tokens + Material `.ms` icon font.
import '@/app/gb-foundation/gb-tokens.css'
import '@/app/gb-foundation/gb-components.css'
import { useState, useEffect, useCallback, useMemo, Suspense } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { useSearchParams } from 'next/navigation'
import { useRouter } from '@/navigation'
import { formatCuisineList } from '@/lib/categories'
import { formatDistance } from '@/lib/format'
import { useGeolocation } from '@/lib/use-geolocation'
import {
  favOwner, setFavOwner, readFavsForOwner, toggleFavForOwner,
  favEventIsMine, favStorageIsMine, FAV_EVENT,
} from '@/lib/eat-cart'
import { useSession, getSession } from 'next-auth/react'
import { flushSync } from 'react-dom'
import { getRestaurantCover } from '@/lib/food-images'
import {
  recentsOwner, syncRecents, pushRecentFor, clearRecentsFor, purgeLegacyRecents,
  recentsStorageIsMine, visibleRecents, ownerAfterRestore, setRecentsOwner,
  type RecentsState,
} from '@/lib/eat-search-recents'

// ── /eat/search — CONSUMER search screen, re-skinned to the FROZEN CD refs ──────
//
//   · MOBILE  : « Recherche mobile — suggestions au fil de la frappe » (Notion
//               38efd2c9-8146-8135) — idle (recents + popular) / typing (restos
//               + dishes + "all-restaurants" search) / no-match.
//   · DESKTOP : « Recherche DESKTOP (barre unique + carte + filtre Favoris) »
//               (Notion 38efd2c9-8146-81e3) — subbar (filters/sort/count) + 2-col
//               grid + INERT map panel + REAL Favoris filter.
//
// The page renders INSIDE EatShell (rail + topbar). It is a TOP-LEVEL nav tab, so
// on DESKTOP the shell topbar — WITH its AI search input — is shown above: the page
// does NOT draw its own desktop search bar; the query is read from the URL ?q= that
// the topbar routes to. On MOBILE the shell has no search field, so the page keeps
// its own search affordance (the typeahead screen). Layout switch is pure-CSS at
// 900px (search.css). Real data: GET /api/restaurants?q=&category=&sort= + REAL
// favorites (lib/eat-cart). The CD's unsupported filters (open-now / $$ / free-
// delivery / 4.5+ / dietary) have NO backing → rendered INERT/decorative. The AI
// ranking line + the map panel are « à venir » INERT placeholders.

// Popular cuisines (CD "Populaire en ce moment" chips) — mapped to the REAL search
// categories (the CUISINES const drives the ?category= filter, kept from the prior
// build). Each chip launches the corresponding real search.
const CUISINES = [
  { labelKey: 'cuisineItalian', ms: 'local_pizza', q: 'italian' },
  { labelKey: 'cuisineAsian', ms: 'ramen_dining', q: 'asian' },
  { labelKey: 'cuisineBurgers', ms: 'lunch_dining', q: 'burger' },
  { labelKey: 'cuisineHealthy', ms: 'eco', q: 'healthy' },
  { labelKey: 'cuisineSushi', ms: 'set_meal', q: 'sushi' },
  { labelKey: 'cuisineDesserts', ms: 'icecream', q: 'desserts' },
]
// V4-2 : le tri « Note » est retiré — il s'appuyait sur la colonne rating
// FABRIQUÉE (seed, jamais recalculée). Il reviendra avec un vrai agrégat d'avis.
const SORTS = [
  { labelKey: 'sortNewest', value: 'newest' },
  { labelKey: 'sortDelivery', value: 'delivery' },
]
// CD desktop subbar filters that have NO backing data → INERT/decorative. Rendered
// visually (per CD) but they do NOT filter (noted in the report). `veg` carries the
// CD green-on variant class; the rest are neutral chips. NONE are interactive.
const INERT_FILTERS = [
  { labelKey: 'filterOpen', ms: 'schedule', cls: '' },
  { labelKey: 'filterPrice', ms: 'payments', cls: '' },
  { labelKey: 'filterFreeDelivery', ms: 'two_wheeler', cls: '' },
  { labelKey: 'filterVeg', ms: 'eco', cls: 'veg' },
  { labelKey: 'filterTopRated', ms: 'star', cls: '' },
]

interface Restaurant {
  id: string
  name: string
  cuisine: string[]
  rating: number | null // V4-2 : null tant qu'aucun avis réel (l'API gate la colonne fabriquée)
  reviewCount: number
  deliveryTime: number
  minOrder: number
  deliveryFee: number
  deliveryEnabled?: boolean
  coverPhoto?: string
  city: string
  address: string
  distanceKm?: number
}

interface SearchResponse {
  restaurants?: Restaurant[]
  /** Set by the API when the requested category had no hits and the list
   *  fell back to nearest-of-any. Always show alternatives, never empty. */
  categoryHadNoMatch?: boolean
}

// ── REAL recents — PER ACCOUNT (T12). The store lives in lib/eat-search-recents: one
// bucket per stable account id, none for a visitor or an unresolved session, the old
// global key purged and never read, every write re-validated against the declared owner.
// We still record a term only when a search is actually run, and « Effacer » clears it.

// Highlight the typed substring inside a label (CD `<mark>`).
function Highlighted({ text, term }: { text: string; term: string }) {
  const q = term.trim()
  if (!q) return <>{text}</>
  const i = text.toLowerCase().indexOf(q.toLowerCase())
  if (i < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  )
}

// rotating CD thumb tints (visual only) for the mobile result rows
const THUMB_TINTS = ['t1', 't2', 't3']
// rotating CD image tints (visual only) for the desktop cards
const CARD_TINTS = ['t1', 't4', 't3', 't2']

function SearchContent() {
  const t = useTranslations('eat.search')
  const tc = useTranslations('common')
  const tr = useTranslations('eat.restaurant')
  const locale = useLocale()
  const params = useSearchParams()
  const router = useRouter()
  // the geolocation hook is called below, once `favsOwner` exists — see GEO OWNER

  // Desktop query = URL ?q= (the shell topbar routes here). Mobile query = the
  // page's own input, seeded from ?q=. Both drive the SAME real fetch.
  const urlQuery = params.get('q') ?? ''
  const [query, setQuery] = useState(urlQuery)
  const [cuisine, setCuisine] = useState(params.get('cuisine') ?? '')
  const [sort, setSort] = useState('newest') // V4-2 : défaut honnête (ex-'rating' fabriqué)
  // OWNER-STAMPED. Every row carries `distanceKm` measured FROM THIS ACCOUNT'S POSITION
  // (app/api/restaurants/route.ts attaches it per row at 0.1 km resolution and sorts by
  // it), so the response is account content even though the rows themselves are public.
  // Fifty distances to restaurants whose coordinates are public locate the account by
  // multilateration, which is a STRONGER statement about where it was than the single
  // `nearestKm` this lot already gated -- that number is just the minimum of this vector.
  const [resultState, setResultState] = useState<{ owner: string | null; rows: Restaurant[] }>({ owner: null, rows: [] })
  const [fallback, setFallback] = useState(false)
  // RAW: is a request in flight. `loading` is derived from it below, because a frame whose
  // rows belong to another identity must keep the skeleton up rather than claim « nothing ».
  const [fetching, setFetching] = useState(true)

  // Favorites (REAL — lib/eat-cart, PER OWNER), live via FAV_EVENT + cross-tab storage.
  // ── FAVOURITES OWNER, RESOLVED DURING RENDER ───────────────────────────────────
  // The hearts belong to a session, so the identity has to be read in the same render as
  // the session — an effect runs after the frame that has already painted the previous
  // account's hearts. `null` while the session resolves, and null for an authenticated
  // session with no usable id: fail closed.
  const { data: favSession, status: favSessionStatus } = useSession()
  const favLiveUserId = (favSession?.user as { id?: string } | undefined)?.id
  const favsOwner = favOwner(favSessionStatus, favLiveUserId)

  // ── GEO OWNER ──────────────────────────────────────────────────────────────────
  // Gated coords mean no lat/lng of the previous account can reach the search query, on
  // the first frame or on any refetch.
  const { coords } = useGeolocation(favsOwner)
  // see /eat: the query effect is keyed on the two NUMBERS, so a reverse-geocode
  // enrichment of the same position does not re-run the search.
  const lat = coords?.lat ?? null
  const lng = coords?.lng ?? null

  /** RAW — read only through the gate below: the ids AND the owner they were read for. */
  const [favsState, setFavsState] = useState<{ owner: string | null; ids: string[] }>({ owner: null, ids: [] })
  /** The ONLY list this screen may show: this owner's, or none. */
  const favs = favsOwner !== null && favsState.owner === favsOwner ? favsState.ids : NO_FAVS
  const [favFilter, setFavFilter] = useState(false)
  useEffect(() => {
    if (favsOwner === null) {
      // Unknown identity: declare nothing, hold nothing, show nothing.
      setFavOwner(null)
      setFavsState({ owner: null, ids: [] })
      return
    }
    // Declared so the library can REFUSE a write for anyone else — including from a
    // handler this render captured, clicked after the session has moved on.
    setFavOwner(favsOwner)
    const sync = () => setFavsState({ owner: favsOwner, ids: readFavsForOwner(favsOwner) })
    sync()
    // Both events are filtered BY OWNER: another account's change must not even cause a
    // re-read here, and an event that names no owner is foreign (fail closed).
    const onFav = (e: Event) => { if (favEventIsMine(e, favsOwner)) sync() }
    const onStore = (e: StorageEvent) => { if (favStorageIsMine(e, favsOwner)) sync() }
    window.addEventListener(FAV_EVENT, onFav)
    window.addEventListener('storage', onStore)
    return () => {
      window.removeEventListener(FAV_EVENT, onFav)
      window.removeEventListener('storage', onStore)
    }
  }, [favsOwner])

  // ── RECENTS, PER ACCOUNT (T12) ─────────────────────────────────────────────────
  // The owner is the STABLE account id of the live session, resolved during render (same
  // render as the session). null for a visitor, while loading, or without a usable id.
  const recentsOwnerNow = recentsOwner(favSessionStatus, favLiveUserId)
  /** RAW — read only through visibleRecents(): the terms AND the owner they were read for. */
  const [recentsState, setRecentsState] = useState<RecentsState>(EMPTY_RECENTS)
  /** The ONLY list this screen may show: this account's, or none (first frame included). */
  const recents = visibleRecents(recentsState, recentsOwnerNow)
  // The pre-isolation global key: never read, deleted (its content belongs to nobody provable).
  useEffect(() => purgeLegacyRecents(), [])
  useEffect(() => {
    // Declare (or un-declare) the owner FIRST, then hold this owner's terms or nothing.
    setRecentsState(syncRecents(recentsOwnerNow))
    if (recentsOwnerNow === null) return
    const owner = recentsOwnerNow
    // A session check answered AFTER this effect was cleaned up (identity changed) must not
    // re-declare `owner` over the new one.
    let recentsLive = true
    // Another tab: only a change to THIS account's bucket causes a re-read.
    const onStore = (e: StorageEvent) => {
      if (recentsStorageIsMine(e, owner)) setRecentsState(syncRecents(owner))
    }
    // Back/forward cache: hide before the page is frozen, so the snapshot holds no history;
    // on restore, resume only if a FRESH server session still names this owner.
    const onHide = () => {
      setRecentsOwner(null)
      flushSync(() => setRecentsState(EMPTY_RECENTS))
    }
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return
      setRecentsOwner(null)
      setRecentsState(EMPTY_RECENTS)
      void getSession()
        .then((fresh) => {
          if (recentsLive && ownerAfterRestore(owner, fresh) === owner) setRecentsState(syncRecents(owner))
        })
        .catch(() => { /* stay hidden: fail closed */ })
    }
    window.addEventListener('storage', onStore)
    window.addEventListener('pagehide', onHide)
    window.addEventListener('pageshow', onShow)
    return () => {
      recentsLive = false
      window.removeEventListener('storage', onStore)
      window.removeEventListener('pagehide', onHide)
      window.removeEventListener('pageshow', onShow)
    }
  }, [recentsOwnerNow /* recents-owner-deps */])

  // Keep the page query in sync with the URL ?q= the shell topbar updates.
  useEffect(() => setQuery(urlQuery), [urlQuery])

  // INLINED INTO THE EFFECT, where a cleanup can own it. This was a useCallback called by
  // the effect below, and a useCallback cannot be invalidated: a late response for A,
  // landing after B's had already committed, re-stamped the rows as A's (hiding them from B
  // and pinning B to the skeleton), overwrote B's `fallback` with A's answer, and let an old
  // `finally` close the skeleton while B was still in flight. The stamp decides what may be
  // SEEN; only an invalidated request decides what may be WRITTEN. Inlining also removes
  // the shape of the bug: the request can no longer be started by anything that does not
  // own a cleanup.
  useEffect(() => {
    // Captured before the request leaves; the response is attributed to THIS identity.
    const requestOwner = favsOwner
    let alive = true
    setFetching(true)
    const sp = new URLSearchParams()
    if (query) sp.set('q', query)
    if (cuisine) sp.set('category', cuisine)
    if (lat !== null && lng !== null) {
      sp.set('lat', String(lat))
      sp.set('lng', String(lng))
    } else {
      sp.set('sort', sort)
    }
    sp.set('take', '50')
    void (async () => {
      try {
        const res = await fetch(`/api/restaurants?${sp}`)
        const data: SearchResponse = await res.json()
        if (!alive) return
        setResultState({ owner: requestOwner, rows: data.restaurants ?? [] })
        setFallback(Boolean(data.categoryHadNoMatch))
      } catch {
        if (!alive) return
        setResultState({ owner: requestOwner, rows: [] })
        setFallback(false)
      } finally {
        if (alive) setFetching(false)
      }
    })()
    return () => { alive = false }
    // the identity is a dep: `coords` is already gated, but the rows must be re-attributed
    // too, and the request must not carry the previous account's lat/lng.
  }, [query, cuisine, sort, lat, lng, favsOwner])

  const sortLabel = t(SORTS.find((s) => s.value === sort)?.labelKey ?? 'sortNewest')
  const cycleSort = () => {
    if (coords) return // geo drives the order — sort is inert when location is on
    const i = SORTS.findIndex((s) => s.value === sort)
    setSort(SORTS[(i + 1) % SORTS.length].value)
  }

  const onToggleFav = (id: string) => {
    if (favsOwner === null) return
    if (toggleFavForOwner(favsOwner, id) === null) return   // refused: nothing happened
    setFavsState({ owner: favsOwner, ids: readFavsForOwner(favsOwner) })
  }

  // Submit a free-text term (mobile field / "all restaurants" row / a recent / a chip).
  const submit = (term: string, cat = '') => {
    const tt = term.trim()
    // Recorded for the owner of THIS render; the library refuses it (null) if that is no
    // longer the declared owner — a late write after an identity change changes nothing.
    if (tt && recentsOwnerNow !== null) {
      const next = pushRecentFor(recentsOwnerNow, tt)
      if (next !== null) setRecentsState({ owner: recentsOwnerNow, terms: next })
    }
    setQuery(tt)
    setCuisine(cat)
    // reflect in the URL so the shell topbar + desktop stay in sync
    router.push(tt ? `/eat/search?q=${encodeURIComponent(tt)}` : '/eat/search')
  }

  const meta = useCallback(
    (r: Restaurant) => {
      const base = formatCuisineList(r.cuisine, locale, t('cuisineVaried'))
      if (typeof r.distanceKm === 'number') {
        // Haversine à vol d'oiseau — annoncée comme approximative (lot véracité).
        return `${base} · ${tr('distanceApprox', { distance: formatDistance(r.distanceKm, locale, tc('km')) })}`
      }
      return base
    },
    [locale, t, tc, tr],
  )

  // RENDER-TIME GATE, the same shape as the favourites above it.
  const rowsAreMine = favsOwner !== null && resultState.owner === favsOwner
  const results = rowsAreMine ? resultState.rows : NO_ROWS
  const loading = fetching || !rowsAreMine
  const favCount = useMemo(() => results.filter((r) => favs.includes(r.id)).length, [results, favs])
  const typing = query.trim().length > 0
  const noMatch = typing && !loading && results.length === 0

  return (
    <div className="gb gb-search" data-fav={favFilter ? 'on' : 'off'}>
      {/* ════════════════════════════════════════════════════════════════════
          MOBILE — typeahead screen (CD search-typeahead.html). <900px only.
          ════════════════════════════════════════════════════════════════════ */}
      <div className="se-mobile">
        {/* sticky search header — the page's own mobile search affordance */}
        <div className="search-bar">
          <button className="ms back" onClick={() => router.push('/eat')} aria-label={tc('back')}>
            arrow_back
          </button>
          <form
            className="search-field"
            onSubmit={(e) => {
              e.preventDefault()
              submit(query)
            }}
          >
            <span className="ms" aria-hidden="true">search</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('searchPlaceholder')}
              aria-label={t('title')}
              autoFocus
            />
            {query && (
              <button type="button" className="ms clear" onClick={() => setQuery('')} aria-label={t('clear')}>
                close
              </button>
            )}
          </form>
        </div>

        <div className="panel">
          {loading && typing ? (
            // typing → loading suggestions
            <>
              <div className="grp"><h3>{t('groupRestaurants')}</h3></div>
              {Array.from({ length: 4 }).map((_, i) => (
                <div className="res-skel" key={i}>
                  <span className="sk-thumb" />
                  <div style={{ flex: 1 }}>
                    <div className="sk-line" style={{ width: '55%', marginBottom: 7 }} />
                    <div className="sk-line" style={{ width: '35%' }} />
                  </div>
                </div>
              ))}
            </>
          ) : !typing ? (
            // ===== VIEW A — idle (recents + popular) =====
            <>
              {recents.length > 0 && (
                <>
                  <div className="grp">
                    <h3>{t('recentSearches')}</h3>
                    <button
                      onClick={() => {
                        if (clearRecentsFor(recentsOwnerNow)) setRecentsState({ owner: recentsOwnerNow, terms: [] })
                      }}
                    >
                      {t('clearRecents')}
                    </button>
                  </div>
                  {recents.map((term) => (
                    <button className="row" key={term} onClick={() => submit(term)}>
                      <span className="lead"><span className="ms" aria-hidden="true">history</span></span>
                      <div className="txt"><b>{term}</b></div>
                      <span className="ms up" aria-hidden="true">north</span>
                    </button>
                  ))}
                </>
              )}

              <div className="grp"><h3>{t('popularNow')}</h3></div>
              <div className="chips">
                {CUISINES.map((c) => (
                  <button className="se-chip" key={c.q} onClick={() => submit('', c.q)}>
                    <span className="ms" aria-hidden="true">{c.ms}</span>
                    {t(c.labelKey)}
                  </button>
                ))}
              </div>
            </>
          ) : noMatch ? (
            // ===== VIEW C — no match =====
            <div className="nomatch">
              <div className="nomatch__ico"><span className="ms" aria-hidden="true">search_off</span></div>
              <h2>{t('noMatchTitle')}</h2>
              <p>{t.rich('noMatchBody', { term: query, b: (c) => <b>{c}</b> })}</p>
              <div className="chips" style={{ justifyContent: 'center' }}>
                {CUISINES.slice(0, 3).map((c) => (
                  <button className="se-chip" key={c.q} onClick={() => submit('', c.q)}>
                    <span className="ms" aria-hidden="true">{c.ms}</span>
                    {t(c.labelKey)}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            // ===== VIEW B — typing (real restaurant matches + all-restaurants row) =====
            <>
              <div className="grp"><h3>{t('groupRestaurants')}</h3></div>
              {results.slice(0, 8).map((r, i) => (
                <button className="res" key={r.id} onClick={() => router.push(`/eat/r/${r.id}`)}>
                  <div
                    className={`thumb ${THUMB_TINTS[i % THUMB_TINTS.length]}`}
                    style={
                      r.coverPhoto || getRestaurantCover(r.id)
                        ? { backgroundImage: `url(${r.coverPhoto || getRestaurantCover(r.id)})` }
                        : undefined
                    }
                  />
                  <div className="txt">
                    <b><Highlighted text={r.name} term={query} /></b>
                    <span>{meta(r)}</span>
                  </div>
                  {r.rating != null && (
                    <span className="rating"><span className="ms" aria-hidden="true">star</span>{r.rating.toLocaleString(locale)}</span>
                  )}
                </button>
              ))}

              <div className="grp"><h3>{t('groupSearches')}</h3></div>
              <button className="row" onClick={() => submit(query)}>
                <span className="lead"><span className="ms" aria-hidden="true">search</span></span>
                <div className="txt">
                  <b><mark>{query}</mark></b>
                  <span>{t('inAllRestaurants')}</span>
                </div>
                <span className="ms go" aria-hidden="true">chevron_right</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* ════════════════════════════════════════════════════════════════════
          DESKTOP — subbar + 2-col grid + INERT map panel (CD search-desktop).
          ≥900px only. The shell topbar IS the search bar (no page bar here).
          ════════════════════════════════════════════════════════════════════ */}
      <div className="se-desktop">
        {/* SUBBAR : filters (mostly inert) + REAL Favoris filter + REAL count + REAL sort */}
        <div className="subbar">
          <div className="filters">
            {INERT_FILTERS.map((f) => (
              <span className={`fchip inert ${f.cls}`} key={f.labelKey} aria-hidden="true">
                <span className="ms">{f.ms}</span>
                {t(f.labelKey)}
              </span>
            ))}
            <button
              type="button"
              className={`fchip fav${favFilter ? ' on' : ''}`}
              onClick={() => setFavFilter((v) => !v)}
              aria-pressed={favFilter}
            >
              <span className="ms" aria-hidden="true">favorite</span>
              {t('filterFavorites')}
            </button>
          </div>
          <span className="count">
            <span className="all">
              {query
                ? t.rich('countForQuery', { count: results.length, term: query, b: (c) => <b>{c}</b> })
                : t.rich('countAll', { count: results.length, b: (c) => <b>{c}</b> })}
            </span>
            <span className="favc">{t.rich('countFavs', { count: favCount, b: (c) => <b>{c}</b> })}</span>
          </span>
          <button type="button" className="sort" onClick={cycleSort} disabled={Boolean(coords)}>
            <span className="ms" aria-hidden="true">swap_vert</span>
            <span>{t('sortLabel', { sort: sortLabel })}</span>
          </button>
        </div>

        {/* CONTENT : real results (2 col) + INERT map placeholder */}
        <div className="content">
          <div className="results">
            {/* AI ranking — INERT « à venir » */}
            <div className="ai-line">
              <span className="ms" aria-hidden="true">auto_awesome</span>
              <p>{t('aiRankingBody')}</p>
              <span className="soon">{t('aiSoon')}</span>
            </div>

            {loading ? (
              <div className="grid">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div className="card-skel" key={i}>
                    <div className="sk-img" />
                    <div className="sk-b">
                      <div className="sk-line" style={{ width: '60%' }} />
                      <div className="sk-line" style={{ width: '40%' }} />
                      <div className="sk-line" style={{ width: '50%' }} />
                    </div>
                  </div>
                ))}
              </div>
            ) : results.length === 0 ? (
              <div className="empty">
                <div className="empty__ico"><span className="ms" aria-hidden="true">search_off</span></div>
                <h2>{t('emptyTitle')}</h2>
                <p>{t('emptyDescription')}</p>
              </div>
            ) : (
              <div className="grid">
                {results.map((r, i) => {
                  const fav = favs.includes(r.id)
                  const cover = r.coverPhoto || getRestaurantCover(r.id)
                  return (
                    <article
                      className={`se-card${fav ? ' is-fav' : ''}`}
                      key={r.id}
                      onClick={() => router.push(`/eat/r/${r.id}`)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); router.push(`/eat/r/${r.id}`) } }}
                      role="button"
                      tabIndex={0}
                    >
                      <div
                        className={`card__img ${CARD_TINTS[i % CARD_TINTS.length]}`}
                        style={cover ? { backgroundImage: `url(${cover})` } : undefined}
                      >
                        <button
                          type="button"
                          className={`card__fav${fav ? ' on' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            onToggleFav(r.id)
                          }}
                          aria-label={fav ? t('unfavorite') : t('favorite')}
                          aria-pressed={fav}
                        >
                          <span className="ms" aria-hidden="true">favorite</span>
                        </button>
                      </div>
                      <div className="card__b">
                        <div className="card__row">
                          <b>{r.name}</b>
                          {r.rating != null && (
                            <span className="card__rating"><span className="ms" aria-hidden="true">star</span>{r.rating.toLocaleString(locale)}</span>
                          )}
                        </div>
                        <div className="card__meta">{meta(r)}</div>
                        {/* REAL tag: free delivery. Other CD tags (veg/popular) have no
                            backing data → omitted (decorative-only in the CD mock). */}
                        {r.deliveryEnabled === true && r.deliveryFee === 0 && (
                          <div className="card__tags">
                            <span className="tag tag--free">{tc('free')}</span>
                          </div>
                        )}
                      </div>
                    </article>
                  )
                })}
              </div>
            )}

            {/* category-fallback banner — never empty; show alternatives explicitly */}
            {fallback && cuisine && !loading && results.length > 0 && (
              <div className="ai-line" style={{ marginTop: 18, marginBottom: 0 }}>
                <span className="ms" aria-hidden="true">auto_awesome</span>
                <p>{t('categoryFallbackTitle', { category: t(CUISINES.find((c) => c.q === cuisine)?.labelKey ?? 'cuisineVaried') })}</p>
                <button type="button" className="soon" onClick={() => { setCuisine(''); }}>
                  {t('clearCategory')}
                </button>
              </div>
            )}
          </div>

          {/* MAP PANEL — INERT « à venir » placeholder (faux pins + faux card). No real
              geocoded map yet → decorative, hidden ≤1100px. */}
          <div className="mappanel" aria-hidden="true">
            <span className="map-soon">{t('mapSoon')}</span>
            <div className="mpin act" style={{ top: '34%', left: '42%' }}><div className="b"><span className="ms">star</span>4,8</div><div className="tip" /></div>
            <div className="mpin" style={{ top: '54%', left: '62%' }}><div className="b"><span className="ms">star</span>4,8</div><div className="tip" /></div>
            <div className="mpin" style={{ top: '64%', left: '32%' }}><div className="b"><span className="ms">star</span>4,7</div><div className="tip" /></div>
            <div className="mpin" style={{ top: '44%', left: '74%' }}><div className="b"><span className="ms">star</span>4,6</div><div className="tip" /></div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Stable identity for the fail-closed empty list: a fresh [] per render would churn the
 *  memos that depend on it. Frozen, because every gated render shares the one array. */
const NO_FAVS: string[] = Object.freeze([]) as unknown as string[]
/** Stable identity for the ungated case, so the gate does not re-run every memo below it. */
const NO_ROWS: Restaurant[] = Object.freeze([]) as unknown as Restaurant[]
/** No owner, no terms — the state a page holds before (or instead of) a known account. */
const EMPTY_RECENTS: RecentsState = Object.freeze({ owner: null, terms: [] }) as unknown as RecentsState

export default function ExploreScreen() {
  return (
    <Suspense fallback={<div className="gb gb-search" />}>
      <SearchContent />
    </Suspense>
  )
}
