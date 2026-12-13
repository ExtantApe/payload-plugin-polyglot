# Test audit

Newest first.

## 2026-12-04: when the GraphQL guard is lost

Suite: 312 tests before, 315 after. The three new tests in `test/graphql-guard.test.ts` call the wrapped `graphQL.queries` on a stub query list, with no database.

- **Covered.** The guarded query replaces the generated `docAccessPolyglotMemory` and refuses a signed-out caller. A host query of the same name wins, so the guard is gone, as the README says. A host query of another name is kept and the guard stays.
- **Skipped.** A later plugin that overwrites `graphQL.queries` without calling the earlier function: that is the other plugin's code, and the README says how to avoid it.

## 2026-12-04: the GraphQL permissions query for memory rows

Suite: 307 tests before, 312 after. Five new tests run Payload's real GraphQL schema (`configToSchema`, with the signed-in user on the request). Before the fix the signed-out and out-of-scope tests failed: those callers got `{ read: null, delete: null }` for an existing id while a missing id got Not Found.

- **Covered.** `docAccessPolyglotMemory(id)`: signed out gets the same single error and no data for an existing, an out-of-scope and a missing id. A caller with a narrower scope gets the same answer for an out-of-scope and a missing id. A readable, deletable row answers with both permissions, and a readable row the delete rule hides answers with delete false. Plain `PolyglotMemory(id)` and `PolyglotMemories(where)` reads still work.
- **Skipped.** The Next.js GraphQL route (the tests run the schema directly), a host-defined memory collection, Postgres and SQLite.

## 2026-12-04: the document access route and read-only memory rows

Suite: 301 tests before, 307 after (`npx vitest run`; real Payload with in-memory MongoDB, fake translator). Three of the six new tests failed before the fix and pass after: signed out, a refused read rule, and a row that can be read but not deleted.

- **Covered.** `POST /api/<memory>/access/:id`: signed out gets one 403 for an existing, an out-of-scope and a missing id. A caller with a narrower scope gets the same 404 and body as a read for an out-of-scope and a missing id. A caller whose read rule refuses gets one 403 for every id. A readable, deletable row answers with both permissions. A readable row the delete rule hides answers 200 with delete false, over REST and through `docAccessOperation`, the call the admin edit view makes. `DELETE /:id` still answers the read's 404 for out-of-scope, missing and read-only ids and removes nothing.
- **Why.** Payload loads the row with access off before running access, so its own route told signed-out callers whether an id exists. The delete rule's 404 also reached Payload's permissions check, which could break the edit view for a row the caller can read.
- **Skipped.** The Next.js edit view was not run; the test calls the operation it uses. GraphQL, Postgres and SQLite were not run. The already-passing narrower-scope 404 case stays as a guard against regressions.

## 2026-12-04: deleting one memory row answers like reading it

Suite: 296 tests before, 301 after (`npx vitest run`; real Payload with in-memory MongoDB, fake translator). The two main tests failed before the fix (403 instead of 404) and pass after.

- **Covered.** `DELETE /api/<memory>/:id` and the Local API with `overrideAccess: false`: an id outside the caller's scope and an id that doesn't exist both get the same 404 and body as reading the out-of-scope id. An in-scope id still deletes. Bulk delete by `where` matches nothing out of scope. A refused rule (false, a string, a throw) or a signed-out caller still gets 403 for every id. Update is closed for everyone and answers one 403 for in-scope, out-of-scope and missing ids.
- **Why.** Payload answers a delete by id with 403 when a Where hides the row, and a read with 404, so a caller could test whether an id exists. The delete rule now looks the id up inside the caller's scope and answers 404 when it isn't there.
- **Skipped.** GraphQL, Postgres and SQLite were not run. Bulk delete was checked through the Local API only.

## 2026-12-04: SQL wildcards in memory access patterns

Suite: 274 tests before, 296 after (`npx vitest run`; real Payload with in-memory MongoDB, fake translator).

- **Covered.** `like`, `not_like` and `contains` patterns holding `%`, `_` or a backslash (alone, at either end, in the middle, and inside and/or) are refused by `usableWhere`. A plain pattern is still accepted, and `equals` and `in` still take those characters.
- **Why refuse.** SQL adapters can read `%` and `_` as wildcards, so `like: '%'` could match every row in a scope. Escaping depends on adapter internals the suite can't run, so the characters are refused on every adapter instead.
- **Skipped.** Postgres and SQLite were not run, so the wildcard behavior itself is unconfirmed there; the refusal doesn't depend on it. The 403 path is the one already covered for other refused operands.

## 2026-12-04: memory layers, review round 5

Suite: 259 tests before, 274 after, in 12 files (`npx vitest run`; real Payload with in-memory MongoDB, fake translator).

- **Covered.** The allow-list is now the text fields `scope`, `key`, `locale`, `source` and `text`, with the operators `equals`, `not_equals`, `in`, `not_in`, `like`, `not_like`, `contains` and `exists`. Refused with 403 on read and delete through the local API and over REST for a signed-in user, rows unchanged: an unparseable date bound (`less_than: 'garbage'`, `greater_than: ''`), a date field with `equals`, `like`, `in` or a boolean, `updatedAt greater_than_equal`, a valid date (date fields are out altogether), `id` with `in: ['nope']`, `'a,b'` or `0`, a comparison operator on a text field, number and boolean operands (alone and in a list), a 100,000-character `like` and a 201-character `contains`. Accepted: each of the eight operators, a 200-character `like`, `exists: false`, every allowed field name, and nested and/or.
- **Found by the audit.** The round 3 allow-list still let date and id fields through, and Payload drops a clause whose value it can't parse. Those fields and the comparison operators are removed; a comparison on a text field means nothing useful for a layer rule. The 500 answers for bad ids and dates became 403 at the same time.
- **Skipped.** Postgres and SQLite, GraphQL, and two server processes dropping the index together (as before).

## 2026-12-04: memory layers, review round 3

Suite: 220 tests before, 259 after, in 12 files (`npx vitest run`; real Payload with in-memory MongoDB, fake translator).

- **Covered.** `usableWhere` is now an allow-list: known memory fields and known operators only. Refused with 403 on read and delete through the local API and over REST for a signed-in user, rows unchanged: `EQUALS`, `Equals`, an unknown operator, an unknown field, a parsed `__proto__` field and operator, `near`, `all`, a good operator beside a typo, unknown operators inside and/or, sparse `in`, `in` and `and` lists with a hole, empty and whitespace `like`, empty `contains` and `not_like`, `exists` that isn't a boolean, object and Date operands. Accepted: each of the twelve operators, every field name, two operators on one field, nested and/or.
- **Found by the audit.** The count in the CHANGELOG (54 in the scope file) was wrong; it now says 107 and 3. The README has no test count to fix.
- **Skipped.** Postgres and SQLite, and two server processes dropping the index together (as before). Geo operators (`near`, `within`, `intersects`) have no geo field on this collection, so they are refused rather than tested for matching.

## 2026-12-04: memory layers, review round 2

Suite: 206 tests before, 220 after, in 12 files (`npx vitest run`; real Payload with in-memory MongoDB, fake translator).

- **Covered.** `memoryAccess` answers with an undefined or null operand (`equals`, `in`, `in: [undefined]`, a good id beside undefined, `in: [null]`, an empty `in` list, the same inside and/or, and beside a good condition) give 403 on read and delete through the local API and over REST for a signed-in user, with all three rows (two scopes and the base) unchanged. A scope of `''`, spaces or tabs is a failure with no write and no translator call, and still reads the base. `' P '` is trimmed to `P` and shares its layer.
- **Found by the audit.** `test/enabled.test.ts` "runs with exactly true" failed about one run in eight, even alone and with no change to that file. The test's `after()` mock ran the translation inside the save hook, before the write committed, so it sometimes read the page before it existed. The mock now keeps the work until `settle()` runs it. After the change that file passed 14 runs alone and 4 full-suite runs.
- **Skipped.** Nothing new beyond the round 1 skips (Postgres and SQLite, two server processes).

## 2026-12-03: memory layers, review round 1

Suite: 163 tests before, 206 after, in 12 files (`npx vitest run`; real Payload with in-memory MongoDB, fake translator).

- **Covered.** A scope answer that is not a string, null or undefined (5, 0, an object, an empty object, an array, true, false, a rejected promise) writes nothing, calls no translator, still reads the base, and writes nothing in a batch. Undefined is the base. `memoryAccess`: fourteen unusable answers (empty object, empty and/or, nests that end up empty, a Date, a good condition beside an empty or, a field with no operator, bare values, null, string, number, array) give 403 on read and delete with all rows still there, through the local API and over REST for a signed-in user, signed-out is 403 over REST, and a nested Where with real conditions works. Start-up: `read`/`delete` set to false, true, a string, null or an object throw, and functions, one side or nothing do not. Legacy index: three simultaneous drops repeated five times all finish, a simulated IndexNotFound is success, another error surfaces, a leftover `key_1` still gives the second site its text and the failed save is logged, start-up drops it, start-up logs an error when the drop fails and does not throw, and is quiet when the index is gone.
- **Found by the audit.** The reviewer's two mediums were real: the old code accepted those shapes, and each now has a test that refuses it.
- **Skipped.** Postgres and SQLite: not run. The README states that a NULL base scope can let duplicate base rows in there. A real second server process dropping the index at the same moment: needs two processes; the overlap is covered with real parallel calls and a simulated IndexNotFound.

## 2026-12-03: memory layers

Suite: 149 tests before, 163 after, in 12 files (`npx vitest run`; real Payload with in-memory MongoDB, fake translator).

- **Covered.** No `memoryScope`: base rows with no scope, one translation shared by every document, single and batch, and memory read only by admin users. Layers: scope row beats base row, base hit writes no site row, a miss writes to the scope and the other scope translates again for its own layer, null and empty-string scopes write to the base. Index: same key under two scopes stored, a second base row and a second scope row refused. A throwing scope: nothing written to any layer, no translator call, failed language reported, base still read. Batch: a sentence two scopes need is sent once and written twice, a sentence the base has is not sent. `memoryAccess`: a `Where` limits reads and deletes, `'yes'`, `false`, `[]` and a throw are refused (403), signed-out is refused, create stays off. Upgrade: `dropLegacyMemoryIndex` drops a hand-made `key_1` (which refused a second layer before), reports false when none is left, and the pair stays unique.
- **Skipped.** Payload creating the old index on its own: the old collection definition is gone, so the test makes `key_1` by hand. Postgres and SQLite: the helper and the `scope` query were only run on MongoDB. Payload's own access plumbing for a `Where` beyond what a find and a delete use.
- **Found by the audit.** Nothing failed on the final code. The first run showed that Payload answers 403 to a refused read instead of an empty list, which the tests now expect.

## 2026-11-16: language picker, requests and the notice

Suite: 56 tests before, 86 after, in 8 files (`npx vitest run`; real Payload with in-memory MongoDB for votes and access, jsdom for the picker).

- **Covered.** One vote per account per language (repeats, other letter case, six at once, and a direct create refused by the unique index); removal, including twice and leaving another account's vote alone; several languages per account; signed-out refused (401, nothing written); supported and unlisted languages refused (400); no create, update or delete through the API for members or staff, and an account reads only its own votes; the item source shape and that it carries no account ids; the Needs review tag shows only for flagged languages (data and picker); the Beta notice with and without the suggest link; search by English and native names, accents and case; unsupported-language list; the picker's labelled dialog, focus in and back out, Escape in two steps, Tab trap, arrow keys and Enter with `aria-activedescendant`, `aria-selected`, announcements, `lang` on names, and the vote flow.
- **Skipped.** Layout, bottom sheet and contrast: jsdom does not evaluate the media queries or render pixels, so these need a browser and a screen reader. `Intl.DisplayNames` output differs by runtime, so tests only use names that stable ICU data has had for years. The Roadmap side is its own repo's tests.
- **Found by the audit.** The focus trap counted the Close button, which is hidden on larger screens, as the last focusable element; it now ignores hidden controls (test added).

## 2026-11-11: `enabled` takes only an exact true

Suite: 38 tests before, 47 after, in 5 files. Closes the `enabled` note under "Skipped" below.

- **The change.** `src/access.ts`: `translationEnabled` (no `enabled` is on; otherwise `exactlyTrue`, so a throw or rejection is off). Used by the publish hook, the coverage endpoint's `enabled` flag and the sync endpoint.
- **Tests.** `test/enabled.test.ts`, its own install with a fake translator and Next's `after()` mocked to run the work at once: seven non-answers (`1`, `'yes'`, `{}`, an array, a resolved `'true'`, a throw, a rejection) mean nothing is translated on publish, sync is 400 (never a 500), and coverage reports off; exactly `true` translates on publish and from sync; no option means on.
- **Mutation checks.** 6, each a Python string replace restored byte for byte (SHA-256 checked); all 6 fail: the helper taking any truthy answer; the old check back in the hook, in sync, or in coverage; the hook's check removed; no option meaning off (survived until the "no enabled option" test was added).
- **Sweep, added the same day.** `syncAll()` asks `enabled` first, with the caller's request or a `createLocalReq` one with no user, and returns `stopped: 'off'` (logged) unless it's exactly `true`, dry runs included. Suite 47 → 56. Tests: `false` and the seven non-answers make no translator calls and read no documents, plain and dry run; `true` sweeps a pending page, and `enabled` saw the payload and a userless local request. Mutation checks, 5, all fail: the check removed, any truthy answer taken, a throw escaping, dry runs let through, no request passed.

## 2026-11-11: managing translations fails closed

Suite: 32 tests before, 38 after, in 4 files (`npx vitest run`, real Payload, in-memory MongoDB, the fake translator only; nothing is sent to a translation service). The test install now has two auth collections, `users` (the admin collection) and `members`.

- **The change.** `src/access.ts`: `exactlyTrue` (only `true` passes; a throw or rejection is `false`), `isAdminUser` (the user's collection equals `admin.user`), `mayManage` and `mayConfigure` (signed in, then the site's rule or, with none, admin users only; exactly `true`). Used by the coverage and sync endpoints (401 or 403, never a 500), the settings global's read and update (it no longer passes the site's answer to Payload), the Translations view, nav link and stop banner, and the memory and status collections' read and delete (before: anyone signed in).
- **Tests.** `polyglot.test.ts` "who manages translations": with the default, a member is 403 at coverage, sync, settings read and update, memory read and status delete, and an admin user gets in (sync checked through `enabled: false`, so nothing is translated); six non-answers from `canManage` (`1`, `'yes'`, `{}`, a query-shaped object, a throw, a rejection) are 403 everywhere; with `true`, the site's rule decides; not signed in is refused even when `canManage` says `true`; the same six from `canConfigure` refuse the settings while managing still works. `admin-access.test.ts`: the view, link and banner by default for a member (no) and an admin (yes), for signed-out people when `canManage` says `true` (no), and for the non-answers (no).
- **Mutation checks.** 13, each a Python string replace restored byte for byte (SHA-256 checked); all 13 fail the suite: truthy passing in `exactlyTrue`; errors rethrown; the old any-signed-in default; `isAdminUser` without the collection check; the sign-in check dropped (survived at first; the signed-out-with-`true` tests were added for it); `canConfigure` ignored; the old truthy check or the site's raw answer back in the settings global; the old check back in the endpoints, the view, and the nav link and banner; memory and status open to anyone signed in.
- **Skipped.** The view is checked through its element tree with Payload's admin shell stubbed, not in a real admin. `enabled` (whether the engine may run here) is a spending switch, not access, and still takes a truthy answer; noted for the lead.

## 2026-11-10: the lead's fixes after the first audit

Suite: 28 → 32 tests in 4 files. In-memory MongoDB and the fake translator only.

**Fixed: dotted paths into groups.** In `visitPaths` (`src/text.ts`), the `else if` for groups belonged to the `if` inside the array loop, so a path like `meta.title` found no text. The field was made per-language but never translated. Arrays and plain fields were fine. The branches now have braces, and a group is walked like a row.

This also closed a half-translation gap: since group text wasn't counted, a document with `meta.title` could be written in a language with its other fields translated and the group left in the default language. Group text now counts, so a language is written only when every listed text, groups included, has a translation.

Existing documents with group paths get a new fingerprint, so the next sweep translates their group text once.

Tests (`polyglot.test.ts`): "translates a dotted path into a group, and leaves the group's other fields shared", "writes nothing for a language whose group text the engine left out", and `visitPaths` "reaches into groups, arrays, groups in arrays and plain fields, and only the listed paths" and "ignores missing paths…". The earlier array, plain-field and half-translation tests still pass.

Mutation check: putting the misplaced `else` back fails all 3 group tests; restored byte for byte.

## 2026-11-10: first audit

Suite before: 11 tests in 2 files. After: 28 tests in 4 files. Every test uses fakes: an in-memory MongoDB, a fake translator, a fake `fetch` for Microsoft and a fake Anthropic client. Nothing reaches a real service.

### Promises and the tests that prove them

| Promise (README, code docs) | Test |
| --- | --- |
| Listed fields become per-language; slugs, links and unlisted row fields stay shared | `polyglot.test.ts` "translates every language, leaving links, slugs and placeholder copy alone" |
| Dotted paths reach into arrays (`sections.heading`) | same test |
| Dotted paths reach into groups | **Gap, failing: see "Bug found"** |
| Identity fields (`slug`, `path`) never change when another language is saved | "never changes the slug when another language is saved" (added) |
| Lorem ipsum is never sent | "translates every language…" |
| Unchanged documents cost nothing; only edited sentences are sent | "costs nothing when nothing changed…" |
| A reviewed language is left alone while the review matches, and its mark clears when the source or text changes | "clears a review the source has moved past…", "a review goes stale" |
| Sweep, batch API, dry run, drafts left out | "sweeps everything, through the batch API when asked" |
| Coverage, and Translate now by collection and language | "reports coverage and translates by collection and language on request" |
| A used-up quota stops cleanly; the next run continues | "stops cleanly when the engine quota is used up…" |
| `onStop` runs once; the stop clears on the next success | "tells admins once when credits run out…" |
| Settings: pause, skipped languages, terms, notes, glossary, usage | "follows the Translation settings…" |
| Per-sweep character cap | "stops a sweep at the character cap from Translation settings" (added) |
| A half-translated language is never written; it retries next run | "writes nothing for a language the engine only half translated…" (added) |
| An ordinary engine error is a failure, not a stop | "records an engine error as a failure, not a stop" (added) |
| Endpoints: signed-out 401, `canManage` refusal 403, `enabled` off 400 | "refuses the endpoints to signed-out people…" (added) |
| Memory and status collections: no reads signed out, no writes by anyone | "keeps memory and status hidden…" (added) |
| Settings global: no reads signed out; `canConfigure` falls back to `canManage` | `engines.test.ts` "Translation settings access" (added) |
| Admin link, stop banner and view only for people who may manage | `admin-access.test.ts` (added) |
| Microsoft: placeholders and kept terms protected; 403 stops | `polyglot.test.ts` "microsoft translator" |
| Microsoft: the key goes only in a header to the configured endpoint, never in URL or body | `engines.test.ts` "sends the key only as a header…" (added) |
| Microsoft: 401 stops as `auth`; 429 retried; other failures are errors | `engines.test.ts` (added) |
| Claude: Haiku default, no fallback on Haiku; notes and glossary sent; lost placeholders refused | `claude.test.ts` |
| Claude: errors that need someone to act are recognized | `claude.test.ts` |
| Claude: replies keep only asked-for keys; bad JSON and cut-off replies give nothing | `engines.test.ts` (added) |
| Claude: a refused key becomes an `auth` stop; overload is not a stop | `engines.test.ts` (added) |
| Claude batch: stops only when credits left nothing; partial results kept | `engines.test.ts` (added) |

### Gaps added

- Endpoint refusals (401, 403, 400 when turned off).
- Access on the memory and status collections and the settings global, including `canConfigure`.
- Admin link, banner and view hidden from people who may not manage translations (template and client component mocked; only the access decision is tested).
- Translation keys don't leak into URLs or request bodies (Microsoft).
- Stop handling: Microsoft 401 and 429, Claude refused key, Claude batch credits.
- Claude output checks: unknown keys, empty text, bad JSON, cut-off replies.
- Data safety: half-translated languages aren't written; engine errors aren't stops; slug stays put; character cap holds.

### Gaps skipped

- Translate on publish inside Next.js (`after()`): needs a running Next.js request. The sweep covers the same `translateDocument` path, and outside Next the hook is a no-op by design.
- Reviewed languages on the batch path: the batch step only fills memory; writes still go through `translateDocument`, which the reviewed test covers.
- `languageStatus` returning `source`, `localizeFields` inside tabs, rows and collapsibles, `describe` and `writeContext` pass-through: trivial or Payload field plumbing.
- Microsoft request grouping (900 items or 40,000 characters): a cost detail, not safety; worth a test if the limits change.
- The client dashboard's rendering: UI, not a promise the README makes beyond "shows coverage".

### Bug found (test left out)

- `src/text.ts:74-75`: in `visitPaths`, the `else if` binds to the inner `if (row && …)` inside the `for` loop, not to `if (Array.isArray(value))`. A dotted path into a **group** (`meta.title`) finds no text, so it is localized but never translated. Paths into arrays work. The README says dotted paths "reach into arrays/groups". A test was written and fails; it was left out so the suite stays green.

### For the lead

- Fix the group-path bug above, then add the test (`visitPaths({ meta: { title: 'Hello there' } }, ['meta.title'], …)` should find the text).
- An end-to-end test of translate on publish under Next.js, so the after-response path is proven.

## 2026-12-13: notice colors

The machine and reviewed notices moved from fixed colors to Color Theory's warning and success tokens.

**Gap added:** `test/noticeColors.test.ts` checks each mapping and fallback in light and dark rules, and that no bare color is left in the kind rules.

**Skipped:** how the notices look on a real site.
