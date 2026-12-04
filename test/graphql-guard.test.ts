import { describe, expect, it } from 'vitest'

import { polyglotPlugin, type Item, type Translator } from '../src/index.js'

const translator: Translator = {
  translate: async ({ locale, items }) => new Map(items.map((i: Item) => [i.key, `[${locale}] ${i.text}`])),
}

type Fields = Record<string, { type: { name: string }; resolve: () => string }>
type Queries = (GraphQL: unknown, args: { Query: { fields: Fields } }) => Record<string, { resolve: (...a: unknown[]) => unknown }>

/** Made-up config with no memory collection of its own, so Polyglot adds the memory collection and the guard. */
const build = async (graphQL?: { queries?: Queries }) => {
  const config = await polyglotPlugin({ collections: { pages: ['title'] }, translator, onPublish: false })({
    collections: [{ slug: 'pages', fields: [{ name: 'title', type: 'text', localized: true }] }],
    localization: { locales: ['en', 'es'], defaultLocale: 'en' },
    graphQL,
  } as never)
  return config.graphQL!.queries as unknown as Queries
}
const args = () => ({ Query: { fields: { docAccessPolyglotMemory: { type: { name: 'polyglotMemoryDocAccess' }, resolve: () => 'payload' } } as never } })
const signedOut = { req: { user: null, t: (k: string) => k } }

describe('GraphQL guard on the memory permissions query (2026-12-04)', () => {
  it('replaces the generated query with a guarded copy', async () => {
    const out = (await build())({}, args())
    await expect(out.docAccessPolyglotMemory!.resolve(null, { id: 'x' }, signedOut, null)).rejects.toThrow()
  })

  it('a host query with the same name wins and the guard is gone', async () => {
    const own = { resolve: () => 'host' }
    const out = (await build({ queries: () => ({ docAccessPolyglotMemory: own }) }))({}, args())
    expect(out.docAccessPolyglotMemory).toBe(own)
  })

  it('a host query with another name leaves the guard in place', async () => {
    const out = (await build({ queries: () => ({ myQuery: { resolve: () => 'host' } }) }))({}, args())
    expect(out.myQuery).toBeDefined()
    await expect(out.docAccessPolyglotMemory!.resolve(null, { id: 'x' }, signedOut, null)).rejects.toThrow()
  })
})
