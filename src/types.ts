import type { Payload, PayloadRequest, RequestContext, Where } from 'payload'

/** One piece of text to translate, with a caller-chosen key. */
export type Item = { key: string; text: string }

/**
 * A translation engine. `translate` returns translations by key (missing keys
 * stay untranslated). `batch` (optional) translates many requests at once,
 * usually at a lower price and more slowly; the sweep prefers it.
 */
export type TranslateArgs = {
  locale: string
  items: Item[]
  context?: string
  sourceLocale: string
  keep: string[]
  /** Editors' notes (tone, audience); AI engines use them, others may ignore them. */
  instructions?: string
  /** Preferred translations for this language; AI engines use them, others may ignore them. */
  glossary?: { term: string; translation: string }[]
}
export type Translator = {
  translate: (args: TranslateArgs) => Promise<Map<string, string>>
  batch?: (requests: TranslateArgs[]) => Promise<Map<string, string>[]>
}

/** Why an engine stopped: out of credits (paid), a free quota used up, or the key refused. */
export type StopReason = 'credits' | 'quota' | 'auth'

/**
 * Thrown by a translator when it cannot continue until someone acts (credits,
 * quota, key): the run stops cleanly, admins are told why, and the next run
 * after the fix continues.
 */
export class QuotaExceededError extends Error {
  constructor(
    message = 'Translation quota used up',
    readonly reason: StopReason = 'quota',
  ) {
    super(message)
    this.name = 'QuotaExceededError'
  }
}

/** What `canReview` is asked: the request, the page (undefined when a read filter asks) and the language. */
export type ReviewArgs = { req: PayloadRequest; doc: Record<string, unknown> | undefined; locale: string }
/** Decides who may mark a language reviewed. Only an exact `true` counts; anything else, an error included, is no. */
export type CanReview = (args: ReviewArgs) => boolean | Promise<boolean>

/** A recorded stop, shown to admins until a translation succeeds again. */
export type EngineStop = { reason: StopReason; message: string; at: string }

export type PolyglotOptions = {
  /** Fields to keep in every language, per collection. Dotted paths reach into arrays/groups: `sections.heading`. */
  collections: Record<string, string[]>
  translator: Translator
  /** May this request/run call the translator? Default: always. Use it for keys, budgets or environments. Only an exact `true` turns it on; any other answer, or an error, is off. */
  enabled?: (args: { payload: Payload; req?: PayloadRequest }) => boolean | Promise<boolean>
  /** Which documents to translate. Default: published ones (or all, without drafts). */
  include?: (args: { collection: string; doc: Record<string, unknown> }) => boolean
  /** Terms never translated: product names, brands, scientific names… */
  keep?: string[]
  /** Engine per language (e.g. DeepL for European languages, another for the rest). Default: `translator`. */
  translatorFor?: (locale: string) => Translator | undefined
  /** Stop a sweep after sending this many characters (stay inside a free tier). Default: no cap. */
  maxCharactersPerRun?: number
  /** Text never sent (placeholders). Default: lorem ipsum and friends. */
  skip?: RegExp
  /** Keys whose string values are never text (urls, ids, option values…). Added to the defaults. */
  skipKeys?: string[]
  /** Fields that must never change when another language is saved (computed from the default language). */
  identityFields?: string[]
  /** Slug of the translation memory collection. Default `polyglot-memory`. */
  memorySlug?: string
  /**
   * Which memory layer a document uses. Return a scope id (whatever your host calls a site or team) or `null` for
   * the shared base. Polyglot reads the document's scope and the base, and the scope's own entry wins; new
   * translations save to the document's scope, and a base hit saves nothing. With no `memoryScope` there is one layer,
   * as before. Spaces around a scope id are trimmed. If it throws, or answers an empty or whitespace-only string or anything that isn't a string, `null` or `undefined`, nothing is written to memory for that document (it never
   * falls back to the base for writing) and the document's missing languages count as failed.
   */
  memoryScope?: (args: { collection: string; doc: Record<string, unknown> }) => string | null | Promise<string | null>
  /**
   * Who may read and delete memory rows, with Payload's access arguments. Return `true`, `false` or a `Where`
   * (for example `{ scope: { in: ['a', 'b'] } }`). Signed-out requests are always refused, and any other answer or
   * an error is no. Default for both: `canManage`, else admin users. Create and update are always off.
   */
  memoryAccess?: { read?: MemoryAccess; delete?: MemoryAccess }
  /** Slug of the per-language fingerprint collection. Default `polyglot-state`. */
  stateSlug?: string
  /** Name of the per-document status group (reviewed languages + fingerprints). Default `translations`. */
  statusField?: string
  /** Context for writes of translated languages, e.g. `{ disableRevalidate: true }` outside a web request. */
  writeContext?: (args: { inRequest: boolean }) => RequestContext
  /** Short description for the translator ("Content of a page on a reptile-care website"). */
  describe?: (collection: string) => string
  /**
   * Who may see coverage, start translations and read the translation memory. Only an exact `true` counts; anything
   * else, an error included, is no. Default (since 2026-11-11): users of the admin collection (`admin.user`) only.
   */
  canManage?: (args: { req: PayloadRequest }) => boolean | Promise<boolean>
  /** Who may read and change Translation settings (pause, languages, glossary…). Only `true` counts. Default: `canManage`. */
  canConfigure?: (args: { req: PayloadRequest }) => boolean | Promise<boolean>
  /**
   * Who may mark a language "Reviewed by a human" (or take the mark off), per document and language. Only an exact `true`
   * counts; anything else, an error included, is no. Default: users of the admin collection only. Enforced as field-level
   * update access. Sites can allow a translator for their assigned languages only. The plugin has no role of its
   * own: map your site's roles here, by hand or with `canReviewByRole`. The README shows common setups.
   */
  canReview?: CanReview
  /** Let signed-in accounts report a problem with a translation. Only an exact `true` turns it on. Default off. */
  reports?: boolean
  /** Slug of the reports collection. Default `polyglot-reports`. */
  reportsSlug?: string
  /** Add the Translation settings global (admin-editable pause, skipped languages, glossary, usage). Default true. */
  settings?: boolean
  /** Slug of the settings global. Default `polyglot-settings`. */
  settingsSlug?: string
  /** Admin group of the settings global. Default `Settings`. */
  settingsGroup?: string
  /** Let visitors request and vote for languages the site does not offer yet (adds a collection and endpoints). Default false. */
  requests?: boolean
  /** Slug of the language requests collection. Default `polyglot-language-requests`. */
  requestsSlug?: string
  /** Add the Polyglot admin view (coverage per collection and language, Translate now). Default true. */
  adminView?: boolean
  /** Translate after a document is published (in Next.js, after the response). Default true. */
  onPublish?: boolean
  /** Called once when translation stops (credits, quota, key), e.g. to email admins. Not called again until it has recovered. */
  onStop?: (args: { payload: Payload; stop: EngineStop }) => void | Promise<void>
}

export type MemoryAccess = (args: { req: PayloadRequest }) => boolean | Where | Promise<boolean | Where>

export type ResolvedPolyglot = Required<Omit<PolyglotOptions, 'enabled' | 'include' | 'writeContext' | 'describe' | 'translatorFor' | 'maxCharactersPerRun' | 'canManage' | 'canConfigure' | 'canReview' | 'onStop' | 'memoryScope' | 'memoryAccess'>> &
  Pick<PolyglotOptions, 'enabled' | 'include' | 'writeContext' | 'describe' | 'translatorFor' | 'maxCharactersPerRun' | 'canManage' | 'canConfigure' | 'canReview' | 'onStop' | 'memoryScope' | 'memoryAccess'> & { defaultLocale: string; locales: string[] }

/**
 * `held`: languages not written because the document has unpublished changes (a newer draft). Writing then would publish
 * that draft, so the document waits, untouched, until someone publishes it; the publish (or the next sweep) translates it.
 */
export type DocumentResult = { translated: string[]; upToDate: string[]; reviewedStale: string[]; failed: string[]; pending: string[]; held: string[] }
