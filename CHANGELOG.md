# Changelog

## Unreleased

- **Security release: yes, hardening. Host action: none. A signed-out `POST /api/<memorySlug>/access/:id` now gets a 403 for every id, where it got 200 for an id that exists and 404 for one that doesn't.**
- **The permissions route for one memory row no longer shows whether an id exists.** Payload loads the row with access off before it runs access, so the memory collection now has its own `POST /access/:id`, listed ahead of Payload's. Signed out gets one 403 for every id. A signed-in caller gets the same 404 as a read for an id outside their read scope and for one that doesn't exist. A row the caller can read answers as before.
- **A row the caller can read but not delete answers normally in the permissions check.** The 404 from 0.5.3 was thrown for any call to the delete rule with an id, including Payload's permissions check, which could break the admin edit view for such a row. It is now thrown only for a real delete, so the check answers `delete: false`. `DELETE /:id` still answers 404 for ids out of scope, missing, or readable but not deletable.

Tested: new tests in `test/memory-scope.test.ts` (signed out, signed in with a narrower scope, refused read rule, readable and deletable row, readable and read-only row over REST and through Payload's `docAccessOperation`, delete by id). MongoDB only.

Not tested: the Next.js admin edit view itself (reasoned from the call it makes, `docAccessOperation`, which the test runs directly), GraphQL, Postgres and SQLite.

## 0.5.3 (2026-12-04)

- **Security release: yes, hardening. Host action: none. A client that relied on a 403 for deleting an id outside its scope now gets a 404.**
- **Deleting a memory row by id answers like reading it.** An id the caller can't see and an id that doesn't exist both get the same 404 and body, over REST and the Local API, where delete used to answer 403 for an out-of-scope id. Bulk delete by `where` still matches only rows in scope. A refused rule and signed-out requests still get 403. Nothing is allowed that wasn't before.

Tested: new tests in `test/memory-scope.test.ts` (REST and Local API, in scope, out of scope, missing id, refused rule, update). MongoDB only.

Not tested: GraphQL, Postgres and SQLite.

## 0.5.2 (2026-12-04)

- **Security release: yes, hardening. Host action: a `usableWhere` rule that puts `%`, `_` or a backslash in a `like`, `not_like` or `contains` pattern now gets a 403; switch it to `equals` or `in`.**
- **`memoryAccess` refuses `%`, `_` and backslash in `like`, `not_like` and `contains` patterns.** SQL adapters can read them as wildcards, so `like: '%'` could match every row in a scope. A rule that uses one now gets a 403, like any other refused operand; use `equals` or `in` for exact values.

Tested: new tests in `test/memory-scope.test.ts` for the three operators with each character, alone and nested, plus plain patterns and `equals` / `in` still accepted. MongoDB only.

Not tested: Postgres and SQLite (not run, so the wildcard behavior there is unconfirmed; the refusal doesn't depend on it).

## 0.5.1 (2026-12-04)

- **Security release: no. Host action: none.** Updates the `dompurify` dependency from 3.4.17 to 3.5.1.

## 0.5.0 (2026-12-04)

- **Security release: no. Host action: only if you turn on `memoryScope` on an existing MongoDB (see Memory index changes below).**

- **Memory layers.** Optional second layer in the translation memory: a shared base plus a layer for each scope on top. New `memoryScope({ collection, doc })` returns a scope id or `null` (the base). A scope reads its own layer and the base, its own entry wins, new translations save to the document's own layer, and a base hit writes nothing. A scope callback that throws, or answers anything but a scope id, `null` or `undefined` (an empty or whitespace-only string, a number, object, array or boolean; spaces around an id are trimmed), writes nothing to any layer and counts the missing languages as failed; the base is still read. Sweeps with a batch translator send a sentence two scopes need once, then write a row per scope. Polyglot has no site concept; the host names the scope. With no `memoryScope`, behavior is unchanged.
- **`memoryAccess`.** New `{ read?, delete? }` options for the memory collection. Each is a function that returns `true` or a `Where` with a usable condition (for example `{ scope: { in: [...] } }`), the same contract as `canManage`. Signed-out requests are refused, and any other answer is no: `false`, `{}`, `{ and: [] }`, `{ or: [] }`, nests that end up empty, a Date, a throw, any `undefined` or `null` operand (also inside lists and inside and/or), an empty list, a list with a hole, an empty or whitespace-only `like` or `contains`, a field that is not a memory field, and an operator the plugin doesn't know (a typo such as `EQUALS` included, since Payload drops it and matches every row). Accepted fields: `scope`, `key`, `locale`, `source`, `text` (date and id fields are refused, since Payload drops a clause it can't parse and the rule would match every row). Accepted operators: `equals`, `not_equals`, `in`, `not_in`, `like`, `not_like`, `contains` and `exists`, with string operands (a list of strings for `in` and `not_in`, a boolean for `exists`); a `like`, `not_like` or `contains` pattern is non-blank and at most 200 characters. Setting `read` or `delete` to anything but a function (`false` and `true` included) now stops the plugin at start-up. Defaults stay as they were (`canManage`). Create and update stay off.
- **Memory index changes.** The memory collection has a new `scope` text field and its unique index is now `(key, scope)` instead of `key` alone. Existing rows become the base with no data change. **Upgrading:** Payload does not drop indexes, so on an existing MongoDB the old `key_1` unique index stays and would refuse a second layer. Run `await dropLegacyMemoryIndex(payload)` once (new export), or `db.getCollection('<memory collection>').dropIndex('key_1')`. Sites with no `memoryScope` don't need to. With `memoryScope` set on MongoDB, the plugin drops the old index at start-up (ignoring "index not found") and logs an error if `key_1` is still there. `dropLegacyMemoryIndex` is now safe to run twice and at the same time as another call, and `hasLegacyMemoryIndex` is exported. A duplicate-key error when saving a memory row is logged and never fails the request, and the translation is still used for that page. Postgres and SQLite were not tested; with a NULL base scope they can hold duplicate base rows (see the README).

Tested: 274 tests (122 in `test/memory-scope.test.ts`, 3 in `test/memory-default.test.ts`): no option writes scope-less rows and reuses them for every document, single and batch; a scope row beats a base row; a base hit writes no scope row; a miss writes to the scope and a second scope translates again for its own layer; a null scope writes to the base, and an empty or whitespace-only scope is a failure, with spaces around an id trimmed; the compound index allows the same key under two scopes and refuses a second base row or scope row; a throwing scope writes nothing and calls no translator, and still reads the base; batch sends a shared sentence once and writes two rows, and skips one the base has; `memoryAccess` with a `Where` limits reads and deletes, other answers and signed-out requests are refused; `dropLegacyMemoryIndex` drops a hand-made `key_1` and is safe to run twice; a non-string scope answer (number, zero, object, empty object, array, true, false, a rejected promise) writes nothing, calls no translator, still reads the base, and writes nothing in a batch; undefined is the base; unusable `memoryAccess` answers (`{}`, empty and/or, nests that end up empty, a Date, `{ scope: {} }`, bare values, null, string, number, array) give 403 on read and delete through the local API and over REST for a signed-in non-admin with the rows unchanged, and a nested Where with real conditions is accepted; `memoryAccess.read` and `.delete` set to `false`, `true`, a string, null or an object refuse to start; two to three `dropLegacyMemoryIndex` calls at once, repeated five times, all finish; a simulated IndexNotFound counts as success and another error surfaces; a leftover `key_1` still gives a second site its translation and logs the failed save; start-up drops the index and logs an error when the drop fails, without throwing. Real Payload with in-memory MongoDB and a fake translator.

Not tested: Postgres and SQLite (the helper is MongoDB only, and the index and `scope` query were only run on MongoDB); a real database that had memory before this change (the old index was made by hand in a test); a real concurrent drop from two separate server processes (the overlap is real calls in one process, plus a simulated IndexNotFound); a real translation engine; the admin list view of the memory collection with a scoped `Where`; many scopes at volume; a real browser.

## 0.4.0 (2026-11-26)

- **Who can mark a translation reviewed (2026-11-16).** New `canReview({ req, doc, locale })` option. The Reviewed by a human field now has field-level update access: each language a save adds or removes must pass `canReview` with exactly `true`, or the whole change to that field is dropped. A throw, a rejection, another answer or no user is a no. **Behavior change:** the default is users of the admin collection only; before, anyone who could edit the document could mark a language reviewed. Sites with translators pass `canReview` (README has an example).
- **Report a problem with a translation.** `reports: true` (default off, exact `true` only) adds `POST /polyglot/reports` and the `polyglot-reports` collection. Signed-in accounts only; the message is capped at 500 characters; 10 reports an hour per account. Admins and `canReview` reviewers (for their languages) read; nobody writes through the API.

- **Review fixes (PR 6).** Create and duplicate follow the same `canReview` rule as update, and a new document starts with nothing reviewed. **Behavior change:** a reviewed mark now comes off when that language is edited (unless the same save adds it), and at the next sync when the default language changed or no fingerprint is on record; the language is then translated again. Before, a reviewed language was kept untouched and flagged stale. Reviewers no longer read the reporter's account on a report (admins do), and deleting an account deletes its reports. New `canReviewByRole` helper and exported `CanReview` and `ReviewArgs` types; the README shows a translator role on a roles field and with an access-control plugin.

Tested: 149 tests (`test/review.test.ts`, `test/polyglot.test.ts`): create and duplicate by admin, member and local API; mark kept, cleared on edit, kept when added in the same save, cleared at sync with no fingerprint and on source change, untouched on dry run; reviewers get no account and cannot filter on it; reports erased on account deletion in both auth collections; `canReviewByRole` allow and refuse cases. Real Payload with in-memory MongoDB and a fake translator.

Not tested: a real translator workflow in the admin UI, the field in a Payload version other than the one in devDependencies, saves with `locale: 'all'`, and the README's access-control plugin pattern (written against the common shape, not run).

- **Language picker.** `<LanguageSwitcher>` in `/client`: a button showing the current language that opens a searchable list, a bottom sheet on phones and a popover on larger screens. Search matches English and native names ("German" finds Deutsch) using `Intl.DisplayNames`. Combobox and listbox pattern with keyboard support, screen reader names and announcements, focus management and a focus trap. Themed with `--pg-*` variables that fall back to `--palette-*`. `languageList(payload)` supplies the site's languages.
- **Needs review tag.** A per-language setting, Languages tagged Needs review, in Translation settings. The picker tags only those languages.
- **`<TranslationNotice>`** in `/rsc`: the Beta note on every unreviewed machine translation (with a suggest link), plus reviewed and not-yet-translated notes.
- **Language requests** (`requests: true`, default off). Search continues into unsupported languages; signed-in accounts vote, one vote per language per account, removable, several languages allowed. New collection `polyglot-language-requests` (no writes through the API, unique key) and endpoints `GET /polyglot/requests`, `POST` and `DELETE /polyglot/requests/:language`. `languageRequestsSource()` returns the requests as items for a plugin that accepts item sources.

Tested: 86 tests (30 new): vote uniqueness including a race and the database index, removal, several languages, signed-out refusal, no writes to another account's votes through the API, the Needs review tag, English and native name search, the picker's keys, ARIA and requests in jsdom. Real Payload with in-memory MongoDB and a fake translator.

Checked in a real browser (Chromium, desktop and a 375 px phone width, keyboard only) with made-up languages. That pass found and fixed three things: a reply missing `mine` blanked the page, so the reply is now read defensively; a browser without native-name data showed the English name marked as the other language, so it is now marked English; and the phone sheet jumped in height while typing, so it now holds 70% of the screen. Request rows now show a visible Vote or Voted label. 89 tests.

Review fixes (PR 5): requests turn on only for an exact `true`. Staff (`canManage`, else admin users) can delete votes through the API; others cannot. Deleting an account in any auth collection deletes its votes (`afterDelete`). The language route parameter is no longer decoded twice (`/requests/%25` gave a 500, now 400). Counts are cached for 30 seconds and cleared on every vote change. The live region sits inside the dialog (aria-modal hides anything outside it), empty when it mounts and filled on the next tick, the Voted state is in the option's accessible name, and site-language names that fell back to English are marked `lang="en"`. The Reviewed by a human field is left open to anyone who can edit the document (unchanged; owner to decide).

Tested (review fixes): 102 tests (13 new): requests off for unset, false, "false", 1 and an object, with no collection and 404 on all three endpoints through Payload's real endpoint handler; on for `true`; staff delete allowed, member, other member and signed-out refused; account deletion removes only its votes; `%` gives 400; cache cleared on vote and unvote; live region inside the dialog and empty at mount, Voted name; English fallback `lang`.

Not tested: a screen reader, a real phone with its keyboard open, measured color contrast, and Roadmap itself (only the item shape is tested).

## 0.3.0 (2026-11-11)

- **Behavior change (2026-11-11): only admin users manage translations by default.** With no `canManage`, any signed-in account of any auth collection, members included, could start translations (which can cost money), change Translation settings, and read or clear the translation memory and status. Now only users of the admin collection (`admin.user` in the Payload config) can. Sites relying on the old default must pass the option.
- **Only an exact `true` from `canManage` or `canConfigure` counts.** Any other truthy answer, an object or an error is a no: 401 or 403 from the endpoints, never a 500, and no view, menu link or banner. The settings global no longer passes the site's answer to Payload as its access.
- The translation memory and status collections are now read and cleared by managers only, not by anyone signed in.
- **Only an exact `true` from `enabled` turns translation on (2026-11-11).** Any other truthy answer, an object or an error now means turned off: no translation on publish, "Translate now" answers 400 rather than a 500, and the dashboard shows it off. With no `enabled`, translation runs as before.
- **`syncAll()` asks `enabled` too (2026-11-11).** A sweep, dry runs included, is skipped unless it answers exactly `true`; it returns `stopped: 'off'` and logs "sweep skipped: translation is off". Before, a scheduled sweep translated (and spent) while translation was off. From a cron or script, `enabled` gets a local request with no user (`createLocalReq`); "Translate now" passes its own request.

Tested: 56 tests (18 new, in `test/enabled.test.ts`), 24 mutation checks (11 for `enabled`), with a fake translator only.

Earlier versions: see the GitHub releases.
