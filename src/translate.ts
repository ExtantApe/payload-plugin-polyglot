import { createLocalReq, type CollectionSlug, type Payload, type PayloadRequest } from 'payload'

import { fingerprint, memoryKey, textsOf, visitPaths, type Json } from './text.js'
import { translationEnabled } from './access.js'
import { clearStop, loadSettings, recordStop, recordUsage, type Settings } from './settings.js'
import { QuotaExceededError, type DocumentResult, type Item, type ResolvedPolyglot, type StopReason, type TranslateArgs } from './types.js'

type StateRow = { id: string; key: string; locale: string; hash: string; stale?: boolean | null }

export const polyglotOf = (payload: Payload) => payload.config.custom?.polyglot as ResolvedPolyglot

const rulesOf = (o: ResolvedPolyglot) => ({ skip: o.skip, skipKeys: new Set(o.skipKeys) })
const topFields = (o: ResolvedPolyglot, slug: string) => [...new Set((o.collections[slug] ?? []).map((p) => p.split('.')[0]!))]
const stateKey = (collection: string, id: string, locale: string) => `${collection}:${id}:${locale}`
const engineFor = (o: ResolvedPolyglot, locale: string) => o.translatorFor?.(locale) ?? o.translator

/** Is this document one Polyglot translates? */
export function included(o: ResolvedPolyglot, collection: string, doc: Record<string, unknown>) {
  if (!o.collections[collection]) return false
  if (o.include) return o.include({ collection, doc })
  return doc._status === undefined || doc._status === 'published'
}

async function loadSource(payload: Payload, o: ResolvedPolyglot, slug: string, id: string) {
  const doc = (await payload.findByID({
    collection: slug as CollectionSlug,
    id,
    locale: o.defaultLocale as never,
    depth: 0,
    draft: false,
    overrideAccess: true,
    disableErrors: true,
  })) as Record<string, unknown> | null
  if (!doc || !included(o, slug, doc)) return null
  const source = Object.fromEntries(topFields(o, slug).filter((k) => doc[k] !== undefined && doc[k] !== null).map((k) => [k, structuredClone(doc[k]) as Json]))
  const texts = textsOf(source, o.collections[slug]!, rulesOf(o))
  const reviewed = new Set(((doc[o.statusField] as { reviewed?: string[] | null } | undefined)?.reviewed ?? []) as string[])
  const { docs } = await payload.find({
    collection: o.stateSlug as CollectionSlug,
    where: { and: [{ collection: { equals: slug } }, { doc: { equals: id } }] },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  })
  const state = new Map((docs as unknown as StateRow[]).map((r) => [r.locale, r]))
  return { doc, source, texts, hash: fingerprint(texts), state, reviewed }
}

async function saveState(payload: Payload, o: ResolvedPolyglot, collection: string, id: string, locale: string, hash: string, stale: boolean, existing?: StateRow) {
  const data = { key: stateKey(collection, id, locale), collection, doc: id, locale, hash, stale, at: new Date().toISOString() }
  if (existing) await payload.update({ collection: o.stateSlug as CollectionSlug, id: existing.id, data: data as never, overrideAccess: true })
  else await payload.create({ collection: o.stateSlug as CollectionSlug, data: data as never, overrideAccess: true })
}

/**
 * Does this document have unpublished changes? With drafts on, Payload builds every update from the newest version,
 * so any write of ours while a newer draft exists would carry that draft's content with it, and a `published` write
 * would put it live. True when the newest version is not a published one, and when the check itself fails (fail
 * closed). False for collections without drafts and for documents with no versions yet (Payload then updates the
 * saved document itself).
 */
export async function hasPendingDraft(payload: Payload, collection: string, id: string): Promise<boolean> {
  const drafts = payload.collections[collection as CollectionSlug]?.config.versions?.drafts
  if (!drafts) return false
  try {
    const { docs } = await payload.findVersions({
      collection: collection as CollectionSlug,
      where: { and: [{ parent: { equals: id } }, { latest: { equals: true } }] },
      sort: '-updatedAt',
      limit: 1,
      depth: 0,
      // With per-locale publishing the status is one value per language, and a draft in any of them counts.
      locale: 'all',
      overrideAccess: true,
    })
    const latest = docs[0] as { version?: { _status?: unknown } } | undefined
    if (!latest) return false
    const status = latest.version?._status
    const all = status && typeof status === 'object' ? Object.values(status) : [status]
    return !all.length || all.some((s) => s !== 'published')
  } catch (err) {
    payload.logger.warn({ err, collection }, 'Polyglot: could not check for unpublished changes; the document is held')
    return true
  }
}

/** Takes the "Reviewed by a human" mark off these languages. The plugin's own write: no hooks of ours run on it. */
async function clearReviews(payload: Payload, o: ResolvedPolyglot, collection: string, id: string, doc: Record<string, unknown>, locales: string[]) {
  const left = (((doc[o.statusField] as { reviewed?: string[] | null } | undefined)?.reviewed ?? []) as string[]).filter((l) => !locales.includes(l))
  await payload.update({
    collection: collection as CollectionSlug,
    id,
    locale: o.defaultLocale as never,
    data: { [o.statusField]: { reviewed: left }, ...(doc._status ? { _status: doc._status } : {}) } as never,
    overrideAccess: true,
    context: { polyglot: true },
  })
}

/** Which memory layer a document uses: a scope id, or null for the shared base. `ok: false` when the host's callback threw. */
export type Layer = { scope: string | null; ok: boolean }

/** A scope id with its surrounding spaces trimmed; null for anything that is not a string or is empty or only spaces. */
export const normalizeScope = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

/**
 * The memory layer of one document. With no `memoryScope` it is always the base. The callback may answer a scope id (spaces
 * around it are trimmed), or `null` or `undefined` for the base. A throw, or any other answer (an empty or
 * whitespace-only string, a number, an object, an array, a boolean), means the
 * layer is unknown: the base is read but nothing may be written for this document (`ok: false`), so one site's text never
 * reaches the shared layer by accident.
 */
export async function layerOf(payload: Payload, o: ResolvedPolyglot, collection: string, doc: Record<string, unknown>): Promise<Layer> {
  if (!o.memoryScope) return { scope: null, ok: true }
  try {
    const answer: unknown = await o.memoryScope({ collection, doc })
    if (answer === null || answer === undefined) return { scope: null, ok: true }
    const scope = normalizeScope(answer)
    if (scope !== null) return { scope, ok: true }
    payload.logger.warn({ collection, answered: typeof answer }, 'Polyglot: memoryScope answered something other than a scope id, null or undefined (an empty string included); nothing is written to memory for this document')
  } catch (err) {
    payload.logger.warn({ err, collection }, 'Polyglot: memoryScope failed; nothing is written to memory for this document')
  }
  return { scope: null, ok: false }
}

/**
 * Translations known in memory for these texts in one language. A scope reads its own layer and the base, and its own
 * entry wins; no scope reads the base only.
 */
async function recall(payload: Payload, o: ResolvedPolyglot, locale: string, texts: string[], scope: string | null = null) {
  const known = new Map<string, string>()
  if (!texts.length) return known
  const keyIn = { key: { in: texts.map((t) => memoryKey(locale, t)) } }
  const { docs } = await payload.find({
    collection: o.memorySlug as CollectionSlug,
    where: scope ? { and: [keyIn, { or: [{ scope: { equals: scope } }, { scope: { equals: null } }] }] } : { and: [keyIn, { scope: { equals: null } }] },
    pagination: false,
    depth: 0,
    overrideAccess: true,
    select: { key: true, text: true, scope: true } as never,
  })
  const rows = docs as unknown as { key: string; text: string; scope?: string | null }[]
  const byKey = new Map<string, string>()
  for (const r of rows) if (!r.scope) byKey.set(r.key, r.text)
  for (const r of rows) if (r.scope) byKey.set(r.key, r.text) // the scope's own entry wins
  for (const t of texts) {
    const hit = byKey.get(memoryKey(locale, t))
    if (hit) known.set(t, hit)
  }
  return known
}

async function remember(payload: Payload, o: ResolvedPolyglot, locale: string, scope: string | null, pairs: [string, string][]) {
  for (const [source, text] of pairs)
    await payload
      .create({
        collection: o.memorySlug as CollectionSlug,
        data: { key: memoryKey(locale, source), locale, source, text, ...(scope ? { scope } : {}) } as never,
        overrideAccess: true,
      })
      .catch((err) => payload.logger.warn({ err, locale, scope }, 'Polyglot: could not save a translation to memory (already there, or an old unique index on key); the request goes on')) // never fails the request
}

type MongoIndex = { name: string; key: Record<string, number>; unique?: boolean }
type MongoModel = { collection: { indexes(): Promise<MongoIndex[]>; dropIndex(name: string): Promise<unknown> } }

const mongoModel = (payload: Payload): MongoModel | undefined => (payload.db as unknown as { collections?: Record<string, MongoModel> }).collections?.[polyglotOf(payload).memorySlug]

/** MongoDB's answer for a missing index (code 27, IndexNotFound) or a missing collection (code 26). */
const gone = (err: unknown) => {
  const e = err as { code?: number; codeName?: string; message?: string } | null
  return e?.code === 27 || e?.code === 26 || e?.codeName === 'IndexNotFound' || e?.codeName === 'NamespaceNotFound' || /index not found/i.test(e?.message ?? '')
}

const legacyIndexOf = async (model: MongoModel) => {
  try {
    return (await model.collection.indexes()).find((i) => i.unique && Object.keys(i.key).length === 1 && i.key.key !== undefined)
  } catch (err) {
    if (gone(err)) return undefined
    throw err
  }
}

/** Is the old one-field unique index on `key` still on the memory collection? False off MongoDB. */
export async function hasLegacyMemoryIndex(payload: Payload): Promise<boolean> {
  const model = mongoModel(payload)
  return model ? Boolean(await legacyIndexOf(model)) : false
}

/**
 * Drop the old one-field unique index on `key` from a memory collection made before layers existed. Payload creates
 * indexes but never drops them, and the old index would refuse the same sentence in a second layer. Safe to run
 * again and safe to run at the same time as another instance: an index that is already gone (code 27, IndexNotFound)
 * counts as success. Returns true if this call dropped it, false if there was nothing to drop. MongoDB only.
 */
export async function dropLegacyMemoryIndex(payload: Payload): Promise<boolean> {
  const model = mongoModel(payload)
  if (!model) throw new Error('payload-plugin-polyglot: dropLegacyMemoryIndex needs the MongoDB adapter.')
  const old = await legacyIndexOf(model)
  if (!old) return false
  try {
    await model.collection.dropIndex(old.name)
    return true
  } catch (err) {
    if (gone(err)) return false
    throw err
  }
}

/**
 * Start-up step, only when `memoryScope` is set and the adapter is MongoDB: drop the old `key` index, then warn loudly
 * if it is still there. Never throws, so a failed drop cannot stop the site from starting.
 */
export async function ensureMemoryIndexes(payload: Payload): Promise<void> {
  const o = polyglotOf(payload)
  if (!o.memoryScope || !mongoModel(payload)) return
  await dropLegacyMemoryIndex(payload).catch((err) => payload.logger.warn({ err }, 'Polyglot: could not drop the old unique index on the memory collection'))
  const left = await hasLegacyMemoryIndex(payload).catch(() => false)
  if (left)
    payload.logger.error(
      `Polyglot: the old unique index key_1 is still on "${o.memorySlug}". A second scope cannot save its translations (each miss is translated, then not saved). Drop it with dropLegacyMemoryIndex(payload), or db.getCollection('<memory collection>').dropIndex('key_1').`,
    )
}

const CHUNK = 80
const chunks = <T>(list: T[]) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK))
const argsFor = (o: ResolvedPolyglot, s: Settings, locale: string, items: Item[], context?: string): TranslateArgs => ({
  locale,
  items,
  context,
  sourceLocale: o.defaultLocale,
  keep: [...new Set([...o.keep, ...s.keep])],
  instructions: s.instructions,
  glossary: s.glossary.filter((g) => g.locale === locale).map(({ term, translation }) => ({ term, translation })),
})
const localesOf = (o: ResolvedPolyglot, s: Settings, wanted?: string[]) => (wanted ?? o.locales).filter((l) => !s.skipLocales.has(l))

/** A per-run character budget (free tiers). */
export class Budget {
  used = 0
  constructor(private readonly max?: number) {}
  allows(chars: number) {
    return this.max === undefined || this.used + chars <= this.max
  }
  spend(chars: number) {
    this.used += chars
  }
}

/**
 * Bring one document up to date in every language (or `locales`). Unchanged
 * source costs nothing (the fingerprint matches); known sentences come from
 * memory; only new ones reach the translator. A reviewed language whose source moved on, or that has no fingerprint
 * on record, loses its reviewed mark and is translated again (the old review no longer matches). Languages are written one at a time.
 */
export async function translateDocument(
  payload: Payload,
  collection: string,
  id: string,
  opts: { locales?: string[]; dryRun?: boolean; memoryOnly?: boolean; inRequest?: boolean; budget?: Budget; settings?: Settings } = {},
): Promise<DocumentResult> {
  const o = polyglotOf(payload)
  const settings = opts.settings ?? (await loadSettings(payload, o))
  const result: DocumentResult = { translated: [], upToDate: [], reviewedStale: [], failed: [], pending: [], held: [] }
  const src = await loadSource(payload, o, collection, id)
  if (!src) return result
  const todo: string[] = []
  const cleared: string[] = []
  for (const locale of localesOf(o, settings, opts.locales)) {
    const row = src.state.get(locale)
    if (row?.hash === src.hash) result.upToDate.push(locale)
    else {
      // A review only counts while the fingerprint on record matches the source. A changed source, or no record at
      // all, clears the mark (fail closed) and the language is translated again.
      if (src.reviewed.has(locale)) {
        result.reviewedStale.push(locale)
        cleared.push(locale)
      }
      todo.push(locale)
    }
  }
  // A document with unpublished changes is held: nothing is written, reviews included, so the draft stays a draft and
  // is not lost. Publishing it runs the translation (or the next sweep does).
  if (todo.length && (await hasPendingDraft(payload, collection, id))) return { ...result, reviewedStale: [], held: todo }
  if (opts.dryRun) return { ...result, pending: todo }
  if (cleared.length) await clearReviews(payload, o, collection, id, src.doc, cleared)
  const unique = [...new Set(src.texts)]
  const layer = await layerOf(payload, o, collection, src.doc)
  const context = { ...(o.writeContext?.({ inRequest: Boolean(opts.inRequest) }) ?? {}), polyglot: true }
  let sent = 0
  let recovered = !settings.stop
  try {
    for (const [n, locale] of todo.entries()) {
      try {
        let known = await recall(payload, o, locale, unique, layer.scope)
        const fresh = new Map<string, string>() // paid for in this run, kept even if the memory write fails
        const missing = unique.filter((t) => !known.has(t))
        if (missing.length && !opts.memoryOnly) {
          if (!layer.ok) {
            result.failed.push(locale) // no layer to save into, so nothing is translated
            continue
          }
          const chars = missing.reduce((s, t) => s + t.length, 0)
          if (opts.budget && !opts.budget.allows(chars)) {
            result.pending.push(...todo.slice(n))
            break
          }
          for (const part of chunks(missing)) {
            const items = part.map((text, i) => ({ key: String(i), text }))
            const out = await engineFor(o, locale).translate(argsFor(o, settings, locale, items, o.describe?.(collection)))
            const chars = part.reduce((s, t) => s + t.length, 0)
            opts.budget?.spend(chars)
            sent += chars
            if (!recovered && out.size) {
              recovered = true
              await clearStop(payload, o)
            }
            for (const it of items) if (out.get(it.key)) fresh.set(it.text, out.get(it.key)!)
            await remember(payload, o, locale, layer.scope, items.flatMap((it) => (out.get(it.key) ? [[it.text, out.get(it.key)!] as [string, string]] : [])))
          }
          known = await recall(payload, o, locale, unique, layer.scope)
          for (const [t, x] of fresh) if (!known.has(t)) known.set(t, x)
        }
        if (unique.some((t) => !known.has(t))) {
          ;(opts.memoryOnly ? result.pending : result.failed).push(locale)
          continue
        }
        // Checked again right before each write: translating takes time, and an editor may save a draft meanwhile.
        if (await hasPendingDraft(payload, collection, id)) {
          result.held.push(...todo.slice(n))
          break
        }
        const data = structuredClone(src.source)
        visitPaths(data, o.collections[collection]!, rulesOf(o), (t, set) => set(known.get(t) ?? t))
        await payload.update({
          collection: collection as CollectionSlug,
          id,
          locale: locale as never,
          data: { ...data, ...(src.doc._status ? { _status: 'published' } : {}) } as never,
          overrideAccess: true,
          context,
        })
        await saveState(payload, o, collection, id, locale, src.hash, false, src.state.get(locale))
        result.translated.push(locale)
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          result.pending.push(...todo.slice(n))
          await recordStop(payload, o, error).catch((err) => payload.logger.warn({ err }, 'Polyglot: could not record the stop'))
          throw Object.assign(error, { result })
        }
        payload.logger.error({ err: error, collection, id, locale }, 'Polyglot: translation failed')
        result.failed.push(locale)
      }
    }
  } finally {
    await recordUsage(payload, o, sent).catch((err) => payload.logger.warn({ err }, 'Polyglot: could not record usage'))
  }
  return result
}

export type SyncReport = {
  documents: number
  upToDate: number
  translated: number
  pending: number
  reviewedStale: number
  failed: number
  /** Languages not written because the document has unpublished changes; they are translated when it is published. */
  held: number
  characters: number
  /** `off`: the site's `enabled` didn't answer exactly `true`, so nothing was read or sent. */
  stopped: 'done' | 'budget' | 'quota' | 'paused' | 'off'
  /** With `stopped: 'quota'`: credits, quota or auth (see Translation settings). */
  stopReason?: StopReason
}

/**
 * Find all content and bring it up to date (the sweep). With a translator that
 * has `batch` and `useBatch`, every missing sentence of every language goes in
 * one batch first (cheaper), then documents are written from memory. Stops
 * cleanly at `maxCharactersPerRun` or when the engine's quota is used up; the
 * next run continues. `dryRun` only reports what is pending. Respects the
 * Translation settings (paused, skipped languages, cap); `force` runs even when
 * paused (Translate now).
 */
export async function syncAll(
  payload: Payload,
  opts: { dryRun?: boolean; useBatch?: boolean; limit?: number; collections?: string[]; locales?: string[]; force?: boolean; req?: PayloadRequest } = {},
): Promise<SyncReport> {
  const o = polyglotOf(payload)
  const report: SyncReport = { documents: 0, upToDate: 0, translated: 0, pending: 0, reviewedStale: 0, failed: 0, held: 0, characters: 0, stopped: 'done' }
  // The site's `enabled` decides first, dry runs included. With no request (a cron or script), it gets a local
  // request with no user, from `createLocalReq`. Only an exact `true` goes on; a throw is off.
  if (o.enabled && !(await translationEnabled(o, payload, opts.req ?? ((await createLocalReq({}, payload)) as PayloadRequest)))) {
    payload.logger.info('Polyglot: sweep skipped: translation is off')
    return { ...report, stopped: 'off' }
  }
  const settings = await loadSettings(payload, o)
  if (settings.paused && !opts.force && !opts.dryRun) return { ...report, stopped: 'paused' }
  const budget = new Budget(settings.maxCharactersPerRun ?? o.maxCharactersPerRun)
  const targets: { collection: string; id: string }[] = []
  for (const collection of Object.keys(o.collections).filter((c) => !opts.collections || opts.collections.includes(c))) {
    const { docs } = await payload.find({ collection: collection as CollectionSlug, locale: o.defaultLocale as never, depth: 0, pagination: false, overrideAccess: true, draft: false })
    for (const d of docs as Record<string, unknown>[]) if (included(o, collection, d)) targets.push({ collection, id: String(d.id) })
  }
  const locales = localesOf(o, settings, opts.locales)
  const work = opts.limit ? targets.slice(0, opts.limit) : targets
  const batching = Boolean(opts.useBatch && o.translator.batch && !o.translatorFor && !opts.dryRun)

  if (batching) {
    // locale -> layer -> the texts that layer's documents need
    const missing = new Map<string, Map<string | null, Set<string>>>()
    for (const t of work) {
      const src = await loadSource(payload, o, t.collection, t.id)
      if (!src) continue
      if (await hasPendingDraft(payload, t.collection, t.id)) continue // held; reported by translateDocument below
      const layer = await layerOf(payload, o, t.collection, src.doc)
      if (!layer.ok) continue // reported as failed or pending by translateDocument below
      for (const locale of locales) {
        if (src.state.get(locale)?.hash === src.hash || src.reviewed.has(locale)) continue
        const layers = missing.get(locale) ?? new Map<string | null, Set<string>>()
        const set = layers.get(layer.scope) ?? new Set<string>()
        for (const text of src.texts) set.add(text)
        layers.set(layer.scope, set)
        missing.set(locale, layers)
      }
    }
    const requests: TranslateArgs[] = []
    const askedBy: Map<string, (string | null)[]>[] = []
    for (const [locale, layers] of missing) {
      // Each text goes to the translator once, however many layers need it; one row is written per layer that asked.
      const wanted = new Map<string, (string | null)[]>()
      for (const [scope, set] of layers) {
        const known = await recall(payload, o, locale, [...set], scope)
        for (const text of set) if (!known.has(text)) wanted.set(text, [...(wanted.get(text) ?? []), scope])
      }
      for (const part of chunks([...wanted.keys()])) {
        const chars = part.reduce((s, t) => s + t.length, 0)
        if (!budget.allows(chars)) {
          report.stopped = 'budget'
          break
        }
        budget.spend(chars)
        requests.push(argsFor(o, settings, locale, part.map((text, i) => ({ key: String(i), text }))))
        askedBy.push(new Map(part.map((text) => [text, wanted.get(text)!])))
      }
    }
    if (requests.length) {
      let results: Map<string, string>[]
      try {
        results = await o.translator.batch!(requests)
      } catch (error) {
        if (!(error instanceof QuotaExceededError)) throw error
        await recordStop(payload, o, error)
        return { ...report, stopped: 'quota', stopReason: error.reason, pending: requests.length }
      }
      await recordUsage(payload, o, budget.used)
      if (settings.stop && results.some((m) => m.size)) await clearStop(payload, o)
      for (const [i, r] of requests.entries()) {
        const asked = askedBy[i]!
        const scopes = new Set([...asked.values()].flat())
        for (const scope of scopes)
          await remember(
            payload,
            o,
            r.locale,
            scope,
            r.items.flatMap((it) => (results[i]?.get(it.key) && asked.get(it.text)!.includes(scope) ? [[it.text, results[i]!.get(it.key)!] as [string, string]] : [])),
          )
      }
    }
  }
  for (const t of work) {
    let r: DocumentResult
    try {
      r = await translateDocument(payload, t.collection, t.id, { locales, dryRun: opts.dryRun, memoryOnly: batching, budget: batching ? undefined : budget, settings })
    } catch (error) {
      if (!(error instanceof QuotaExceededError)) throw error
      r = (error as QuotaExceededError & { result: DocumentResult }).result
      report.stopped = 'quota'
      report.stopReason = error.reason
    }
    report.documents++
    report.upToDate += r.upToDate.length
    report.translated += r.translated.length
    report.pending += r.pending.length
    report.reviewedStale += r.reviewedStale.length
    report.failed += r.failed.length
    report.held += r.held.length
    if (report.stopped === 'quota') break
    if (!batching && r.pending.length && !opts.dryRun) report.stopped = 'budget'
  }
  report.characters = budget.used
  return report
}

/** Translation status of one document in one language, for notices: source, reviewed, stale, machine or pending. */
export async function languageStatus(payload: Payload, collection: string, doc: Record<string, unknown>, locale: string) {
  const o = polyglotOf(payload)
  if (locale === o.defaultLocale) return 'source' as const
  const reviewed = (((doc[o.statusField] as { reviewed?: string[] | null } | undefined)?.reviewed ?? []) as string[]).includes(locale)
  const { docs } = await payload.find({
    collection: o.stateSlug as CollectionSlug,
    where: { key: { equals: stateKey(collection, String(doc.id), locale) } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  const row = docs[0] as unknown as StateRow | undefined
  if (reviewed) return row?.stale ? ('stale' as const) : ('reviewed' as const)
  return row ? ('machine' as const) : ('pending' as const)
}

export type CoverageRow = {
  collection: string
  documents: number
  /** Per language: up to date, waiting, reviewed by a human, reviewed but the source changed. */
  locales: Record<string, { translated: number; pending: number; reviewed: number; stale: number }>
}

/** Translation coverage per collection and language (for the admin view and reports). */
export async function coverage(payload: Payload, opts: { collections?: string[] } = {}): Promise<CoverageRow[]> {
  const o = polyglotOf(payload)
  const rows: CoverageRow[] = []
  for (const collection of Object.keys(o.collections).filter((c) => !opts.collections || opts.collections.includes(c))) {
    const row: CoverageRow = { collection, documents: 0, locales: Object.fromEntries(o.locales.map((l) => [l, { translated: 0, pending: 0, reviewed: 0, stale: 0 }])) }
    const { docs } = await payload.find({ collection: collection as CollectionSlug, locale: o.defaultLocale as never, depth: 0, pagination: false, overrideAccess: true, draft: false })
    for (const d of docs as Record<string, unknown>[]) {
      if (!included(o, collection, d)) continue
      const src = await loadSource(payload, o, collection, String(d.id))
      if (!src) continue
      row.documents++
      for (const locale of o.locales) {
        const r = src.state.get(locale)
        const c = row.locales[locale]!
        if (src.reviewed.has(locale)) r && r.hash !== src.hash ? c.stale++ : c.reviewed++
        else if (r?.hash === src.hash) c.translated++
        else c.pending++
      }
    }
    rows.push(row)
  }
  return rows
}
