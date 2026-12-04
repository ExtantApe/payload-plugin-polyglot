import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { polyglotPlugin, syncAll, translateDocument, type Item, type Translator } from '../src/index.js'

/** No `memoryScope` and no `memoryAccess`: one layer, the way it worked before layers. */
let payload: Payload
let mongo: MongoMemoryReplSet
let batches: string[][] = []
const calls: string[] = []
const translator: Translator = {
  translate: async ({ locale, items }) => {
    calls.push(...items.map((i) => i.text))
    return new Map(items.map((i: Item) => [i.key, `[${locale}] ${i.text}`]))
  },
  batch: async (requests) => {
    batches.push(requests.flatMap((r) => r.items.map((i) => i.text)))
    return requests.map((r) => new Map(r.items.map((i) => [i.key, `[${r.locale}] ${i.text}`])))
  },
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('polyglot-default'), ensureIndexes: true }),
      localization: { locales: ['en', 'es'], defaultLocale: 'en', fallback: true },
      admin: { user: 'users' },
      collections: [
        { slug: 'users', auth: true, fields: [] },
        { slug: 'pages', versions: { drafts: true }, fields: [{ name: 'title', type: 'text', required: true, localized: true }, { name: 'site', type: 'text' }] },
      ],
      plugins: [polyglotPlugin({ collections: { pages: ['title'] }, translator, onPublish: false })],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const page = async (title: string, site?: string) =>
  String((await payload.create({ collection: 'pages' as never, data: { title, ...(site ? { site } : {}), _status: 'published' } as never })).id)
const rows = async (source: string) => (await payload.find({ collection: 'polyglot-memory' as never, where: { source: { equals: source } }, pagination: false, overrideAccess: true })).docs as unknown as { scope?: string | null }[]

describe('no memoryScope: one layer, as before', () => {
  it('writes base rows with no scope and reuses them for every document, whatever its fields say', async () => {
    const a = await page('Plain sentence', 'A')
    const b = await page('Plain sentence', 'B')
    await translateDocument(payload, 'pages', a)
    await translateDocument(payload, 'pages', b)
    expect(calls.filter((t) => t === 'Plain sentence')).toHaveLength(1)
    const found = await rows('Plain sentence')
    expect(found).toHaveLength(1)
    expect(found[0]!.scope ?? null).toBeNull()
  })

  it('batches the way it did: each sentence once, one base row', async () => {
    batches = []
    await page('Plain batch sentence', 'A')
    await page('Plain batch sentence', 'B')
    await syncAll(payload, { useBatch: true })
    expect(batches.flat().filter((t) => t === 'Plain batch sentence')).toHaveLength(1)
    expect(await rows('Plain batch sentence')).toHaveLength(1)
  })

  it('keeps memory readable only by admin users', async () => {
    const find = (user: unknown) => payload.find({ collection: 'polyglot-memory' as never, overrideAccess: false, user: user as never }).then(() => 200, (e: { status?: number }) => e.status ?? 500)
    expect(await find({ id: 'a', collection: 'users' })).toBe(200)
    expect(await find(null)).toBe(403)
  })
})
