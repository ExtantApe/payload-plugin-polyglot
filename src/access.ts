import type { Payload, PayloadRequest } from 'payload'

import type { ResolvedPolyglot } from './types.js'

/** Only an answer of exactly `true` passes; anything else, a thrown or rejected error included, is no. */
export async function exactlyTrue(check: () => unknown): Promise<boolean> {
  try {
    return (await check()) === true
  } catch {
    return false
  }
}

/**
 * May translation run here: with no `enabled`, yes; otherwise only an answer of exactly `true` (since 2026-11-11).
 * A truthy non-`true` answer, a throw or a rejection means turned off.
 */
export const translationEnabled = (o: Pick<ResolvedPolyglot, 'enabled'>, payload: Payload, req?: PayloadRequest): Promise<boolean> =>
  o.enabled ? exactlyTrue(() => o.enabled!({ payload, req })) : Promise.resolve(true)

/** The signed-in user belongs to the admin collection (`admin.user` in the Payload config). No admin collection: no. */
export const isAdminUser = (payload: Payload | undefined, user: unknown): boolean => {
  const adminCollection = payload?.config?.admin?.user
  return typeof adminCollection === 'string' && adminCollection !== '' && (user as { collection?: unknown } | null | undefined)?.collection === adminCollection
}

type Rule = ((args: { req: PayloadRequest }) => unknown) | undefined

const decide = (rule: Rule, req: PayloadRequest): Promise<boolean> =>
  req.user ? exactlyTrue(() => (rule ? rule({ req }) : isAdminUser(req.payload, req.user))) : Promise.resolve(false)

/**
 * May see coverage and start translations: signed in, and `canManage` answered exactly `true`. With no `canManage`
 * (since 2026-11-11), only users of the admin collection; members of other auth collections are refused.
 */
export const mayManage = (o: Pick<ResolvedPolyglot, 'canManage'>, req: PayloadRequest) => decide(o.canManage, req)

/** May read and change Translation settings: `canConfigure`, else `canManage`, else admin users only; exactly `true`. */
export const mayConfigure = (o: Pick<ResolvedPolyglot, 'canManage' | 'canConfigure'>, req: PayloadRequest) => decide(o.canConfigure ?? o.canManage, req)

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/**
 * The text fields of the memory collection a `memoryAccess` Where may name. Date and id fields are left out: Payload
 * drops a clause whose date or id value it can't parse, and the rule then matches every row.
 */
const FIELDS = new Set(['scope', 'key', 'locale', 'source', 'text'])
const SCALAR_OPS = new Set(['equals', 'not_equals'])
const LIST_OPS = new Set(['in', 'not_in'])
const PATTERN_OPS = new Set(['like', 'not_like', 'contains'])
/** The longest `like` / `contains` pattern a rule may use. */
export const MAX_PATTERN = 200
// SQL wildcard and escape characters. SQL adapters can read them as wildcards, so a pattern holding one is refused on every adapter.
const SQL_WILDCARD = /[%_\\]/

/** One operator and its operand. Unknown operators (a typo, other case, geo and comparison operators) are refused: Payload drops what it doesn't know and matches every row. */
const conditionOk = (op: string, v: unknown): boolean => {
  if (SCALAR_OPS.has(op)) return typeof v === 'string'
  if (LIST_OPS.has(op)) {
    if (!Array.isArray(v) || v.length === 0) return false
    for (let i = 0; i < v.length; i++) if (!(i in v) || typeof v[i] !== 'string') return false // a hole is a missing value
    return true
  }
  if (PATTERN_OPS.has(op)) return typeof v === 'string' && v.trim() !== '' && v.length <= MAX_PATTERN && !SQL_WILDCARD.test(v) // an empty pattern matches every row
  if (op === 'exists') return typeof v === 'boolean'
  return false
}

/**
 * Is this a Where that really limits rows? Fail closed: only a plain object with at least one condition passes, where
 * every `and` / `or` is a non-empty, dense list of such Wheres, every other key is one of `scope`, `key`, `locale`,
 * `source` and `text`, and every condition uses a known operator (`equals`, `not_equals`, `in`, `not_in`, `like`,
 * `not_like`, `contains`, `exists`) with a real operand: a string, a non-empty list of strings with no holes, a boolean
 * for `exists`. A `like`, `not_like` or `contains` pattern is non-blank, at most 200 characters and holds no `%`, `_` or backslash:
 * SQL adapters can read those as wildcards, so `like: '%'` could match every row. `{}`, `{ and: [] }`, a Date, an
 * unknown field or operator (Payload drops it and matches every row), a date or id field, an undefined or null operand
 * (it runs as a match on the shared base), an empty list and an empty `like` or `contains` are all refused.
 */
export const usableWhere = (value: unknown, depth = 0): boolean => {
  if (depth > 8 || !isPlain(value)) return false
  const keys = Object.keys(value)
  if (!keys.length) return false
  return keys.every((k) => {
    const v = value[k]
    if (k === 'and' || k === 'or') {
      if (!Array.isArray(v) || v.length === 0) return false
      for (let i = 0; i < v.length; i++) if (!(i in v) || !usableWhere(v[i], depth + 1)) return false
      return true
    }
    if (!FIELDS.has(k) || !isPlain(v)) return false
    const ops = Object.keys(v)
    return ops.length > 0 && ops.every((op) => conditionOk(op, v[op]))
  })
}
