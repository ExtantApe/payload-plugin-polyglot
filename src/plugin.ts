import { Forbidden, NotFound, docAccessOperation, type Access, type Endpoint, type Where, type CollectionAfterChangeHook, type CollectionBeforeChangeHook, type CollectionConfig, type CollectionSlug, type Field, type Plugin, type Config, type PayloadRequest } from 'payload'

import { FILLER, SKIP_KEYS } from './text.js'
import { coverageEndpoint, syncEndpoint } from './endpoints.js'
import { loadSettings, settingsGlobal } from './settings.js'
import { ensureMemoryIndexes, included, polyglotOf, translateDocument } from './translate.js'
import { forgetReportsHook, keepReviewsHonest, reportEndpoint, reportsCollection, reviewedAccess } from './review.js'
import { requestEndpoints, requestsCollection, forgetVotesHook } from './requests.js'
import { mayManage, translationEnabled, usableWhere } from './access.js'
import type { MemoryAccess, PolyglotOptions, ResolvedPolyglot } from './types.js'

/** Marks the listed fields localized (paths ignore tabs/rows; `a.b` reaches into array/group `a`). */
export function localizeFields(fields: Field[], targets: Set<string>, prefix = ''): Field[] {
  return fields.map((f) => {
    if (f.type === 'tabs')
      return {
        ...f,
        tabs: f.tabs.map((t) =>
          'name' in t && t.name
            ? targets.has(`${prefix}${t.name}`)
              ? { ...t, localized: true }
              : { ...t, fields: localizeFields(t.fields, targets, `${prefix}${t.name}.`) }
            : { ...t, fields: localizeFields(t.fields, targets, prefix) },
        ),
      }
    if (f.type === 'row' || f.type === 'collapsible') return { ...f, fields: localizeFields(f.fields, targets, prefix) }
    if (!('name' in f)) return f
    const path = `${prefix}${f.name}`
    if (targets.has(path)) return { ...f, localized: true } as Field
    if ((f.type === 'array' || f.type === 'group') && [...targets].some((t) => t.startsWith(`${path}.`)))
      return { ...f, fields: localizeFields(f.fields, targets, `${path}.`) } as Field
    return f
  })
}

/** Translation memory and status: managers only (an exact `true` from `canManage`, else admin users). */
const managers: Access = ({ req }) => mayManage(polyglotOf(req.payload), req)

const stateCollection = (slug: string): CollectionConfig => ({
  slug,
  labels: { singular: 'Translation status', plural: 'Translation status' },
  admin: { hidden: true },
  access: { read: managers, create: () => false, update: () => false, delete: managers },
  fields: [
    { name: 'key', type: 'text', required: true, unique: true },
    { name: 'collection', type: 'text', required: true, index: true },
    { name: 'doc', type: 'text', required: true, index: true },
    { name: 'locale', type: 'text', required: true },
    { name: 'hash', type: 'text', required: true },
    { name: 'stale', type: 'checkbox', defaultValue: false },
    { name: 'at', type: 'date' },
  ],
  timestamps: false,
})

/** A host's memory rule: signed in, and `true` or a Where with a usable condition. Anything else, an error included, is no. */
const memoryRule =
  (rule: MemoryAccess | undefined, slug: string, byId = false): Access =>
  async ({ req, id, collectionConfig }) => {
    if (!rule) return managers({ req } as never)
    if (!req.user) return false
    let answer: unknown
    try {
      answer = await rule({ req })
    } catch {
      return false
    }
    if (answer === true) return true
    if (!usableWhere(answer)) return false
    // Payload answers a delete by id with 403 when a Where hides the row, but a read with 404. For one id, answer 404
    // here too, whether the id is out of scope or does not exist, so a caller cannot tell the two apart.
    // Only for a real delete: Payload's permissions check (`/access/:id`, the admin edit view) also calls this with the
    // collection config, and there a row the caller can read but not delete must answer `delete: false`, not 404.
    if (byId && id !== undefined && id !== null && !collectionConfig) {
      const row = await req.payload.db
        .findOne({ collection: slug as CollectionSlug, req, where: { and: [{ id: { equals: id } }, answer as Where] } })
        .catch(() => null)
      if (!row) throw new NotFound(req.t)
    }
    return answer as Where
  }

/**
 * POST /api/<memory>/access/:id. Payload loads the document with access off before it runs access, so its own route
 * answers 200 for an id that exists and 404 for one that doesn't, even signed out. This route is listed first, so it
 * wins: it makes the caller pass the same read as GET /:id first. Signed out gets one 403 for every id, and a signed-in
 * caller gets 404 for an id outside their read scope and for one that doesn't exist. Readable rows answer as Payload does.
 */
const memoryAccessEndpoint = (slug: string): Endpoint => ({
  path: '/access/:id',
  method: 'post',
  handler: async (req) => {
    const id = req.routeParams?.id
    if (typeof id !== 'string' || !id) throw new NotFound(req.t)
    if (!req.user) throw new Forbidden(req.t)
    await req.payload.findByID({ collection: slug as CollectionSlug, id, depth: 0, overrideAccess: false, req })
    const collection = req.payload.collections[slug as CollectionSlug]!
    return Response.json(await docAccessOperation({ id, collection, data: req.data, req }), { status: 200 })
  },
})

/**
 * GraphQL's `docAccess<Name>(id)` query for the memory collection. Payload loads the row with access off there too, so
 * signed out and out-of-scope callers got `{ read: null, delete: null }` for an id that exists and Not Found for one that
 * doesn't. This wraps that query's own resolver in the same guard as the REST route above. Payload merges the hook's
 * queries over its own by name, so returning a field under the same key replaces it. A host's own `queries` still run.
 */
const guardMemoryDocAccess = (slug: string, host: Config['graphQL']): NonNullable<Config['graphQL']>['queries'] => (GraphQL, args) => {
  const hosts = host?.queries?.(GraphQL, args) ?? {}
  const wanted = `${slug}docaccess`.replace(/[^a-z0-9]/gi, '').toLowerCase()
  const fields = args.Query.fields as Record<string, { type?: { name?: string }; resolve?: (...a: never[]) => unknown }>
  const guarded: typeof fields = {}
  for (const [key, field] of Object.entries(fields)) {
    if (!key.startsWith('docAccess') || !field.resolve || (field.type?.name ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase() !== wanted) continue
    const original = field.resolve as (...a: unknown[]) => unknown
    guarded[key] = {
      ...field,
      resolve: async (source: unknown, a: { id: string | number }, context: { req: PayloadRequest }, info: unknown): Promise<unknown> => {
        const { req } = context
        if (!req.user) throw new Forbidden(req.t)
        await req.payload.findByID({ collection: slug as CollectionSlug, id: a.id, depth: 0, overrideAccess: false, req })
        return original(source, a, context, info)
      },
    }
  }
  return { ...(guarded as Record<string, unknown>), ...(hosts as Record<string, unknown>) } as never
}

const memoryCollection = (slug: string, access?: PolyglotOptions['memoryAccess']): CollectionConfig => ({
  slug,
  endpoints: [memoryAccessEndpoint(slug)],
  labels: { singular: 'Translation', plural: 'Translation memory' },
  admin: { useAsTitle: 'source', defaultColumns: ['locale', 'source', 'text', 'createdAt'], description: 'Every machine-translated sentence, reused so nothing is translated twice.' },
  access: { read: memoryRule(access?.read, slug), create: () => false, update: () => false, delete: memoryRule(access?.delete, slug, true) },
  // One row per sentence per layer: the same key may exist once in the base (no scope) and once per scope.
  indexes: [{ fields: ['key', 'scope'], unique: true }],
  fields: [
    { name: 'key', type: 'text', required: true, admin: { hidden: true } },
    { name: 'scope', type: 'text', index: true, admin: { description: 'Empty: the shared base, used by every scope.' } },
    { name: 'locale', type: 'text', required: true, index: true },
    { name: 'source', type: 'textarea', required: true },
    { name: 'text', type: 'textarea', required: true },
  ],
  timestamps: true,
})

/**
 * Polyglot: keeps your content translated into every language of your Payload
 * localization, a little at a time.
 *
 * - The fields you list become per-language (Payload localization).
 * - Publishing in the default language translates the other languages (in
 *   Next.js after the response); `syncAll()` sweeps everything (cron/script),
 *   optionally through the translator's batch API.
 * - A fingerprint of each document's text skips unchanged documents; a memory of
 *   every sentence skips known text, so edits only pay for what changed.
 * - Placeholder copy (lorem ipsum) is never sent; languages marked "Reviewed by a
 *   human" are left alone until the source changes or the text is edited, which clears the mark).
 * - Identity fields (slug, path…) never change when another language is saved.
 * - Translation settings (a global) let admins pause translation, skip languages,
 *   add never-translate terms, notes and a glossary, and see characters sent.
 * - When the engine stops (out of credits, quota used up, key refused) admins
 *   see why on the dashboard, the menu and the Translations view; `onStop`
 *   runs once (e.g. email); everything clears on the next success.
 */
export const polyglotPlugin =
  (options: PolyglotOptions): Plugin =>
  (config) => {
    const loc = config.localization
    if (!loc) throw new Error('payload-plugin-polyglot: enable Payload `localization` first.')
    const access: unknown = options.memoryAccess
    if (access !== undefined && (access === null || typeof access !== 'object' || Array.isArray(access))) throw new Error('payload-plugin-polyglot: `memoryAccess` must be an object with `read` and `delete` functions.')
    for (const name of ['read', 'delete'] as const) {
      const rule = (access as Record<string, unknown> | undefined)?.[name]
      if (rule !== undefined && typeof rule !== 'function')
        throw new Error(`payload-plugin-polyglot: \`memoryAccess.${name}\` must be a function that returns true or a Where (got ${typeof rule}: ${String(rule)}). Leave it out to use \`canManage\`.`)
    }
    const codes = loc.locales.map((l) => (typeof l === 'string' ? l : l.code))
    const resolved: ResolvedPolyglot = {
      collections: options.collections,
      translator: options.translator,
      enabled: options.enabled,
      include: options.include,
      keep: options.keep ?? [],
      translatorFor: options.translatorFor,
      maxCharactersPerRun: options.maxCharactersPerRun,
      skip: options.skip ?? FILLER,
      skipKeys: [...SKIP_KEYS, ...(options.skipKeys ?? [])],
      identityFields: options.identityFields ?? ['slug', 'generateSlug', 'path'],
      memorySlug: options.memorySlug ?? 'polyglot-memory',
      memoryScope: options.memoryScope,
      memoryAccess: options.memoryAccess,
      stateSlug: options.stateSlug ?? 'polyglot-state',
      statusField: options.statusField ?? 'translations',
      writeContext: options.writeContext,
      describe: options.describe,
      onPublish: options.onPublish ?? true,
      canManage: options.canManage,
      canConfigure: options.canConfigure,
      canReview: options.canReview,
      reports: options.reports === true,
      reportsSlug: options.reportsSlug ?? 'polyglot-reports',
      onStop: options.onStop,
      settings: options.settings ?? true,
      settingsSlug: options.settingsSlug ?? 'polyglot-settings',
      settingsGroup: options.settingsGroup ?? 'Settings',
      requests: options.requests === true,
      requestsSlug: options.requestsSlug ?? 'polyglot-language-requests',
      adminView: options.adminView ?? true,
      defaultLocale: loc.defaultLocale,
      locales: codes.filter((c) => c !== loc.defaultLocale),
    }
    const labels = loc.locales.filter((l) => (typeof l === 'string' ? l : l.code) !== loc.defaultLocale).map((l) =>
      typeof l === 'string' ? { label: l, value: l } : { label: typeof l.label === 'string' ? l.label : l.code, value: l.code },
    )

    const keepIdentity: CollectionBeforeChangeHook = ({ data, originalDoc, req }) => {
      if (!originalDoc || !req.locale || req.locale === resolved.defaultLocale || req.locale === 'all') return data
      for (const k of resolved.identityFields) if (k in originalDoc) data[k] = originalDoc[k]
      return data
    }
    const onPublish: CollectionAfterChangeHook = async ({ collection, doc, req, context }) => {
      if (!resolved.onPublish || context?.polyglot || (req.locale && req.locale !== resolved.defaultLocale)) return doc
      if (!included(resolved, collection.slug, doc)) return doc
      if (!(await translationEnabled(resolved, req.payload, req))) return doc
      if ((await loadSettings(req.payload, resolved)).paused) return doc
      const run = () => translateDocument(req.payload, collection.slug, String(doc.id), { inRequest: true }).catch((err) => req.payload.logger.error({ err }, 'Polyglot: publish translation failed'))
      try {
        const { after } = await import('next/server.js')
        after(run)
      } catch {
        // Not in a Next.js request (scripts, tests): the sweep picks it up.
      }
      return doc
    }
    const statusField: Field = {
      name: resolved.statusField,
      type: 'group',
      admin: { position: 'sidebar', description: 'Machine translations show a notice until a person reviews them.' },
      fields: [
        {
          name: 'reviewed',
          label: 'Reviewed by a human',
          type: 'select',
          hasMany: true,
          options: labels,
          access: { create: reviewedAccess(resolved.statusField), update: reviewedAccess(resolved.statusField) },
          admin: { description: 'Reviewed languages are left alone until the source or the text changes, which clears the mark.' },
        },
      ],
    }

    const components = config.admin?.components ?? {}
    return {
      ...config,
      custom: { ...config.custom, polyglot: resolved },
      // Only when Polyglot adds the memory collection itself, like the REST route; a host's own collection keeps Payload's query.
      graphQL: (config.collections ?? []).some((c) => c.slug === resolved.memorySlug)
        ? config.graphQL
        : { ...config.graphQL, queries: guardMemoryDocAccess(resolved.memorySlug, config.graphQL) },
      onInit: async (payload) => {
        await config.onInit?.(payload)
        await ensureMemoryIndexes(payload)
      },
      endpoints: [...(config.endpoints ?? []), coverageEndpoint, syncEndpoint, ...(resolved.requests ? requestEndpoints : []), ...(resolved.reports ? [reportEndpoint] : [])],
      globals: resolved.settings && !(config.globals ?? []).some((g) => g.slug === resolved.settingsSlug) ? [...(config.globals ?? []), settingsGlobal(resolved, labels)] : config.globals,
      admin: resolved.adminView
        ? {
            ...config.admin,
            components: {
              ...components,
              afterNavLinks: [...(components.afterNavLinks ?? []), '@extantape/payload-plugin-polyglot/rsc#PolyglotNavLink'],
              beforeDashboard: [...(components.beforeDashboard ?? []), '@extantape/payload-plugin-polyglot/rsc#PolyglotStopBanner'],
              views: { ...components.views, polyglot: { Component: '@extantape/payload-plugin-polyglot/rsc#PolyglotView', path: '/polyglot' } },
            },
          }
        : config.admin,
      collections: [
        ...(config.collections ?? []).map((c) => {
          const targets = resolved.collections[c.slug]
          // A deleted account takes its votes with it (erasure). Every auth collection, since any account can vote.
          const forgetVotes = [
            ...(resolved.requests && c.auth && c.slug !== resolved.requestsSlug ? [forgetVotesHook(resolved.requestsSlug)] : []),
            ...(resolved.reports && c.auth && c.slug !== resolved.reportsSlug ? [forgetReportsHook(resolved.reportsSlug)] : []),
          ]
          if (!targets && !forgetVotes.length) return c
          if (!targets) return { ...c, hooks: { ...c.hooks, afterDelete: [...(c.hooks?.afterDelete ?? []), ...forgetVotes] } }
          return {
            ...c,
            fields: [...localizeFields(c.fields, new Set(targets)), statusField],
            hooks: {
              ...c.hooks,
              beforeChange: [...(c.hooks?.beforeChange ?? []), keepIdentity, keepReviewsHonest(resolved)],
              afterChange: [...(c.hooks?.afterChange ?? []), onPublish],
              afterDelete: [...(c.hooks?.afterDelete ?? []), ...forgetVotes],
            },
          }
        }),
        ...((config.collections ?? []).some((c) => c.slug === resolved.memorySlug) ? [] : [memoryCollection(resolved.memorySlug, options.memoryAccess)]),
        ...(resolved.reports && !(config.collections ?? []).some((c) => c.slug === resolved.reportsSlug) ? [reportsCollection(resolved.reportsSlug)] : []),
        ...(resolved.requests && !(config.collections ?? []).some((c) => c.slug === resolved.requestsSlug) ? [requestsCollection(resolved.requestsSlug)] : []),
        ...((config.collections ?? []).some((c) => c.slug === resolved.stateSlug) ? [] : [stateCollection(resolved.stateSlug)]),
      ],
    }
  }
