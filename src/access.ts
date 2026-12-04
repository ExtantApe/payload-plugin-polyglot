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

/** An operand that Payload could read as "no value" (undefined, null) or that holds one, or an empty list, is refused: it can match the shared base. */
const operandOk = (v: unknown, depth = 0): boolean => {
  if (depth > 8 || v === undefined || v === null) return false
  if (Array.isArray(v)) return v.length > 0 && v.every((x) => operandOk(x, depth + 1))
  if (isPlain(v)) return Object.keys(v).length > 0 && Object.values(v).every((x) => operandOk(x, depth + 1))
  return true
}

/**
 * Is this a Where that really limits rows? A plain object with at least one condition, where every `and` / `or` is a
 * non-empty list of such Wheres and every other key holds a non-empty operator object whose operands are all real
 * values: `{ scope: { in: ['a'] } }`. `{}`, `{ and: [] }`, `{ or: [] }`, a Date, nests that end up empty, an operand
 * that is undefined or null (`{ scope: { equals: undefined } }` runs as a match on rows with no scope, the shared
 * base), `undefined` or null inside a list, and an empty list are all refused.
 */
export const usableWhere = (value: unknown, depth = 0): boolean => {
  if (depth > 8 || !isPlain(value)) return false
  const keys = Object.keys(value)
  if (!keys.length) return false
  return keys.every((k) => {
    const v = value[k]
    if (k === 'and' || k === 'or') return Array.isArray(v) && v.length > 0 && v.every((w) => usableWhere(w, depth + 1))
    return isPlain(v) && operandOk(v)
  })
}
