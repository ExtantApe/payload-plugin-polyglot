import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { dropLegacyMemoryIndex, memoryKey, polyglotPlugin, syncAll, translateDocument, type Item, type Translator } from '../src/index.js'

/** Made-up install with two sites (`site` on each page), a fake translator and the memory layers turned on. */
let payload: Payload
let mongo: MongoMemoryReplSet
let calls: { locale: string; texts: string[] }[] = []
let batches: string[][] = []
const translator: Translator = {
  translate: async ({ locale, items }) => {
    calls.push({ locale, texts: items.map((i) => i.text) })
    return new Map(items.map((i: Item) => [i.key, `[${locale}] ${i.text}`]))
  },
  batch: async (requests) => {
    batches.push(requests.flatMap((r) => r.items.map((i) => i.text)))
    return requests.map((r) => new Map(r.items.map((i) => [i.key, `[${r.locale}] ${i.text}`])))
  },
}
let readRule: (args: { req: unknown }) => unknown = () => true
let deleteRule: (args: { req: unknown }) => unknown = () => true

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('polyglot-scope'), ensureIndexes: true }),
      localization: { locales: ['en', 'es'], defaultLocale: 'en', fallback: true },
      admin: { user: 'users' },
      collections: [
        { slug: 'users', auth: true, fields: [] },
        { slug: 'pages', versions: { drafts: true }, fields: [{ name: 'title', type: 'text', required: true, localized: true }, { name: 'site', type: 'text' }] },
      ],
      plugins: [
        polyglotPlugin({
          collections: { pages: ['title'] },
          translator,
          onPublish: false,
          memoryScope: ({ doc }) => {
            if (doc.site === 'boom') throw new Error('no site here')
            if (doc.site === 'blank') return ''
            return (doc.site as string | undefined) ?? null
          },
          memoryAccess: { read: (a) => readRule(a) as never, delete: (a) => deleteRule(a) as never },
        }),
      ],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

type Row = { key: string; scope?: string | null; text: string; source: string; locale: string }
const rowsOf = async (source: string) =>
  ((await payload.find({ collection: 'polyglot-memory' as never, where: { source: { equals: source } }, pagination: false, overrideAccess: true })).docs as unknown as Row[]).map((r) => ({ ...r, scope: r.scope || null }))
const page = async (title: string, site?: string) =>
  String((await payload.create({ collection: 'pages' as never, data: { title, ...(site !== undefined ? { site } : {}), _status: 'published' } as never })).id)
const seed = (source: string, text: string, scope?: string) =>
  payload.create({ collection: 'polyglot-memory' as never, data: { key: memoryKey('es', source), locale: 'es', source, text, ...(scope ? { scope } : {}) } as never, overrideAccess: true })
const titleEs = async (id: string) => ((await payload.findByID({ collection: 'pages' as never, id, locale: 'es', depth: 0 })) as unknown as { title: string }).title
const status = (p: unknown) => (p as Promise<unknown>).then(() => 200, (e: { status?: number }) => e.status ?? 500)
const admin = { id: 'a1', collection: 'users' }

describe('memory layers (2026-12-03)', () => {
  it('a site entry beats a base entry for that site, and the base serves everyone else', async () => {
    await seed('Layer winner', 'base text')
    await seed('Layer winner', 'site A text', 'A')
    calls = []
    const a = await page('Layer winner', 'A')
    const b = await page('Layer winner', 'B')
    await translateDocument(payload, 'pages', a)
    await translateDocument(payload, 'pages', b)
    expect(await titleEs(a)).toBe('site A text')
    expect(await titleEs(b)).toBe('base text')
    expect(calls).toEqual([])
  })

  it('writes no site row when the base already has the sentence', async () => {
    await seed('Base only', 'from the base')
    calls = []
    const id = await page('Base only', 'A')
    await translateDocument(payload, 'pages', id)
    expect(await titleEs(id)).toBe('from the base')
    expect(calls).toEqual([])
    expect((await rowsOf('Base only')).map((r) => r.scope)).toEqual([null])
  })

  it('a miss writes to the document scope, and the other site translates it again for its own layer', async () => {
    calls = []
    const a = await page('Fresh sentence', 'A')
    await translateDocument(payload, 'pages', a)
    expect((await rowsOf('Fresh sentence')).map((r) => r.scope)).toEqual(['A'])
    const b = await page('Fresh sentence', 'B')
    await translateDocument(payload, 'pages', b)
    expect((await rowsOf('Fresh sentence')).map((r) => r.scope).sort()).toEqual(['A', 'B'])
    expect(calls.length).toBe(2)
  })

  it('a null scope writes to the base, and an empty string counts as null', async () => {
    const hub = await page('Hub sentence')
    await translateDocument(payload, 'pages', hub)
    expect((await rowsOf('Hub sentence')).map((r) => r.scope)).toEqual([null])
    const blank = await page('Blank scope sentence', 'blank')
    await translateDocument(payload, 'pages', blank)
    const rows = await payload.find({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Blank scope sentence' } }, overrideAccess: true })
    expect(rows.docs).toHaveLength(1)
    expect((rows.docs[0] as unknown as Row).scope ?? null).toBeNull()
  })

  it('stores the same key under two scopes and refuses a second base row', async () => {
    await seed('Index check', 'one', 'A')
    await seed('Index check', 'two', 'B')
    await seed('Index check', 'base')
    expect((await rowsOf('Index check')).map((r) => r.scope).sort()).toEqual(['A', 'B', null])
    expect(await status(seed('Index check', 'again'))).not.toBe(200)
    expect(await status(seed('Index check', 'again', 'A'))).not.toBe(200)
    expect(await rowsOf('Index check')).toHaveLength(3)
  })

  it('a throwing scope writes nothing to any layer and translates nothing', async () => {
    calls = []
    const id = await page('Boom sentence', 'boom')
    const result = await translateDocument(payload, 'pages', id)
    expect(result.failed).toEqual(['es'])
    expect(result.translated).toEqual([])
    expect(calls).toEqual([])
    expect(await rowsOf('Boom sentence')).toEqual([])
  })

  it('a throwing scope still reads the base', async () => {
    await seed('Boom with base', 'base answer')
    const id = await page('Boom with base', 'boom')
    const result = await translateDocument(payload, 'pages', id)
    expect(result.translated).toEqual(['es'])
    expect(await titleEs(id)).toBe('base answer')
    expect(await rowsOf('Boom with base')).toHaveLength(1)
  })

  it('a batch sends a sentence two sites need once, then writes one row per site', async () => {
    batches = []
    calls = []
    await page('Shared batch sentence', 'A')
    await page('Shared batch sentence', 'B')
    await page('Only A batch sentence', 'A')
    const report = await syncAll(payload, { useBatch: true })
    expect(report.failed).toBe(0)
    const sentence = batches.flat().filter((t) => t === 'Shared batch sentence')
    expect(sentence).toHaveLength(1)
    expect(batches.flat()).toContain('Only A batch sentence')
    expect(calls).toEqual([])
    expect((await rowsOf('Shared batch sentence')).map((r) => r.scope).sort()).toEqual(['A', 'B'])
    expect((await rowsOf('Only A batch sentence')).map((r) => r.scope)).toEqual(['A'])
  })

  it('a batch skips a site that already has the sentence in the base', async () => {
    batches = []
    await seed('Half known', 'base half')
    await page('Half known', 'A')
    await syncAll(payload, { useBatch: true })
    expect(batches.flat()).not.toContain('Half known')
    expect((await rowsOf('Half known')).map((r) => r.scope)).toEqual([null])
  })

  it('limits memory reads and deletes with a Where, and refuses other answers', async () => {
    await seed('Access rows', 'a', 'A')
    await seed('Access rows', 'b', 'B')
    await seed('Access rows', 'c')
    const find = () => payload.find({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Access rows' } }, overrideAccess: false, user: admin as never, pagination: false })
    readRule = () => ({ scope: { in: ['A'] } })
    expect(((await find()).docs as unknown as Row[]).map((r) => r.scope)).toEqual(['A'])
    readRule = () => true
    expect((await find()).docs).toHaveLength(3)
    for (const bad of [() => 'yes', () => false, () => [], () => { throw new Error('x') }]) {
      readRule = bad
      expect(await status(find())).toBe(403)
    }
    expect(await status(payload.find({ collection: 'polyglot-memory' as never, overrideAccess: false, user: null as never }))).toBe(403)
    readRule = () => true
    deleteRule = () => ({ scope: { in: ['B'] } })
    await payload.delete({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Access rows' } }, overrideAccess: false, user: admin as never })
    expect((await rowsOf('Access rows')).map((r) => r.scope).sort()).toEqual(['A', null])
    deleteRule = () => false
    expect(await status(payload.delete({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Access rows' } }, overrideAccess: false, user: admin as never }))).toBe(403)
    expect(await rowsOf('Access rows')).toHaveLength(2)
    expect(await status(payload.create({ collection: 'polyglot-memory' as never, data: { key: 'x', locale: 'es', source: 's', text: 't' } as never, overrideAccess: false, user: admin as never }))).toBe(403)
  })
})

describe('upgrading a memory collection that has the old unique key index', () => {
  it('the old index refuses a second layer until dropLegacyMemoryIndex removes it', async () => {
    const model = (payload.db as unknown as { collections: Record<string, { collection: { createIndex(k: object, o: object): Promise<unknown> } }> }).collections['polyglot-memory']!
    await payload.delete({ collection: 'polyglot-memory' as never, where: { id: { exists: true } }, overrideAccess: true }) // an old install holds one layer only
    await model.collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    await seed('Legacy', 'base legacy')
    expect(await status(seed('Legacy', 'site legacy', 'A'))).not.toBe(200)
    expect(await dropLegacyMemoryIndex(payload)).toBe(true)
    await seed('Legacy', 'site legacy', 'A')
    expect((await rowsOf('Legacy')).map((r) => r.scope).sort()).toEqual(['A', null])
    expect(await dropLegacyMemoryIndex(payload)).toBe(false)
    expect(await status(seed('Legacy', 'again', 'A'))).not.toBe(200) // the pair is still unique
  })
})
