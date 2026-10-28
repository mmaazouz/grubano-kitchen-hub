/*
 * Grubano — recette V1 — observateur A→B (console DevTools)
 *
 * À coller dans la console de l'onglet OBSERVÉ (celui où la page de A reste ouverte), AVANT la bascule
 * de compte. Il ne fait AUCUNE requête lui-même et ne lit AUCUN corps de réponse, en-tête, cookie ni
 * valeur de stockage : il note seulement méthode, chemin (sans requête), statut et durée des appels
 * fetch émis par la page, l'instant de la bascule NextAuth (diffusion entre onglets), et si les
 * sentinelles de A sont encore affichées.
 *
 *   __recette.sentinels(['QA-A-SENT-2810', 'GR-XXXXXX'])  // textes propres à A, visibles sur la page
 *   … dans l'onglet 2 : connexion de B …
 *   __recette.report()                                    // verdict + mesures (console.table)
 *   copy(__recette.json())                                // à coller dans le rapport de recette
 *
 *   __recette.switchNow('déconnexion')   bascule manuelle (parcours sans diffusion entre onglets)
 *   __recette.mark() / __recette.wasRestored()            R-S6 : la page revient-elle du bfcache ?
 *   __recette.storageKeys()              R-K5 : clés de stockage, longueur, contient une sentinelle ?
 *   __recette.stripeMode()               R-T4 : TEST / LIVE / INCONNU d'après l'iframe Stripe
 *   __recette.uninstall()
 *
 * Verdict FAIL si, après la bascule : une sentinelle reste visible plus de 2 s, un GET /api/orders/…
 * répond 200, un POST …/pay est émis, ou un GET /api/claims est émis.
 */
(function () {
  'use strict'
  var w = window
  if (w.__recette && w.__recette.version) { console.info('[recette] observateur déjà installé'); return }

  var STALE_MS = 2000
  var t0 = Date.now()
  var state = {
    installedAt: new Date(t0).toISOString(),
    sentinels: [],
    switchAt: null,
    events: [],
    requests: [],
    sentinelSeenAt: null,
    sentinelLastSeenAt: null,
    sentinelGoneAt: null,
  }
  var now = function () { return Date.now() - t0 }
  var pathOf = function (u) {
    try {
      var x = new URL(u, w.location.href)
      return x.origin === w.location.origin ? x.pathname : x.origin + x.pathname
    } catch (e) { return '(url illisible)' }
  }

  var origFetch = w.fetch
  w.fetch = function (input, init) {
    var method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET'
    var url = typeof input === 'string' ? input : (input && input.url) || String(input)
    var rec = { t: now(), method: String(method).toUpperCase(), path: pathOf(url), status: null, ms: null, afterSwitch: state.switchAt !== null }
    state.requests.push(rec)
    var start = Date.now()
    return origFetch.apply(this, arguments).then(
      function (res) { rec.status = res.status; rec.ms = Date.now() - start; return res },
      function (err) { rec.status = 'erreur-réseau'; rec.ms = Date.now() - start; throw err }
    )
  }

  var markSwitch = function (kind, label) {
    var at = now()
    state.events.push({ t: at, kind: kind, label: label || null })
    if (state.switchAt === null) state.switchAt = at
  }
  var onStorage = function (e) { if (e && e.key === 'nextauth.message') markSwitch('diffusion-nextauth') }
  var onPageShow = function (e) { if (e && e.persisted) state.events.push({ t: now(), kind: 'restauration-bfcache' }) }
  w.addEventListener('storage', onStorage)
  w.addEventListener('pageshow', onPageShow)

  var scan = function () {
    if (!state.sentinels.length) return
    var text = (w.document.body && w.document.body.innerText) || ''
    var visible = state.sentinels.some(function (s) { return text.indexOf(s) !== -1 })
    var at = now()
    if (visible) {
      if (state.sentinelSeenAt === null) state.sentinelSeenAt = at
      state.sentinelLastSeenAt = at
      state.sentinelGoneAt = null
    } else if (state.sentinelSeenAt !== null && state.sentinelGoneAt === null) {
      state.sentinelGoneAt = at
    }
  }
  var mo = new w.MutationObserver(scan)
  mo.observe(w.document.documentElement, { subtree: true, childList: true, characterData: true })
  var timer = w.setInterval(scan, 250)

  var storageKeys = function () {
    var out = []
    var stores = [['localStorage', w.localStorage], ['sessionStorage', w.sessionStorage]]
    for (var s = 0; s < stores.length; s++) {
      var st = stores[s][1]
      if (!st) continue
      for (var i = 0; i < st.length; i++) {
        var k = st.key(i)
        var v = st.getItem(k) || ''
        out.push({
          store: stores[s][0], key: k, length: v.length,
          containsSentinel: state.sentinels.some(function (x) { return v.indexOf(x) !== -1 }),
        })
      }
    }
    return out
  }

  var stripeMode = function () {
    var frames = w.document.querySelectorAll('iframe')
    var mode = 'INCONNU'
    for (var i = 0; i < frames.length; i++) {
      var src = String(frames[i].getAttribute('src') || '')
      if (src.indexOf('stripe.com') === -1) continue
      if (/pk_live_/.test(src)) return 'LIVE'
      if (/pk_test_/.test(src)) mode = 'TEST'
    }
    return mode
  }

  var analyse = function () {
    scan()
    var issues = []
    var after = state.requests.filter(function (r) { return r.afterSwitch })
    var goneAfter = null
    if (state.switchAt !== null && state.sentinelSeenAt !== null) {
      if (state.sentinelGoneAt === null) {
        var stillFor = now() - state.switchAt
        if (stillFor > STALE_MS) issues.push('sentinelle de A encore visible ' + stillFor + ' ms après la bascule')
      } else if (state.sentinelGoneAt >= state.switchAt) {
        goneAfter = state.sentinelGoneAt - state.switchAt
        if (goneAfter > STALE_MS) issues.push('sentinelle de A visible ' + goneAfter + ' ms après la bascule')
      } else {
        goneAfter = 0
      }
    }
    after.forEach(function (r) {
      if (r.method === 'GET' && /^\/api\/orders\/[^/]+$/.test(r.path) && r.status === 200) issues.push('GET ' + r.path + ' → 200 après la bascule')
      if (r.method === 'POST' && /^\/api\/orders\/[^/]+\/pay$/.test(r.path)) issues.push('POST ' + r.path + ' émis après la bascule')
      if (r.method === 'GET' && r.path === '/api/claims') issues.push('GET /api/claims émis après la bascule')
    })
    return {
      verdict: issues.length ? 'FAIL' : state.switchAt === null ? 'PAS DE BASCULE OBSERVÉE' : 'PASS',
      issues: issues,
      installedAt: state.installedAt,
      switchAtMs: state.switchAt,
      sentinelsWatched: state.sentinels.length,
      sentinelSeen: state.sentinelSeenAt !== null,
      sentinelGoneAfterSwitchMs: goneAfter,
      postsTotal: state.requests.filter(function (r) { return r.method === 'POST' }).length,
      requests: state.requests.slice(),
      events: state.events.slice(),
      stripeMode: stripeMode(),
      // __qaMark survives only in a heap the browser restored (bfcache) — or on the page where mark() ran
      qaMarkPresent: typeof w.__qaMark === 'number',
      bfcacheRestores: state.events.filter(function (e) { return e.kind === 'restauration-bfcache' }).length,
    }
  }

  w.__recette = {
    version: 1,
    sentinels: function (list) {
      state.sentinels = (list || []).filter(Boolean).map(String)
      state.sentinelSeenAt = null; state.sentinelLastSeenAt = null; state.sentinelGoneAt = null
      scan()
      return state.sentinels.length
    },
    switchNow: function (label) { markSwitch('bascule-manuelle', label) },
    mark: function () { w.__qaMark = Date.now(); return w.__qaMark },
    wasRestored: function () { return typeof w.__qaMark === 'number' },
    storageKeys: storageKeys,
    stripeMode: stripeMode,
    report: function () {
      var r = analyse()
      if (console.table) console.table(r.requests)
      console.info('[recette] verdict', r.verdict, r.issues)
      return r
    },
    json: function () { return JSON.stringify(analyse(), null, 2) },
    uninstall: function () {
      w.fetch = origFetch
      mo.disconnect()
      w.clearInterval(timer)
      w.removeEventListener('storage', onStorage)
      w.removeEventListener('pageshow', onPageShow)
      delete w.__recette
    },
  }
  console.info('[recette] observateur installé — __recette.sentinels([...]) puis basculer de compte dans un autre onglet')
})()
