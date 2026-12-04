import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { configToSchema } from '@payloadcms/graphql'
import { graphql } from 'graphql/index.js'
import { buildConfig, createLocalReq, docAccessOperation, getPayload, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { dropLegacyMemoryIndex, hasLegacyMemoryIndex, memoryKey, polyglotPlugin, syncAll, translateDocument, type Item, type Translator } from '../src/index.js'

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
const WEIRD: Record<string, () => unknown> = {
  blankstr: () => '',
  spaces: () => '   ',
  tabs: () => '\t\n',
  num: () => 5,
  zero: () => 0,
  obj: () => ({ id: 'A' }),
  emptyobj: () => ({}),
  arr: () => ['A'],
  yes: () => true,
  no: () => false,
  rejects: () => Promise.reject(new Error('later')),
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
            if (doc.site === 'undef') return undefined as never
            if (doc.site === 'padded') return '  P  '
            if (typeof doc.site === 'string' && doc.site in WEIRD) return WEIRD[doc.site]!() as never
            return (doc.site as string | undefined) ?? null
          },
          memoryAccess: { read: (a) => readRule(a) as never, delete: (a) => deleteRule(a) as never },
        }),
      ],
    }),
    key: 'polyglot-scope',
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

  it('a null scope writes to the base', async () => {
    const hub = await page('Hub sentence')
    await translateDocument(payload, 'pages', hub)
    expect((await rowsOf('Hub sentence')).map((r) => r.scope)).toEqual([null])
  })

  it('trims spaces around a scope id, so " P " and "P" share one layer', async () => {
    const padded = await page('Padded sentence', 'padded')
    await translateDocument(payload, 'pages', padded)
    expect((await rowsOf('Padded sentence')).map((r) => r.scope)).toEqual(['P'])
    await seed('Padded known', 'p text', 'P')
    calls = []
    const again = await page('Padded known', 'padded')
    await translateDocument(payload, 'pages', again)
    expect(await titleEs(again)).toBe('p text')
    expect(calls).toEqual([])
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

  for (const shape of Object.keys(WEIRD)) {
    it(`a scope answer of "${shape}" is treated as a failure: nothing written, nothing translated, base still read`, async () => {
      calls = []
      const miss = await page(`Weird miss ${shape}`, shape)
      const result = await translateDocument(payload, 'pages', miss)
      expect(result.failed).toEqual(['es'])
      expect(result.translated).toEqual([])
      expect(calls).toEqual([])
      expect(await rowsOf(`Weird miss ${shape}`)).toEqual([])
      await seed(`Weird hit ${shape}`, 'from base')
      const hit = await page(`Weird hit ${shape}`, shape)
      expect((await translateDocument(payload, 'pages', hit)).translated).toEqual(['es'])
      expect(await titleEs(hit)).toBe('from base')
      expect(await rowsOf(`Weird hit ${shape}`)).toHaveLength(1)
    })
  }

  it('an undefined scope answer is the base', async () => {
    const id = await page('Undefined scope sentence', 'undef')
    await translateDocument(payload, 'pages', id)
    expect((await rowsOf('Undefined scope sentence')).map((r) => r.scope)).toEqual([null])
  })

  it('a batch writes nothing for a document whose scope answer is not a string', async () => {
    batches = []
    await page('Weird batch sentence', 'num')
    const report = await syncAll(payload, { useBatch: true })
    expect(batches.flat()).not.toContain('Weird batch sentence')
    expect(await rowsOf('Weird batch sentence')).toEqual([])
    expect(report.pending).toBeGreaterThan(0)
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
  const model = () => (payload.db as unknown as { collections: Record<string, { collection: { createIndex(k: object, o: object): Promise<unknown>; dropIndex(n: string): Promise<unknown> } }> }).collections['polyglot-memory']!
  const clear = () => payload.delete({ collection: 'polyglot-memory' as never, where: { id: { exists: true } }, overrideAccess: true }) // an old install holds one layer only
  const warnings = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).filter((m: string) => m.includes('key_1'))

  it('the old index refuses a second layer until dropLegacyMemoryIndex removes it', async () => {
    await clear()
    await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    await seed('Legacy', 'base legacy')
    expect(await status(seed('Legacy', 'site legacy', 'A'))).not.toBe(200)
    expect(await dropLegacyMemoryIndex(payload)).toBe(true)
    await seed('Legacy', 'site legacy', 'A')
    expect((await rowsOf('Legacy')).map((r) => r.scope).sort()).toEqual(['A', null])
    expect(await dropLegacyMemoryIndex(payload)).toBe(false)
    expect(await status(seed('Legacy', 'again', 'A'))).not.toBe(200) // the pair is still unique
  })

  it('two drops at the same time both finish, and the index is gone', async () => {
    await clear()
    await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    for (let i = 0; i < 5; i++) {
      const results = await Promise.allSettled([dropLegacyMemoryIndex(payload), dropLegacyMemoryIndex(payload), dropLegacyMemoryIndex(payload)])
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
      expect(await hasLegacyMemoryIndex(payload)).toBe(false)
      await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    }
    await dropLegacyMemoryIndex(payload)
  })

  it('counts "index not found" from the database as success', async () => {
    const real = model().collection
    const original = real.dropIndex.bind(real)
    await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    real.dropIndex = async (n: string) => {
      await original(n)
      throw Object.assign(new Error('index not found with name [key_1]'), { code: 27, codeName: 'IndexNotFound' })
    }
    try {
      expect(await dropLegacyMemoryIndex(payload)).toBe(false)
    } finally {
      real.dropIndex = original
    }
    expect(await hasLegacyMemoryIndex(payload)).toBe(false)
  })

  it('other drop errors still surface', async () => {
    const real = model().collection
    const original = real.dropIndex.bind(real)
    await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    real.dropIndex = async () => {
      throw Object.assign(new Error('not authorized'), { code: 13 })
    }
    try {
      await expect(dropLegacyMemoryIndex(payload)).rejects.toThrow('not authorized')
    } finally {
      real.dropIndex = original
      await dropLegacyMemoryIndex(payload)
    }
  })

  it('a second site still gets its translation when the old index refuses the row, and the failed save is logged, not thrown', async () => {
    await clear()
    await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    const spy = vi.spyOn(payload.logger, 'warn')
    try {
      calls = []
      const a = await page('Blocked save sentence', 'A')
      const b = await page('Blocked save sentence', 'B')
      expect((await translateDocument(payload, 'pages', a)).translated).toEqual(['es'])
      expect((await translateDocument(payload, 'pages', b)).translated).toEqual(['es'])
      expect(await titleEs(b)).toBe('[es] Blocked save sentence')
      expect(await rowsOf('Blocked save sentence')).toHaveLength(1)
      expect(spy.mock.calls.some((c) => String(c[1] ?? c[0]).includes('could not save a translation'))).toBe(true)
    } finally {
      spy.mockRestore()
      await dropLegacyMemoryIndex(payload)
    }
  })

  it('start-up drops the old index when a scope is set', async () => {
    const { ensureMemoryIndexes } = await import('../src/translate.js')
    await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    await ensureMemoryIndexes(payload)
    expect(await hasLegacyMemoryIndex(payload)).toBe(false)
  })

  it('start-up logs a loud warning when the index is still there after a failed drop, and does not throw', async () => {
    const { ensureMemoryIndexes } = await import('../src/translate.js')
    const real = model().collection
    const original = real.dropIndex.bind(real)
    await model().collection.createIndex({ key: 1 }, { unique: true, name: 'key_1' })
    real.dropIndex = async () => {
      throw Object.assign(new Error('not authorized'), { code: 13 })
    }
    const err = vi.spyOn(payload.logger, 'error')
    try {
      await expect(ensureMemoryIndexes(payload)).resolves.toBeUndefined()
      expect(warnings(err)).toHaveLength(1)
    } finally {
      err.mockRestore()
      real.dropIndex = original
      await dropLegacyMemoryIndex(payload)
    }
  })

  it('start-up is quiet when the index is already gone', async () => {
    const { ensureMemoryIndexes } = await import('../src/translate.js')
    const err = vi.spyOn(payload.logger, 'error')
    try {
      await ensureMemoryIndexes(payload)
      expect(warnings(err)).toHaveLength(0)
    } finally {
      err.mockRestore()
    }
  })
})

describe('memoryAccess only accepts a Where with a usable condition (2026-12-03)', () => {
  const unusable: [string, unknown][] = [
    ['an empty object', {}],
    ['an empty and', { and: [] }],
    ['an empty or', { or: [] }],
    ['a Date', new Date()],
    ['an and with an empty member', { and: [{}] }],
    ['an or holding an empty and', { or: [{ and: [] }] }],
    ['a nest that ends up empty', { and: [{ or: [{ and: [] }] }] }],
    ['a good condition beside an empty or', { scope: { in: ['A'] }, or: [] }],
    ['a field with no operator', { scope: {} }],
    ['a bare value', { scope: 'A' }],
    ['equals undefined', { scope: { equals: undefined } }],
    ['in undefined', { scope: { in: undefined } }],
    ['in holding undefined', { scope: { in: [undefined] } }],
    ['in holding a good id and undefined', { scope: { in: ['A', undefined] } }],
    ['equals null', { scope: { equals: null } }],
    ['in holding null', { scope: { in: [null] } }],
    ['an empty in list', { scope: { in: [] } }],
    ['undefined inside an and', { and: [{ scope: { equals: undefined } }] }],
    ['undefined inside an or', { or: [{ scope: { in: [undefined] } }, { scope: { in: ['A'] } }] }],
    ['undefined beside a good condition', { source: { equals: 'x' }, scope: { equals: undefined } }],
    ['an upper-case operator', { scope: { EQUALS: 'B' } }],
    ['a mixed-case operator', { scope: { Equals: 'B' } }],
    ['an unknown operator', { scope: { foo: 'B' } }],
    ['an unknown field', { foo: 'B' }],
    ['an unknown field with an operator', { foo: { equals: 'B' } }],
    ['a parsed __proto__ field', JSON.parse('{"__proto__":{"equals":"B"}}')],
    ['a parsed __proto__ operator', JSON.parse('{"scope":{"__proto__":"B"}}')],
    ['a geo operator', { scope: { near: '1,2' } }],
    ['the all operator', { scope: { all: ['B'] } }],
    ['a good operator beside a typo', { scope: { equals: 'B', EQUALS: 'B' } }],
    ['an unknown operator inside an and', { and: [{ scope: { EQUALS: 'B' } }] }],
    ['an unknown operator inside an or', { or: [{ scope: { equals: 'A' } }, { scope: { foo: 'B' } }] }],
    ['a sparse in list', { scope: { in: new Array(1) } }],
    ['an in list with a hole', { scope: { in: [, 'B'] } }],
    ['a sparse and list', { and: new Array(1) }],
    ['an and list with a hole', { and: [, { scope: { equals: 'A' } }] }],
    ['an empty like', { scope: { like: '' } }],
    ['a whitespace like', { scope: { like: ' ' } }],
    ['an empty contains', { scope: { contains: '' } }],
    ['an empty not_like', { scope: { not_like: '' } }],
    ['exists that is not a boolean', { scope: { exists: 'true' } }],
    ['a date field that is not a date', { createdAt: { less_than: 'garbage' } }],
    ['a date field with an empty bound', { createdAt: { greater_than: '' } }],
    ['a date field equals garbage', { createdAt: { equals: 'garbage' } }],
    ['a date field like', { createdAt: { like: 'x' } }],
    ['updatedAt greater_than_equal', { updatedAt: { greater_than_equal: 'x' } }],
    ['a date field in a list', { createdAt: { in: ['garbage'] } }],
    ['a date field equals true', { createdAt: { equals: true } }],
    ['a valid date, since date fields are out', { createdAt: { greater_than: '2026-01-01' } }],
    ['id in a list', { id: { in: ['nope'] } }],
    ['id equals a comma list', { id: { equals: 'a,b' } }],
    ['id equals 0', { id: { equals: 0 } }],
    ['a comparison operator on a text field', { scope: { greater_than: 'A' } }],
    ['a number operand', { scope: { equals: 5 } }],
    ['a boolean operand', { scope: { equals: true } }],
    ['a number in a list', { scope: { in: ['A', 5] } }],
    ['a 100000-character like', { source: { like: 'x'.repeat(100_000) } }],
    ['a 201-character contains', { source: { contains: 'x'.repeat(201) } }],
    ['an object operand', { scope: { equals: { a: 1 } } }],
    ['a Date operand', { scope: { equals: new Date() } }],
    ['null', null],
    ['a string', 'scope'],
    ['a number', 1],
    ['an array holding a Where', [{ scope: { in: ['A'] } }]],
  ]
  const seedAll = async (name: string) => {
    await seed(name, 'a', 'A')
    await seed(name, 'b', 'B')
    await seed(name, 'c')
  }
  const find = (name: string) => payload.find({ collection: 'polyglot-memory' as never, where: { source: { equals: name } }, overrideAccess: false, user: admin as never, pagination: false })

  for (const [label, answer] of unusable) {
    it(`refuses ${label} for reads and deletes, and nothing changes`, async () => {
      const name = `Unusable ${label}`
      await seedAll(name)
      readRule = () => answer
      deleteRule = () => answer
      expect(await status(find(name))).toBe(403)
      expect(await status(payload.delete({ collection: 'polyglot-memory' as never, where: { source: { equals: name } }, overrideAccess: false, user: admin as never }))).toBe(403)
      expect(await rowsOf(name)).toHaveLength(3)
      readRule = () => true
      deleteRule = () => true
    })
  }

  it('accepts a nested Where that has real conditions', async () => {
    await seedAll('Usable nest')
    readRule = () => ({ and: [{ source: { equals: 'Usable nest' } }, { or: [{ scope: { in: ['A'] } }, { scope: { in: ['B'] } }] }] })
    expect(((await find('Usable nest')).docs as unknown as Row[]).map((r) => r.scope).sort()).toEqual(['A', 'B'])
    readRule = () => true
  })

  it('over REST, a signed-in non-admin gets 403 for each unusable answer, reads and deletes, and rows stay', async () => {
    const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
      handleEndpoints({ config: payload.config as never, payloadInstanceCacheKey: 'polyglot-scope', request: new Request(`http://localhost/api${path}`, { method, headers, body }) })
    await payload.create({ collection: 'users' as never, data: { email: 'member@example.test', password: 'made-up-pass-1' } as never, overrideAccess: true })
    const login = await call('POST', '/users/login', { 'content-type': 'application/json' }, JSON.stringify({ email: 'member@example.test', password: 'made-up-pass-1' }))
    const token = ((await login.json()) as { token: string }).token
    expect(token).toBeTruthy()
    const auth = { Authorization: `JWT ${token}` }
    const query = `where[source][equals]=${encodeURIComponent('REST rows')}`
    await seedAll('REST rows')
    // signed out is refused
    expect((await call('GET', `/polyglot-memory?${query}`)).status).toBe(403)
    for (const [label, answer] of unusable) {
      readRule = () => answer
      deleteRule = () => answer
      expect((await call('GET', `/polyglot-memory?${query}`, auth)).status, `read ${label}`).toBe(403)
      expect((await call('DELETE', `/polyglot-memory?${query}`, auth)).status, `delete ${label}`).toBe(403)
      expect(await rowsOf('REST rows'), label).toHaveLength(3)
    }
    // a usable Where limits what this member sees and deletes
    readRule = () => ({ scope: { in: ['A'] } })
    const read = (await (await call('GET', `/polyglot-memory?${query}`, auth)).json()) as { docs: Row[] }
    expect(read.docs.map((r) => r.scope)).toEqual(['A'])
    deleteRule = () => ({ scope: { in: ['B'] } })
    await call('DELETE', `/polyglot-memory?${query}`, auth)
    expect((await rowsOf('REST rows')).map((r) => r.scope).sort()).toEqual(['A', null])
    readRule = () => true
    deleteRule = () => true
  })
})

describe('memoryAccess options that cannot work refuse to start (2026-12-03)', () => {
  const start = (memoryAccess: unknown) =>
    polyglotPlugin({ collections: { pages: ['title'] }, translator, memoryAccess: memoryAccess as never })({
      localization: { locales: ['en', 'es'], defaultLocale: 'en' },
      collections: [{ slug: 'pages', fields: [{ name: 'title', type: 'text' }] }],
    } as never)
  for (const [label, value] of [['read false', { read: false }], ['read true', { read: true }], ['delete false', { delete: false }], ['delete true', { delete: true }], ['read a string', { read: 'yes' }], ['delete null', { delete: null }], ['read an object', { read: {} }], ['the option itself a function', () => true], ['the option itself an array', []]] as const)
    it(`throws for ${label}`, () => {
      expect(() => start(value)).toThrow(/memoryAccess/)
    })
  it('starts with functions, a missing side, or no option', () => {
    expect(() => start({ read: () => true, delete: () => true })).not.toThrow()
    expect(() => start({ read: () => true })).not.toThrow()
    expect(() => start({})).not.toThrow()
    expect(() => start(undefined)).not.toThrow()
  })
})

describe('usableWhere: the operators it accepts (2026-12-04)', () => {
  const ok: [string, unknown][] = [
    ['equals', { scope: { equals: 'A' } }],
    ['not_equals', { scope: { not_equals: 'A' } }],
    ['in', { scope: { in: ['A', 'B'] } }],
    ['not_in', { scope: { not_in: ['A'] } }],
    ['like', { source: { like: 'hello' } }],
    ['not_like', { source: { not_like: 'hello' } }],
    ['contains', { source: { contains: 'hello' } }],
    ['exists', { scope: { exists: true } }],
    ['a 200-character like', { source: { like: 'x'.repeat(200) } }],
    ['exists false', { scope: { exists: false } }],
    ['every field name', { and: ['key', 'locale', 'source', 'text', 'scope'].map((f) => ({ [f]: { equals: 'x' } })) }],
    ['two operators on one field', { source: { like: 'a', not_like: 'b' } }],
    ['and and or nested', { and: [{ or: [{ scope: { equals: 'A' } }, { scope: { in: ['B'] } }] }, { locale: { equals: 'es' } }] }],
  ]
  for (const [label, where] of ok)
    it(`accepts ${label}`, async () => {
      const { usableWhere } = await import('../src/access.js')
      expect(usableWhere(where)).toBe(true)
    })
  it('still refuses every unusable shape above', async () => {
    const { usableWhere } = await import('../src/access.js')
    expect(usableWhere({ scope: { in: new Array(1) } })).toBe(false)
    expect(usableWhere({ scope: { like: '' } })).toBe(false)
    for (const f of ['id', 'createdAt', 'updatedAt']) expect(usableWhere({ [f]: { equals: 'x' } })).toBe(false)
  })
})

describe('usableWhere: SQL wildcard characters in patterns (2026-12-04)', () => {
  const chars = ['%', '_', '\\', 'a%', '%a', 'a_b', 'a\\b']
  for (const op of ['like', 'not_like', 'contains'])
    for (const c of chars)
      it(`refuses ${op} ${JSON.stringify(c)}`, async () => {
        const { usableWhere } = await import('../src/access.js')
        expect(usableWhere({ source: { [op]: c } })).toBe(false)
        expect(usableWhere({ and: [{ scope: { equals: 'A' } }, { text: { [op]: c } }] })).toBe(false)
      })
  it('still accepts a plain pattern, and wildcard characters in equals and in', async () => {
    const { usableWhere } = await import('../src/access.js')
    expect(usableWhere({ source: { like: 'hello world' } })).toBe(true)
    expect(usableWhere({ source: { equals: '100%' } })).toBe(true)
    expect(usableWhere({ key: { in: ['a_b', 'c%'] } })).toBe(true)
  })
})

describe('deleting one memory row answers like reading it (2026-12-04)', () => {
  const call = (method: string, path: string, headers: Record<string, string> = {}) =>
    handleEndpoints({ config: payload.config as never, payloadInstanceCacheKey: 'polyglot-scope', request: new Request(`http://localhost/api${path}`, { method, headers }) })
  const bodyOf = async (res: Response) => ({ status: res.status, body: await res.text() })
  let auth: Record<string, string>
  let inScope: string
  let outOfScope: string
  const missing = '5f0000000000000000000000'

  beforeAll(async () => {
    await payload.create({ collection: 'users' as never, data: { email: 'deleter@example.test', password: 'made-up-pass-2' } as never, overrideAccess: true })
    const login = await handleEndpoints({
      config: payload.config as never,
      payloadInstanceCacheKey: 'polyglot-scope',
      request: new Request('http://localhost/api/users/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'deleter@example.test', password: 'made-up-pass-2' }) }),
    })
    auth = { Authorization: `JWT ${((await login.json()) as { token: string }).token}` }
  })

  const reseed = async () => {
    await payload.delete({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Delete rows' } }, overrideAccess: true })
    inScope = String((await seed('Delete rows', 'a', 'A')).id)
    outOfScope = String((await seed('Delete rows', 'b', 'B')).id)
    readRule = () => ({ scope: { in: ['A'] } })
    deleteRule = () => ({ scope: { in: ['A'] } })
  }

  it('over REST, an id out of scope and an id that does not exist get the same 404 and body as a read', async () => {
    await reseed()
    const read = await bodyOf(await call('GET', `/polyglot-memory/${outOfScope}`, auth))
    expect(read.status).toBe(404)
    const out = await bodyOf(await call('DELETE', `/polyglot-memory/${outOfScope}`, auth))
    const none = await bodyOf(await call('DELETE', `/polyglot-memory/${missing}`, auth))
    expect(out).toEqual(read)
    expect(none).toEqual(read)
    expect((await rowsOf('Delete rows')).map((r) => r.scope).sort()).toEqual(['A', 'B'])
  })

  it('over the Local API with access on, the same two ids answer 404 like a read', async () => {
    await reseed()
    const run = (id: string) => payload.delete({ collection: 'polyglot-memory' as never, id, overrideAccess: false, user: admin as never })
    expect(await status(run(outOfScope))).toBe(404)
    expect(await status(run(missing))).toBe(404)
    expect(await rowsOf('Delete rows')).toHaveLength(2)
  })

  it('an id in scope still deletes, and bulk delete by where matches nothing out of scope', async () => {
    await reseed()
    expect((await call('DELETE', `/polyglot-memory/${inScope}`, auth)).status).toBe(200)
    expect((await rowsOf('Delete rows')).map((r) => r.scope)).toEqual(['B'])
    await payload.delete({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Delete rows' } }, overrideAccess: false, user: admin as never })
    expect((await rowsOf('Delete rows')).map((r) => r.scope)).toEqual(['B'])
  })

  it('a caller whose rule refuses is still refused with 403, for any id', async () => {
    await reseed()
    for (const rule of [() => false, () => 'yes', () => { throw new Error('x') }]) {
      deleteRule = rule
      expect((await call('DELETE', `/polyglot-memory/${outOfScope}`, auth)).status).toBe(403)
      expect((await call('DELETE', `/polyglot-memory/${missing}`, auth)).status).toBe(403)
    }
    expect((await call('DELETE', `/polyglot-memory/${inScope}`)).status).toBe(403)
    expect(await rowsOf('Delete rows')).toHaveLength(2)
  })

  it('update is closed for everyone: an out-of-scope id, a missing id and an in-scope id all answer 403 the same way', async () => {
    await reseed()
    const patch = async (id: string) => bodyOf(await handleEndpoints({ config: payload.config as never, payloadInstanceCacheKey: 'polyglot-scope', request: new Request(`http://localhost/api/polyglot-memory/${id}`, { method: 'PATCH', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x' }) }) }))
    const [a, b, c] = [await patch(inScope), await patch(outOfScope), await patch(missing)]
    expect(a.status).toBe(403)
    expect(b).toEqual(a)
    expect(c).toEqual(a)
    readRule = () => true
    deleteRule = () => true
  })
})

describe('the document access route does not reveal memory ids (2026-12-04)', () => {
  const call = (method: string, path: string, headers: Record<string, string> = {}) =>
    handleEndpoints({ config: payload.config as never, payloadInstanceCacheKey: 'polyglot-scope', request: new Request(`http://localhost/api${path}`, { method, headers }) })
  const bodyOf = async (res: Response) => ({ status: res.status, body: await res.text() })
  const missing = '5f0000000000000000000001'
  type Perm = boolean | { permission: boolean } | undefined
  type Perms = { read?: Perm; delete?: Perm }
  const can = (p: Perm) => (typeof p === 'object' ? p.permission : Boolean(p))
  let auth: Record<string, string>
  let inScope: string
  let outOfScope: string
  let readOnly: string

  beforeAll(async () => {
    await payload.create({ collection: 'users' as never, data: { email: 'prober@example.test', password: 'made-up-pass-3' } as never, overrideAccess: true })
    const login = await handleEndpoints({
      config: payload.config as never,
      payloadInstanceCacheKey: 'polyglot-scope',
      request: new Request('http://localhost/api/users/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'prober@example.test', password: 'made-up-pass-3' }) }),
    })
    auth = { Authorization: `JWT ${((await login.json()) as { token: string }).token}` }
  })

  const reseed = async () => {
    await payload.delete({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Probe rows' } }, overrideAccess: true })
    inScope = String((await seed('Probe rows', 'a', 'A')).id)
    outOfScope = String((await seed('Probe rows', 'b', 'B')).id)
    readOnly = String((await seed('Probe rows', 'c', 'C')).id)
    readRule = () => ({ scope: { in: ['A', 'C'] } })
    deleteRule = () => ({ scope: { in: ['A'] } })
  }
  const access = (id: string, headers: Record<string, string> = {}) => call('POST', `/polyglot-memory/access/${id}`, headers)

  it('signed out, an existing id and a missing id get the same answer', async () => {
    await reseed()
    const [a, b, c] = [await bodyOf(await access(inScope)), await bodyOf(await access(outOfScope)), await bodyOf(await access(missing))]
    expect(a.status).toBe(403)
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('signed in with a narrower scope, an out-of-scope id and a missing id get the same 404 as a read', async () => {
    await reseed()
    const read = await bodyOf(await call('GET', `/polyglot-memory/${outOfScope}`, auth))
    expect(read.status).toBe(404)
    expect(await bodyOf(await access(outOfScope, auth))).toEqual(read)
    expect(await bodyOf(await access(missing, auth))).toEqual(read)
  })

  it('a caller whose read rule refuses gets one 403 for every id', async () => {
    await reseed()
    readRule = () => false
    const [a, b] = [await bodyOf(await access(inScope, auth)), await bodyOf(await access(missing, auth))]
    expect(a.status).toBe(403)
    expect(b).toEqual(a)
  })

  it('a row the caller can read and delete answers with both permissions', async () => {
    await reseed()
    const res = await access(inScope, auth)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Perms
    expect(can(body.read)).toBe(true)
    expect(can(body.delete)).toBe(true)
  })

  it('a row the caller can read but not delete answers 200 with delete false, over REST and in the call the admin edit view makes', async () => {
    await reseed()
    const res = await access(readOnly, auth)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Perms
    expect(can(body.read)).toBe(true)
    expect(can(body.delete)).toBe(false)
    // The admin edit view calls this operation directly, with no HTTP route in between.
    const req = { payload, user: { id: 'a1', collection: 'users' }, t: (k: string) => k } as never
    const direct = (await docAccessOperation({ id: readOnly, collection: payload.collections['polyglot-memory' as never] as never, data: {}, req })) as unknown as Perms
    expect(can(direct.read)).toBe(true)
    expect(can(direct.delete)).toBe(false)
  })

  it('delete by id still answers 404 for out-of-scope, missing and read-only ids, and removes nothing', async () => {
    await reseed()
    const read = await bodyOf(await call('GET', `/polyglot-memory/${outOfScope}`, auth))
    expect(await bodyOf(await call('DELETE', `/polyglot-memory/${outOfScope}`, auth))).toEqual(read)
    expect(await bodyOf(await call('DELETE', `/polyglot-memory/${missing}`, auth))).toEqual(read)
    expect((await call('DELETE', `/polyglot-memory/${readOnly}`, auth)).status).toBe(404)
    expect(await rowsOf('Probe rows')).toHaveLength(3)
    readRule = () => true
    deleteRule = () => true
  })
})

describe('the GraphQL permissions query does not reveal memory ids (2026-12-04)', () => {
  const missing = '5f0000000000000000000001'
  let auth: Record<string, string>
  let inScope: string
  let outOfScope: string
  let readOnly: string
  // GraphQL is served by the host framework (Next.js), not by Payload's endpoint handler, so run the real schema
  // Payload builds from this config, with a request that carries the signed-in user the way Payload's own route does.
  let schema: ReturnType<typeof configToSchema>["schema"]
  const run = async (query: string, headers: Record<string, string>) => {
    schema ??= configToSchema(payload.config).schema
    const { user } = await payload.auth({ headers: new Headers(headers) })
    const req = await createLocalReq({ user: user ?? undefined }, payload)
    const out = await graphql({ schema, source: query, contextValue: { req } })
    return { data: out.data as Record<string, never> | null | undefined, errors: (out.errors ?? []).map((e) => e.message) }
  }
  const gql = async (id: string, headers: Record<string, string> = {}) => {
    const out = await run(`{ docAccessPolyglotMemory(id: "${id}") { read { permission } delete { permission } } }`, headers)
    return { data: (out.data?.docAccessPolyglotMemory ?? null) as { read: { permission: boolean }; delete: { permission: boolean } } | null, errors: out.errors }
  }

  beforeAll(async () => {
    await payload.create({ collection: 'users' as never, data: { email: 'gqlprober@example.test', password: 'made-up-pass-4' } as never, overrideAccess: true })
    const login = await handleEndpoints({
      config: payload.config as never,
      payloadInstanceCacheKey: 'polyglot-scope',
      request: new Request('http://localhost/api/users/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'gqlprober@example.test', password: 'made-up-pass-4' }) }),
    })
    auth = { Authorization: `JWT ${((await login.json()) as { token: string }).token}` }
    await payload.delete({ collection: 'polyglot-memory' as never, where: { source: { equals: 'Gql rows' } }, overrideAccess: true })
    inScope = String((await seed('Gql rows', 'a', 'A')).id)
    outOfScope = String((await seed('Gql rows', 'b', 'B')).id)
    readOnly = String((await seed('Gql rows', 'c', 'C')).id)
    readRule = () => ({ scope: { in: ['A', 'C'] } })
    deleteRule = () => ({ scope: { in: ['A'] } })
  })
  afterAll(() => {
    readRule = () => true
    deleteRule = () => true
  })

  it('signed out, an existing id and a missing id get the same refusal and no data', async () => {
    const [a, b, c] = [await gql(inScope), await gql(outOfScope), await gql(missing)]
    expect(a.data).toBeNull()
    expect(a.errors).toHaveLength(1)
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('signed in with a narrower scope, an out-of-scope id and a missing id answer the same', async () => {
    const [a, b] = [await gql(outOfScope, auth), await gql(missing, auth)]
    expect(a.data).toBeNull()
    expect(a.errors).toHaveLength(1)
    expect(b).toEqual(a)
  })

  it('a row the caller can read and delete answers with both permissions', async () => {
    const r = await gql(inScope, auth)
    expect(r.errors).toEqual([])
    expect(r.data?.read.permission).toBe(true)
    expect(r.data?.delete.permission).toBe(true)
  })

  it('a row the caller can read but not delete answers with delete false', async () => {
    const r = await gql(readOnly, auth)
    expect(r.errors).toEqual([])
    expect(r.data?.read.permission).toBe(true)
    expect(r.data?.delete?.permission ?? false).toBe(false)
  })

  it('the rest of the collection in GraphQL still works for a reader', async () => {
    const json = await run(`{ PolyglotMemory(id: "${inScope}") { text } PolyglotMemories(where: { source: { equals: \"Gql rows\" } }) { totalDocs } }`, auth) as unknown as { data: { PolyglotMemory: { text: string }; PolyglotMemories: { totalDocs: number } }; errors: string[] }
    expect(json.errors).toEqual([])
    expect(json.data.PolyglotMemory.text).toBe('a')
    expect(json.data.PolyglotMemories.totalDocs).toBe(2)
  })
})
