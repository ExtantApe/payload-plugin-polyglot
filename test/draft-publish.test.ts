import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { polyglotPlugin, syncAll, translateDocument, type Item, type Translator } from '../src/index.js'

/**
 * Translating never publishes someone's unpublished draft (2027-01-01). A made-up install with drafts on and a fake
 * translator; no translation service is called. Payload builds every update from the newest version, so a write while a
 * draft is pending would carry the draft with it.
 */
let payload: Payload
let mongo: MongoMemoryReplSet
let during: (() => Promise<void>) | undefined
const translator: Translator = {
  translate: async ({ locale, items }) => {
    const hook = during
    during = undefined
    await hook?.()
    return new Map(items.map((i: Item) => [i.key, `[${locale}] ${i.text}`]))
  },
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('polyglot-drafts'), ensureIndexes: true }),
      localization: { locales: ['en', 'es'], defaultLocale: 'en', fallback: false },
      admin: { user: 'users' },
      collections: [
        { slug: 'users', auth: true, fields: [] },
        { slug: 'pages', versions: { drafts: true }, fields: [{ name: 'title', type: 'text', required: true }, { name: 'note', type: 'text' }] },
      ],
      plugins: [polyglotPlugin({ collections: { pages: ['title'] }, translator, onPublish: false })],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

type Page = { id: string; title?: string; note?: string; _status?: string; translations?: { reviewed?: string[] | null } }
const pages = 'pages' as never
const publish = (title: string) => payload.create({ collection: pages, data: { title, note: 'live note', _status: 'published' } as never }) as unknown as Promise<Page>
const saveDraft = (id: string, title: string) => payload.update({ collection: pages, id, locale: 'en', draft: true, data: { title, note: 'draft note' } as never }) as unknown as Promise<Page>
const live = (id: string, locale = 'en') => payload.findByID({ collection: pages, id, locale: locale as never, draft: false, depth: 0 }) as unknown as Promise<Page>
const latest = (id: string) => payload.findByID({ collection: pages, id, locale: 'en', draft: true, depth: 0 }) as unknown as Promise<Page>

describe('a pending draft is never published by translation', () => {
  it('holds a page with a newer draft in the sweep, then translates it once published', async () => {
    const page = await publish('Live title')
    await saveDraft(page.id, 'Draft title')

    const held = await syncAll(payload)
    expect(held.held).toBeGreaterThan(0)
    expect(held.translated).toBe(0)
    expect(await live(page.id)).toMatchObject({ title: 'Live title', note: 'live note', _status: 'published' })
    expect((await live(page.id, 'es')).title).toBeFalsy()
    expect(await latest(page.id)).toMatchObject({ title: 'Draft title', note: 'draft note', _status: 'draft' })

    await payload.update({ collection: pages, id: page.id, locale: 'en', data: { _status: 'published' } as never })
    const done = await syncAll(payload)
    expect(done.held).toBe(0)
    expect(await live(page.id)).toMatchObject({ title: 'Draft title', note: 'draft note' })
    expect((await live(page.id, 'es')).title).toBe('[es] Draft title')
  })

  it('leaves a reviewed mark and the draft alone when the source changed and a draft is pending', async () => {
    const page = await publish('Reviewed title')
    await translateDocument(payload, 'pages', page.id)
    await payload.update({ collection: pages, id: page.id, locale: 'en', data: { translations: { reviewed: ['es'] }, _status: 'published' } as never, context: { polyglot: true } })
    await payload.update({ collection: pages, id: page.id, locale: 'en', data: { title: 'Changed title', _status: 'published' } as never })
    await saveDraft(page.id, 'Changed again, unpublished')

    const r = await translateDocument(payload, 'pages', page.id)
    expect(r).toMatchObject({ translated: [], reviewedStale: [], held: ['es'] })
    const after = await live(page.id)
    expect(after).toMatchObject({ title: 'Changed title', note: 'live note', _status: 'published' })
    expect(after.translations?.reviewed).toEqual(['es'])
    expect(await latest(page.id)).toMatchObject({ title: 'Changed again, unpublished', note: 'draft note', _status: 'draft' })
  })

  it('holds when a draft is saved while the translator is working', async () => {
    const page = await publish('Racing title')
    during = async () => void (await saveDraft(page.id, 'Saved mid-translation'))

    const r = await translateDocument(payload, 'pages', page.id)
    expect(r).toMatchObject({ translated: [], held: ['es'] })
    expect(await live(page.id)).toMatchObject({ title: 'Racing title', note: 'live note', _status: 'published' })
    expect(await latest(page.id)).toMatchObject({ title: 'Saved mid-translation', _status: 'draft' })
  })

  it('still translates a published page with no pending draft', async () => {
    const page = await publish('Plain title')
    const r = await translateDocument(payload, 'pages', page.id)
    expect(r).toMatchObject({ translated: ['es'], held: [] })
    expect((await live(page.id, 'es')).title).toBe('[es] Plain title')
    expect(await live(page.id)).toMatchObject({ title: 'Plain title', _status: 'published' })
  })
})
