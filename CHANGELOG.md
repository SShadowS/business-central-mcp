# Changelog

All notable changes to `business-central-mcp` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `bc_run_report` reads and sets the data item filters of a report's request page. `dataItems`
  lists each data item with its filter lines, FlowFilters included, as BC holds them, and
  `includeFilterFields` lists every field that can be filtered on. `filters: [{ dataItem?, field,
  value }]` sets filters in BC's filter syntax on any filterable field, an empty value removes one,
  and `clearFilters` removes them all, also the ones BC preloads from the last run. With `format`
  the report then runs with those filters and `dataItems` shows what it ran with, so a filtered and
  an unfiltered data-only Excel can be compared. `pageContextId` addresses a request page that is
  already open, in place of `reportId`. BC checks a filter value when the report runs: a value it cannot
  use fails the run with BC's text, and a request page passed by `pageContextId` stays open. When
  the call could not do all it was asked, `success` is false and `note` says what is missing:
  `filtersNotSet` lists the filters that were never set because BC opened a dialog first, and a
  report without a request page has already run with the call (a result, not an error, so the
  `operationId` is kept and a retry does not run it again).

### Changed

- A request page opened by an action no longer lists a `factbox:<data item>` section for each data
  item filter. Those sections held no fields; the filters are in `bc_run_report`'s `dataItems`.

### Fixed

- `bc_run_report` with a `format` the report does not offer left the "Choose file type" dialog open
  above the request page: the next page open failed with `MODAL_RECONCILE_ERROR` and the session was
  reset. The dialog is cancelled, and a request page the call opened is closed. A question BC asks
  before it renders the file is returned in `dialogsOpened` instead of an error.
- `bc_run_report` with a `format` answered `PROTOCOL_ERROR` for a report without a request page,
  although the report had run, and for a report that asks a question before its request page, whose
  question stayed open unanswered. Both are results now, as for a call with filters: a `note` that
  the report has already run, or the question in `dialogsOpened`. A run with a `format` also returns
  `dataItems`, the filters the report ran with.

## [3.7.1] - 2026-12-25

### Security

- `cheerio` is no longer a dependency. It brought in `parse5`, `domutils`, `htmlparser2` and
  `css-what` versions with known denial-of-service advisories, and no fixed `cheerio` release
  exists. It only read the antiforgery token from the on-prem sign-in page.
- The minimum versions of `ws`, `zod` and `uuid` are raised past their known advisories.

## [3.7.0] - 2026-12-25

### Added

- `BC_AUTH=microsoft` (BC Online, opt-in, needs `BC_CLIENT_ID`): the UI tools sign in on
  Microsoft's own sign-in page in the default browser (authorization code + PKCE, loopback
  redirect) instead of the local password window. The token opens the web-client session through
  the cluster's `AUTHENTICATETOKEN`, is cached and refreshed silently, and also serves `bc_query`
  and BC's MCP tools, so one sign-in covers everything. It relies on undocumented endpoints, and
  features where BC itself calls other Microsoft services as the user may not work; see
  `docs/saas.md`. Not tested yet: a session kept in use while its token runs out.
- `bc_read_data { section, forRows }` reads a FactBox, or another part of a page with a list, for
  up to 25 rows of that list in one call, with one entry in `results` per row (#122). It replaces a
  `bc_navigate` select and a read per row. The page's current row moves and stays on the last row
  read. A bookmark the list has not loaded is refused before anything is sent; a dialog or an error
  stops the call, and `stopped` names the row next to the rows read so far.
- AL notifications (the bar on top of a page, e.g. the credit limit or overdue balance warning) are
  reported in `messages` with type `Notification`, by every tool that returns `messages`. They
  were dropped without a hint. When one has buttons, `actions` lists them, and `bc_execute_action`
  on the page presses one by its caption.

### Fixed

- Duration, BigInteger, GUID, Char and Byte fields on a card were left out of the result, e.g. "Job
  Timeout" on Job Queue Entry Card 673, and `bc_write_data` did not find them. They are fields like
  any other now, with the new types `duration` and `guid` (BigInteger and Byte are `integer`, Char `text`).
- `bc_write_data` could report `confirmed` for a large integer when BC held a neighbouring value
  (2000000001 and 2000000002). Integers are compared exactly now.
- An empty date, time or datetime in a list cell or lookup row came back as BC's raw value,
  `0001-01-01T00:00:00+00:00` or `/Date(-62135596800000)/`. It is `null` now, like every other
  empty cell, and a new line whose only values are empty dates counts as empty (`newRowBookmark`). `previousValue` of
  `bc_write_data` had the same raw value.
- A list kept its old rows after an action on another page or dialog, or after closing a card, even
  when BC refreshed it: `bc_execute_action` on a dialog's or card's `pageContextId` and
  `bc_close_page` dropped the changes BC sent for the other open pages. They are applied now, and
  that page's `stateVersion` goes up. `bc_close_page` lists other pages and dialogs that
  closed in the same call in the new `closedPages`, like `bc_respond_dialog`.
- A FactBox stayed on the previous record when another call (`bc_run_report`, `bc_open_page`,
  `bc_search_pages`, `bc_close_page` of another page) came right after the row change: BC sent the
  new content with that call, and it was dropped. It now reaches the page it belongs to.
- The REST hint for `COMPANY_NOT_RESTORED` names the ways out, since REST cannot switch company:
  the MCP tool on the same server, or a restart.

## [3.6.0] - 2026-12-24

### Added

- `bc_lookup_select` sets a lookup field by choosing one of the rows `bc_lookup` returned (by its
  `bookmark`, with the same `search`), the way a user picks a row in the field's lookup: BC fills
  the field from that record. Use it when typing the code with `bc_write_data` does not take.
  The result reports the field like `bc_write_data` (`status`, `newValue`, `previousValue`) plus
  the chosen row; a bookmark the lookup has not loaded is refused with `INVALID_BOOKMARK` before
  any row is chosen. A lookup a dialog keeps open is returned as `lookupOpen` and can be cancelled
  with `bc_respond_dialog`. `bc_lookup` itself still never changes the field.
- `bc_open_page` returns `messages: [{ text, type }]`, the AL `Message()` texts the page showed
  while opening, as `bc_execute_action` does (#105). They were dropped.
- `messages` also on `bc_navigate`, `bc_close_page`, `bc_run_report`, `bc_wizard_navigate` and
  `bc_upload_file`, and on `bc_lookup` and `bc_read_data` when there are any. `bc_execute_action`
  with a `bookmark` or `rowIndex` includes what selecting the row showed.
- `bc_read_data` returns `validationWarnings` when BC rejects a filter value, e.g. "abc" on a
  number column. The rows came back as if the filter had worked.
- `dialogsOpened` on `bc_open_page`, and on `bc_read_data` when BC asked something.
- `bc_open_page` takes `filters` and `columns`, so a list opens on the rows and columns you need
  instead of returning everything first. The result then holds only the header section, without
  cues, add-in data or record-based captions; the other sections are listed in `otherSections`
  without content (a FactBox loads for the record BC had selected before the filter). If BC does not take a
  filter, the page is closed and only the error is returned.

### Changed

- `bc_read_data` refuses two filters on the same column in one call. BC keeps one filter per
  column, so the last one won and returned rows the first excluded. Combine them in one value:
  `1002..1005&1003`.
- Refusals that send nothing (a bad `reportId`, upload arguments, filter or sort on a section
  without rows, an unknown dialog response) answer `INPUT_VALIDATION_ERROR`, and a disabled wizard
  step `ACTION_DISABLED`. They were `PROTOCOL_ERROR`, which reads as "may have reached BC".
- `bc_lookup` answers `FIELD_NOT_FOUND` for an unknown field (its names are in
  `availableFields`, were in `lookupableFields`), and `INPUT_VALIDATION_ERROR` for a field without a
  lookup or with an AL OnLookup trigger. They were `PROTOCOL_ERROR`, though nothing had been sent.
- `bc_write_data` no longer reports a write as successful when BC did not take it. Each result has
  a `status`: `confirmed` (BC reported the value back, formatting aside), `unchanged` (the field
  already held it), `adjusted` (BC stored another value, e.g. a completed name or a rounded
  amount), `reverted` (BC put the previous value back: the page's validation refused it without
  an error), `unconfirmed` (no error and no new value: the field still holds the previous one),
  `awaitingDialog` (the write, or saving it, opened a dialog; whether the value is kept depends on
  the answer, and the call's later fields are not sent), `notSaved` (the page holds the value, but BC saves nothing while
  another field of the same record holds a rejected value) or `notSent` (the value was not sent). `success` and `allSucceeded` are true only for `confirmed`
  and `unchanged`, and `previousValue` shows what the field held. Before, every write BC did not
  answer with an error was `success: true`, a write BC answered with the previous value was
  `success: true, echoed: true`, and an adjusted value counted as success. Numbers, dates, times,
  options, booleans, GUIDs and Code upper-casing are compared by meaning; a number or date BC
  could read two ways ("1,000", "1.125", "01-02-2026") is only confirmed when it equals BC's display.
- On regular pages (card, list, document, worksheet and their parts) BC now saves the record with
  the last field of a `bc_write_data` call (`AlwaysCommitChange`, as the web client sends when "save
  values promptly" is on), so the table's OnModify sees all fields of the call. When that
  last one is or becomes read-only or hidden, BC is asked to save the record itself. Before, a card kept the written values until it closed, so a second
  page on the same record showed the old values, and a session that ended first lost them. A save
  error now answers the write itself. Pages that save a row only when you leave it (DelayedInsert), new records not yet
  inserted, the Notes and Links cards, unbound and temporary-table forms, and dialogs (modal
  pages, request pages, wizards, whose Cancel still discards) keep BC's save-on-leave behaviour.
- `bc_write_data` refused a cell as "not editable on this row" when only the row not being selected
  made it so, e.g. "Type" on every sales line but the current one, new lines included. The row is
  now selected before the cell is judged.

### Fixed

- BC Online sign-in window: an account that has both push approval and authenticator codes can now
  sign in with a code. The push still goes out by itself, but the window ignored a typed code; it
  now shows a code field next to the number and takes a code at any time, also after the push was
  denied, could not be sent or got no answer within 90 seconds. A wrong, expired or reused code is asked for again (3 tries) instead
  of ending the sign-in, a code nobody waits for is refused with a message, and the code request
  carries the challenge's `SessionId`.
- BC Online sign-in window: a single failed request while the window waits for the push approval
  ended the sign-in. It now keeps waiting, and a network error names its cause (`ECONNRESET`).
- BC Online sign-in window: when Microsoft asks the account to set up a sign-in method (e.g. a
  passkey), the error says to do or skip that once in a browser. It was "still on Entra
  (ConvergedProofUpRedirect)".
- BC Online sign-in window: a push without number matching showed "0" as the number to pick.
- BC Online sign-in window: when Microsoft sends no push because an earlier request is probably
  still open (`UserAuthFailedDuplicateRequest`), the window waited 90 seconds for an approval that
  could not come. It now says so at once and asks for a code, or to try again if the account has
  only push.
- A list with FactBoxes opened by `bookmark` ended up on its first row: loading the FactBoxes
  selected that row. An action without its own `bookmark` (Delete, Edit) then hit the first record,
  and the FactBoxes showed it. The page now stays on the record it was opened on.
- `bc_open_page` with the `bookmark` of a record that is not available on the page (deleted, posted,
  or left out by the page's own filters) returned success on another record, the next one or the last one, so a following write could change the
  wrong record. The call now fails with `RECORD_NOT_FOUND` and closes that page.
  `bc_get_operation` still answers `RECORD_NOT_OPENED` there.
- `bc_respond_dialog` on a dialog that is no longer open left the session with broken lookups: BC
  opened them already closed, so `bc_lookup` returned no rows until a new session. The call is now
  refused with `DIALOG_NOT_OPEN` and nothing is sent, except for `close`, which is harmless.
- A page close that failed no longer drops the page, or the confirm it raised, from the open forms
  sent with every request.
- The indented column of a list ("Description" on the lines of Sales Order 42, "Name" in the Chart
  of Accounts 16) could not be written: `bc_write_data` returned success with `echoed: false` and
  BC stored nothing. It could not be filtered either, and rows named it by an internal id such as
  `1514923321_c11`, so `columns` did not find it. It now works like any other column.
- An AL error with buttons (an actionable `ErrorInfo`) read as a success in `bc_execute_action`,
  and the dialog it left open ended the session on the next call. BC sends these, and some plain
  errors, without the marker of an ordinary error dialog. They now fail with `BUSINESS_ERROR`.
- `bc_navigate` returned success for a row whose selection raised an error, and lost the text when
  the page `drill_down` opens failed. Both now fail with `BUSINESS_ERROR` and BC's text.
- `bc_navigate` `drill_down` failed on a list whose detail page is read-only. It now opens it.
- `bc_read_data` on a FactBox right after `bc_navigate` selected another row could return the
  previous record's content, without a warning. BC refills FactBoxes a little after the row change;
  a read of a FactBox, or of another part such as `lines`, now has BC finish that first. It costs
  one request per read of a part.
- `bc_lookup` lost the error of a lookup page that does not open, and the dialog it left open ended
  the session on the next call. A failed `search` returned unfiltered rows, and a
  lookup BC closed as it opened it an empty list; both are now errors.
- `bc_close_page` said `closed: true` when the page's `OnQueryClosePage` refused with an error. It
  now says `closed: false`, with the error in `messages`, and the page stays usable.
- `bc_run_report` and `bc_upload_file` returned success when the report or the upload raised an
  error. With a `format`, the error dialog was taken for the request page.
  `bc_upload_file` also said success when the upload dialog could not be closed, so the page never
  read the file.
- The request page of a processing-only report, left open, ended the session on the next call that
  opened a page.
- `bc_read_data` on a Copilot prompt dialog returned no fields, only rows without cells, and
  reported every field name in `columns` as not found. BC adds a version history list to such a
  dialog, and the dialog was read as that list. It now returns the dialog's fields.
- `bc_open_page` on a page whose `OnOpenPage` raises an error returned success with an empty modal
  page, and the error text was lost (#105). The same happened for a `bookmark` BC cannot open. The
  call now fails with `BUSINESS_ERROR` and BC's text, and the error dialog is closed.
  `bc_get_operation` still answers `RECORD_NOT_OPENED` there, now with BC's text.
- A changed header field could land in a FactBox instead: when a FactBox had a field at the same
  control path, it took the header's new value, so the open page kept reading the old one (seen on
  a sales order's "Shipment Date") and the FactBox showed the header's. BC names the form a change
  belongs to; that now decides.
- A filter value BC does not know for a Boolean column ("true" where the page shows "Ja") returned
  unfiltered rows as if it had been applied: BC removes such a filter again without a word. It now
  fails and lists the accepted values.
- `bc_open_page` with text that is no bookmark failed with an unspecific `PROTOCOL_ERROR`; it is
  now refused as an invalid argument that says so.
- After a lost session the server reconnected to the user's default company, also when
  `bc_switch_company` had chosen another one, and `SESSION_LOST` did not say so: later writes went
  to the wrong company. It now switches back. `SESSION_LOST` names the company the session is in,
  and when switching back failed it is not retryable and page calls are refused with
  `COMPANY_NOT_RESTORED` until `bc_switch_company` runs. `bc_data_*` and `bc_api_*` keep using the
  company from before.
- `bc_write_data`'s `newValue` reported the value you asked for whenever BC sent nothing back, and
  always on list lines, even when BC kept the old value or stored another one. It is now always
  the value BC holds after the call.

## [3.5.2] - 2026-12-19

### Fixed

- Windows: a call with an `operationId` could answer an internal error after it ran, and leave
  its ledger entry `sent` (so a retry said `OPERATION_IN_DOUBT`) (#102). The claim removed its
  temp file right after linking it to the entry; while a virus scanner still held that name,
  Windows refused the settle's rename over the entry (EPERM) for 10 seconds and more. The claim
  now keeps the temp name until the entry is settled or released.
- A card field the page hides (AL `HideValue`) no longer exposes its stored value in the internal
  field shape (`ControlField.value`) (#103). Tool output was not affected: it already used BC's
  display string, which is empty for a hidden value.
- A list cell whose value the page hides (AL `HideValue`) read as the stored value, often "0",
  because BC sends that value next to the blank text the page shows. It now reads `null`, as on the
  page. A field that also has BlankZero or BlankNumbers is not covered: BC sends no flag for it,
  so any hidden value there still shows, not only a zero.
- `closedPages` of `bc_execute_action` and `bc_respond_dialog` only checked the page the call
  targeted (or the page behind the dialog). It now also lists every other page whose form BC
  closed in the call's answer, updates BC pushed during the call included, so a card that a
  Delete on its list closed no longer vanishes unreported. The targeted page is still listed
  whenever it is gone. Other pages closed outside the answer (a stale dialog closed during
  recovery, an update between calls) are not listed.
- A failed action on a Copilot prompt dialog (for example "Generate") answered `BUSINESS_ERROR`
  with "BC reported that the action failed, without a message", although the dialog shows the
  error. BC puts it in the dialog's message area instead of an error dialog; `bc_execute_action`
  and `bc_respond_dialog` now return that text. A message the AL logged in that area is not taken
  for the error, and the area is no longer listed as a field (sections, dialog fields, the
  available fields of `FIELD_NOT_FOUND`).
- `bc_write_data` with a `bookmark` that is no longer loaded did not answer `INVALID_BOOKMARK`,
  as 3.4.0 said it would: the call succeeded with every field failed (`allSucceeded: false`) and
  the refusal repeated as each field's error. A `rowIndex` out of range did the same, and so did
  an unknown `pageContextId` or `section`. A `rowIndex` or `bookmark` on a section without rows
  (a card) was ignored, and the field of that name written. Each now fails the call once, before
  anything is sent: `INVALID_BOOKMARK` with `details.sent: false`, `INVALID_ARGUMENT` for the row
  targets (for a `rowIndex` out of range the message names the loaded rows, and the section's
  `newRowBookmark` when it has one), `PAGE_CONTEXT_NOT_FOUND` and `SECTION_NOT_FOUND`. An empty
  `bookmark` beside a `rowIndex` is ignored; on its own it is refused (`INVALID_ARGUMENT`). REST
  answers the row-target refusals with `INPUT_VALIDATION_ERROR`. The REST write route answers a locally
  refused bookmark with `sent: false` and a hint that the page is still open, no longer with the
  hint that BC ended the session; the REST action and navigate routes get the same.

## [3.5.1] - 2026-12-14

### Fixed

- BC Online: sessions open again after the portal stopped serving `/api/authcookie/setcookie`
  (#97). Every page tool failed with `ENDPOINT_UNREACHABLE` / `setcookie HTTP 404`. The shared
  cookie that call set is optional, so a 404 there no longer stops the sign-in.

## [3.5.0] - 2026-12-13

### Added

- Optional `keyBy: "designName"` on `bc_open_page`, `bc_read_data`, `bc_write_data`,
  `bc_execute_action`, `bc_lookup` and `bc_navigate` (#77). It names the fields and list columns
  in that call, input and output, by its AL control name (wire `DesignName`) instead of its
  caption: sections, rows, columns, filters, sort, writes, line cells, the looked-up field, field actions,
  `updatedFields` and `fieldErrors`. Design names do not change with the user's language and tell
  repeated captions apart (Sales Order 42: "Sell-to Address", "Bill-to Address"). Fields then also
  carry `caption` when it differs. A name shared by several controls fails the whole call before
  anything is sent (`AMBIGUOUS_FIELD`, with `candidates`), and in this mode a caption never matches a
  control that has a design name (it answers `FIELD_NOT_FOUND` naming the design names to use).
  Controls without a design name (report request page fields) keep their caption, and so do
  `bc_lookup` rows and `dialogsOpened[].fields`. Omitted,
  `keyBy` is the caption and every output is unchanged. `bc_get_operation` reads an entry back in
  the name space the recorded call used.
- With `keyBy: "designName"`, FactBox and subpage section ids no longer change with the user's
  language either (#94): they use the AL name of the part's page (`factbox:Customer Statistics
  FactBox`) in `sectionId`, `changedSections` and the `section` input. A caption id is refused then
  (`SECTION_NOT_FOUND`, listing the ids to use). `header` and `lines` are unchanged.

### Fixed

- `bc_execute_action` no longer reports success for New, Delete, Edit, View or Refresh that BC
  ignored because the action was disabled. FactBox updates BC pushed around its answer (for
  example right after closing a page) used to read as proof the action ran, and one row in
  `bookmarks` skipped the check altogether; both now answer `ACTION_DISABLED` (#88). A FactBox
  refresh that BC puts inside the answer itself can still read as success.
- An action BC itself reports as failed, without a message, is now a `BUSINESS_ERROR` instead of a
  success (`bc_execute_action`, `bc_respond_dialog`, `bc_wizard_navigate`, `bc_write_data`).
- Updates BC pushes before its answer are applied before it, so an older value no longer overwrites
  a newer one.
- Actions that exist only on a list (Delete on the Notes part) follow BC's enabled and disabled
  updates instead of keeping the state from when the page opened.
- BC Online 29.2 answers the SignalR handshake probe on `/csh` with a raw JSON-RPC message
  (`FirstMessageAck`) instead of closing the socket. `BCWebSocket` read any answer without an
  `error` as a SignalR ack, sent `OpenSession` in SignalR framing, and BC closed the socket, so no
  session opened. A JSON-RPC answer now means raw JSON-RPC, like a close (#93). So does an answer
  that is not a JSON object, which used to throw an uncaught error.
- `bc_execute_action` with several `bookmarks` no longer answers `MULTI_ROW_ACTION_UNAVAILABLE` after
  BC deleted the rows: an emptied list disables Delete itself, and that flag was read as a refusal
  (#92).
- Updates BC sends between two calls are applied to the open pages instead of being lost, so a late
  disabled flag, value or row is no longer missed. They raise the page's `stateVersion`. What BC
  sends while a stale dialog is being closed goes to the page too, and no longer into the result of
  the call that was retried (#91).

## [3.4.0] - 2026-12-13

### Added

- Dialogs: a Copilot prompt dialog (PromptDialog page) lists its own buttons as `actions` (for
  example "Generate"), visible and enabled ones only. They are not `responses`: run one with
  `bc_execute_action { pageContextId: <the dialog's>, action: <caption> }`. Before, such a dialog
  offered only ok/cancel/close; when its buttons are all AL-defined it no longer offers an
  invented "ok" that pressed nothing.

### Changed

- `bc_read_data { columns }` returns every card field the list names that the page builds but
  does not show (hidden at runtime or inside a hidden group), repeated captions included and
  scoped to `tab`, marked `hidden: true` and `editable: false`; BC sends its value anyway.
  `uncalculated: true` marks a FlowField BC did not calculate (its own Visible is false), whose
  blank or 0 says nothing about the records. Names that return nothing from the section (and tab)
  read come back in `columnsNotFound` instead of being dropped silently; a field the AL declares
  `Visible = false` usually does, as BC generally does not send it.
- A bookmark that is not among the rows this server holds for its section (after a filter or
  sort replaced them) is now refused before anything is sent, with `INVALID_BOOKMARK`,
  `details.sent: false`, `retryable: false` and its own next step (the page stays open), by
  `bc_navigate select`/`drill_down`, `bc_execute_action { bookmark }` / `{ bookmarks }` and
  `bc_write_data` (which reported it as `PROTOCOL_ERROR` before). Before, the first two reached
  BC, which ends the session on a stale bookmark, so every open page was lost.

### Fixed

- A row BC re-keys (a `DraftRecordN` line getting its real key when it is inserted) kept its old
  bookmark: `DataRowBookmarkChange` was decoded from a `Bookmark` property BC never sends and
  applied as the repeater's current row. It is now read from `Value` / `PreviousValue` and renames
  the loaded row, so the change set's following row update hits that row instead of appending a
  duplicate, and a later call on the new key no longer names a bookmark BC has dropped (which ends
  the session). The current row is now taken from BC's `Data.CurrentBookmark` on the repeater
  and the row bookmark of changes on the current-row control (latest wins), which
  `bc_get_operation`'s read-back descriptor falls back to.
- A part's rows sent on the host's formId (`refFormId` naming the part) went to the host when the
  host had a repeater at the same path (every part tree is rooted at `server:`). They now go to
  the part `refFormId` names.
- Writing an option or enum field by the `value` the read output lists (`"1"` for Item "Type" =
  Service) failed: BC matches a written value against the option captions only. `bc_write_data`
  now sends such a value as its caption (`text`), for card fields and line cells; a caption is
  sent as written, and a value whose caption an earlier option shares is sent unchanged (BC would
  pick the earlier option). Booleans are unchanged. The `bc_open_page` and `bc_read_data`
  descriptions now say to write the `text`.
- `bc_execute_action` by caption prefers the action the page shows when a hidden one shares the
  caption (a NavigatePage's "Next" on another step), instead of invoking the hidden one, which
  did nothing.

## [3.3.0] - 2026-12-10

### Added

- `bc_connection_info` (read-only, needs no session): which BC this server is configured for
  (on-premises server or BC Online environment, tenant, auth mode, user, the central-config
  connection if one was selected), whether a UI session is open, and the active company once it
  is. It sends nothing to BC, so it answers when the target is wrong or unreachable.
- Connection and sign-in errors (`ENDPOINT_UNREACHABLE`, `AUTHENTICATION_FAILED`,
  `SIGN_IN_REQUIRED`, `DEVICE_LOGIN_REQUIRED`, `OAUTH_NOT_CONFIGURED`, `BC_MCP_UNAVAILABLE`, and
  `SESSION_LOST` when the reconnect failed) carry `details.connection`, a one-line summary of that
  target (e.g. `on-premises http://bc29/BC (tenant default), company: not yet known`), so a client
  with several BC servers configured sees which one failed. No password, token, cookie or URL query.

### Changed

- `docs/page-workflows.md`: how a Business Central link maps to `bc_open_page` (`page=` ->
  `pageId`, `bookmark=` -> `bookmark`, the session in the link's company), and how to read a page
  with a subpage: which `sectionId` holds the subpage's rows, running a page action by its listed
  caption, re-reading the subpage. `bc_open_page`'s `bookmark` description mentions links too.
- Tool choice: the README opens its tool list with a "Choose a tool by task" table. The first
  sentence of `bc_query`, `bc_api_search`, `bc_api_list` and `bc_data_query` now says what each
  reads and that it does so without opening a page (`bc_open_page` for page sections, subpages
  and actions); `bc_run_tests` says first that it runs tests already installed in the environment,
  in the session's company, with no local `.al` file.

### Fixed

- A setting that still holds an MCP client variable (`${input:bc_base_url}`, `${env:NAME}`,
  `${config:...}`, `${command:...}`, `${workspaceFolder}` / `${workspaceFolder:Name}`, `${userHome}`,
  ...) because the client did not substitute it reached the connection code and failed as an
  unreachable endpoint. The server now stops at startup and names the setting, plus the variable
  for settings that are not secrets. Only these forms with plain identifier ids match, so a
  password containing `${` passes. `docs/configuration.md` shows a local server and BC Online side
  by side, each with its own `STATE_DIR`.

## [3.2.0] - 2026-12-09

### Added

- Field AssistEdit and DrillDown (AL `OnAssistEdit` / `OnDrillDown`, FlowField drill-downs).
  Fields list `assistEdit` / `drillDown` (true = enabled, false = BC disabled it), and list
  sections list the columns whose cells have one in `cellActions: [{ column, assistEdit?, drillDown? }]`.
  `bc_execute_action { field, fieldAction: "assistEdit" | "drillDown" }` runs one: on a card or
  FactBox field, or on a list cell with `bookmark` / `rowIndex` (and `section`, e.g. `"lines"`).
  Pages it opens come back in `openedPages`, modal pages and confirms in `dialogsOpened`, values
  it sets in `updatedFields`.
- A modal page (`kind: "page"`) now lists `close` among its `responses`, as its close button: BC
  saves the page's record changes and hands the AL that opened it the page's exit result (Cancel
  on a page whose only button is Cancel, so AL that checks for OK applies nothing). Such a page
  had no advertised way out that keeps its edits.

### Changed

- **Breaking:** `isLookup` now means the field has a Lookup action only. An AssistEdit-only field
  (e.g. "No." with its number series) used to report `isLookup: true`, and `bc_lookup` then failed
  on it; it now reports `assistEdit` instead, and `bc_lookup` points at `bc_execute_action`.

### Fixed

- The first call after BC ended the session (for example an admin cancelled it in the admin
  center: `InvalidSessionException`) failed with `PROTOCOL_ERROR`, `retryable: false` and "file an
  issue", although the session was already marked for recovery; only the next call reconnected
  (live, BC Online). That call now reconnects at once and answers `SESSION_LOST` (retryable), like
  the next one would have.
- Argument mistakes in `bc_execute_action` (no row for a list cell's field action, `bookmarks`
  combined with `bookmark`/`rowIndex`/`cue`/`field`, a cue without `section`, none or several of
  `action`/`cue`/`field`, ...) answered `PROTOCOL_ERROR` with "Retry; file an issue". They are now
  `INPUT_VALIDATION_ERROR` naming the argument.
- With a short `BC_ISEXECUTING_POLL_INTERVAL`, the invoke watchdog could kill a healthy session as
  "stopped answering IsExecuting probes" (#76): each probe's own timeout was the poll interval, so
  at 20 ms a probe BC answered in 22 ms read as dead (live cronus28: 1-9 ms typical). The probe
  timeout is now a fixed 10 s. The default 10 s interval behaved as before.
- `bc_respond_dialog` on a dialog that has another dialog open on top of it is refused locally
  with `DIALOG_NOT_ON_TOP` (naming the top dialog). Before, it was sent, BC answered with a
  modality violation, and the recovery could reset the session and drop every page context.
- `bc_execute_action` with `New`, `Delete`, `Edit`, `View` or `Refresh` on a section that has no
  such action returned success and did nothing (live: Delete on a read-only list), or reached the
  host page's action from a part (BC falls back to ancestor forms). It now fails with
  `ACTION_NOT_FOUND`, listing the section's actions, and sends nothing. Actions in a list's header
  (Delete on the Notes and Links parts) count; Edit on a list with a default action is sent as
  before. When the action exists but reads disabled and BC answers with nothing but
  `InvokeCompleted`, it fails with `ACTION_DISABLED`; a disabled flag alone never refuses the
  call, since it follows the current row.
- `npm run build:dxt`, and so the unit suite, rewrote the tracked `manifest.json` to the
  `package.json` version, leaving the working tree dirty. The build now stamps the version into
  `dist-dxt/manifest.json`, validates and packages that copy, and never writes `manifest.json`.
  `npm run validate:dxt` validates that stamped copy too, and the tracked `manifest.json` holds
  the placeholder version `0.0.0`, so it can no longer fall behind a release.

## [3.1.1] - 2026-12-08

### Fixed

- BC Online: after BC ended the web session on its side, every call failed with
  `NavCancelCredentialPromptException` until the process was restarted, and no sign-in window
  opened (#69). The kept cookies still looked signed in, so the server reconnected on the old
  cluster binding forever. Now that error ends the session, the next connect re-binds the cluster
  with a fresh token, and if BC still refuses it the stored sign-in is dropped and the sign-in
  window opens on the next call.
- The `OAUTH_NOT_CONFIGURED` hint names every tool that needs `BC_CLIENT_ID` (`bc_query`,
  `bc_data_*`, `bc_api_*`) and says the page tools only need the web sign-in.

## [3.1.0] - 2026-12-07

### Added

- Control add-ins (AL `usercontrol`s such as charts, HTML editors and document viewers). Sections
  list them in `addIns: [{ name, addIn, calls }]`, where `calls` is what AL has sent the add-in
  (procedure name and parsed arguments, strings cut at 20000 chars). Before, an add-in was dropped
  or showed as an empty field.
- `bc_addin_event` raises an add-in event the way its script would (most add-ins wait for a ready
  event before AL sends them anything) and returns the calls AL made in response. It is a gated
  write tool and never replay-safe.
- `bc_read_data { includeAddInEvents: true }` lists each add-in's events, found by reading the
  add-in's own scripts from BC (same origin only, never a CDN), with `startup: true` on its ready
  event (BusinessChart: `AddInReady`).
- BusinessChart (the Role Center charts) reads as a chart: its data call shows as
  `{ x, z?, measures: [{ name, type }], rows }` instead of 4.8 KB of chart JSON with resource
  strings and a repeated column dump.
- `BC_TRACE_FRAMES=<file>` writes every frame sent to and received from BC as one JSON line
  (responses decompressed, session keys and download session ids redacted). Record data stays
  in, so read the file before you share it.

### Fixed

- A page part whose form BC replaces after the page opened (it sends the part's host a
  remove + insert) now shows up as its section with the new form; before, the section stayed
  on the old form, or was missing when the part had no form at open (#68).

## [3.0.3] - 2026-12-06

### Fixed

- BC Online: a second sign-in attempt in the same login window no longer fails with "no $Config
  on Entra login page" (#67, reported with the cause by mplanzer). An attempt that got past the
  password left an Entra session in the window's cookies, so Entra skipped the login page and
  answered with the form that posts to `/remote-sign-in`. That form is now posted straight away.

## [3.0.2] - 2026-12-03

### Fixed

- `bc_execute_action` "New" on a list whose card has a lines subpage (Sales Orders) no longer
  inserts the record before anything is written (#64). Loading the subpage's rows activated
  it, and BC inserts a draft header when its subpage is activated, taking a number from the
  series and leaving an empty document behind. A draft record's subpage is no longer
  refreshed; BC inserts the record on the first field written, as in the browser, so a
  chosen "No." is no longer a rename.
- A filter on a column that already has one (from an earlier call, or inherited from the
  page that opened it) no longer fails with "the filter was not applied" (#65). BC replaces
  the value on the column's existing filter line, and the result's `filters` now list the
  new value instead of the old one.
- The column a list page indents (`IndentationControls`, e.g. Name on Chart of Accounts and
  Dimension Values) reads its value instead of null on every row (#66). BC sends that cell
  inside a tree-node cell.

## [3.0.1] - 2026-12-02

### Fixed

- NavigatePage wizards: the fields reported after `bc_wizard_navigate` and read with
  `bc_read_data` are the step BC shows. A client-side step counter advanced on a Next that BC
  refused (and could not follow a Next that skips a step), so the next step's fields were
  listed and the shown step's field was refused as hidden. Visibility now comes only from
  BC's own `Visible` changes.
- A wizard opened with `bc_open_page`: after a refused Next, the next call no longer fails
  with `MODAL_RECONCILE_ERROR` and resets the session (`SESSION_LOST`). Modal recovery closes
  the leftover error dialog and stops at the wizard instead of refusing it.
- A page opened as a dialog by an action or a wizard step (e.g. `Page.RunModal`) lists its
  parts as sections (`lines`, ...) with rows, like the same page opened with `bc_open_page`.

## [3.0.0] - 2026-11-24

Breaking output changes from a review of a recorded session (`scripts/record-flow.ts`). Needs
`@sshadows/bc-toolbox-envelope` 0.2.0.

### Fixed

- **Errors reach MCP clients.** Error results carried `structuredContent` that violated every
  tool's output schema, and the MCP SDK client validates it even on errors, so it threw instead
  of showing the error. The body now rides only in the text.
- **A missing page no longer resets the session.** After a stale dialog was closed, BC's
  ordinary error on the retried call (page not found) killed the session and dropped every open
  page. It now returns `PAGE_NOT_FOUND` with the session intact.
- **`bc_close_page` no longer reports success when nothing closed.** A discard confirm kept the
  page open behind `success: true`; the result is now `closed: false` with the dialog.
- **`bc_write_data` results no longer carry BC's raw event array** and control paths.
- **`bc_query` `hasMore`** was false when more rows existed below BC's page size.
- **A page BC closed** (a posted document, a card after "yes" on its discard confirm) answered
  the next call with "Section 'header' not found. Available sections: [header, ...]". It is now
  removed and listed in `closedPages`; the next call gets `PAGE_CONTEXT_NOT_FOUND`.
- **`rowIndex` counts the rows the section shows**, so a folded draft row cannot shift a write
  or a Delete onto the neighbouring record.
- **`updatedFields`** listed every card field after any action; it lists only changed fields.
- Cue examples named `subpage:Activities`; Role Center parts are `factbox:<caption>`.

### Changed

- Error `details` hold arrays and objects instead of JSON strings; field errors name the field
  by caption. New codes: `PAGE_CONTEXT_NOT_FOUND`, `ACTION_NOT_FOUND` (lists the available
  actions), `ACTION_DISABLED`, `SECTION_NOT_FOUND`, `TAB_NOT_FOUND`, `FIELD_NOT_FOUND`,
  `PAGE_NOT_FOUND`. `SESSION_LOST` is category `state`.
- Dialogs have one shape everywhere: `kind`, `title`, `message` (the actual question),
  `responses` (valid answers) and page-style `fields`. `bc_respond_dialog` reports `closed` and
  `closedPages`. `bc_run_report`'s request page is its first `dialogsOpened` entry (the
  `requestPage` field is gone).
- Action names drop access-key markers; `systemAction` is omitted for custom actions. Tabs
  appear only on the page header.
- `bc_search_pages` results carry `pageId`; it takes `limit` (default 15) and says `truncated`.
- Row cells are always a display string or null; picture cells are dropped; empty new-line
  draft rows fold into `newRowBookmark`. `bc_lookup` rows are `{ bookmark, cells }` with
  `returned` / `truncated`.
- `totalRowCount` (never sent by BC) is replaced by `hasMore` on range reads; list sections
  echo the active `filters` and `sort`. `bc_query` takes `skip`.
- Card sections list `tabs` and tag fields with their `tab`. Field `type` is a readable name.
- `bc_navigate` drill-down returns `openedPages` (like the other tools); `select` returns
  `selectedBookmark` only. `openedPages` entries carry `pageType`.
- Smaller payloads: compact JSON text, the `operationId` explanation sent once in the server
  instructions, `bc_read_data` actions only with `includeActions`, no `enabled` on actions.
- Output schemas are strict.

## [2.4.10] - 2026-11-18

### Fixed

- **ListPart FactBoxes show up as sections.** A FactBox with only a repeater (an extension's
  ListPart, the Notes system part) was dropped as an empty stub, so a Card or List page
  answered with `header` only. It now reads as `factbox:<caption>` with its rows. Each part's
  rows are routed by the part BC names in the change (`ControlReference.formId`), not by
  path: every part's repeater sits at `server:c[0]`, so two ListPart FactBoxes overwrote each
  other's rows. Verified live on cronus28 (Bank Account Card 370 / list 371 with a fixture
  ListPart FactBox) and cronus29.
- **`bc_data_*` / `bc_api_*` report `BC_MCP_UNAVAILABLE` when BC's MCP server can't be used.**
  A BC with no active MCP Server Configuration answers HTTP 400; that is now reason
  `no-configuration`. An MCP URL where nothing answers (refused, unknown host, connect
  timeout: often the OData port is not reachable although the web client is) is reason
  `endpoint-unreachable`, naming the URL and `BC_MCP_URL`. Both were reported as a retryable
  `ENDPOINT_UNREACHABLE`. Other network errors now name the URL and the socket error.

## [2.4.9] - 2026-11-17

### Fixed

- **Parts on wizard pages are readable.** A NavigatePage's root arrives as a `DialogOpened`,
  not a `FormCreated`, so its parts were never discovered: a list part on a wizard step
  had no section, and `bc_read_data` answered `Section '…' not found` for every id. Parts
  on modal-rooted pages are now discovered like any other, and every part is loaded with
  `LoadForm { openForm: true }` (BC only opens a part still in state Built, which is how a
  part on a hidden wizard step arrives). The part reads as `lines` with its rows from open
  on, BC refreshes them on each Next, and the page stays a `NavigatePage` (a lines part no
  longer relabels it `Document`). A part with a blank caption takes its AL control name.
  `Section … not found` errors now list the available section ids. Closing a page now
  invalidates its parts' sections too (BC reports the close on the root form only).
  Verified live on
  cronus28 with a fixture wizard (`tests/integration/fixtures/al/wizard-part`).

## [2.4.8] - 2026-11-09

### Fixed

- **`bc_read_data` filters apply on BC 23.** BC 23.3's `Filter(AddLine)` adds the filter
  line but ignores its `FilterValue`, so every filter came back unfiltered with no error.
  The filter service now reads the inserted line from BC's `ChildInserted` change and, when
  its value control is empty, types the value into it with `SaveValue`, which runs the
  filter; Option and Boolean columns, whose value control is a selection control (`fsec`),
  are handled the same way. The read fails instead of returning unfiltered rows when BC
  still leaves the value empty, or when AddLine inserts no line (an empty line for the
  column is already there, e.g. after a call that failed; pass `clearFilters: true`).
  Verified live on BC 23.3: Customer list `No.` filter returns 1 row, an `<>''` filter on
  a ~2,400-row custom list returns its 8 matching rows, `Object Type` = `Page` and
  `Table|Report` on page 9174 and a Boolean column on the Item list return only matching
  rows.

## [2.4.7] - 2026-11-02

### Fixed

- **A list page opened with RunModal comes back with its rows (#59).** BC sends such a
  page as a dialog with its rows inline in the repeater (`Data.Rows.LoadedRows`, written
  when the data is already loaded, `LogicalControlSerializer.WriteDataProperty`) and no
  `DataLoaded` after it, so the dialog's page context had a repeater with no rows. They are
  now read from the tree, so `bc_read_data` lists them with bookmarks and `bc_write_data`
  can set a row's cell. Verified live on cronus291: "Select items..." on a Sales Invoice
  opens the Item List as a dialog with 49 rows.
- **A caption-less field is listed and writable (#58).** A `ShowCaption = false` control
  has no caption on the wire, so it was left out of every field list and `bc_write_data`
  could not find it (the Company Creation Wizard's name box). It is now named by its AL
  control name (`CompanyName`), and `bc_write_data` accepts that name. Verified live on
  cronus291: the wizard lists `CompanyName`, and a write to it is echoed.
- **Fields BC sends without an `Editable` flag are reported as editable.** BC leaves
  the flag out when it is true (`WriteExpressionProperty(..., defaultValue: true)`), but
  field lists read a missing flag as `editable: false`. The write path already treated
  it as editable.

## [2.4.6] - 2026-11-02

### Added

- **`bc_respond_dialog` responses `"print"` and `"preview"`.** A report request page that
  an action opens (Print... on a posted document) has no OK button: its buttons are
  Send to... (410), Print (420), P&review (400) and Cancel, so `"ok"` did nothing there.
  `"print"` now returns the rendered PDF in `downloads[]` (verified live on BC 29.1,
  page 143).

### Fixed

- **A list filter no longer sticks for the rest of the session (#57).** BC stores every
  executed filter per page for the session and applies it to the page's UserFilter when
  the page opens again, where `Filter(Reset)` does not remove it. A filter still active at
  `bc_close_page` therefore came back on every reopen, and `clearFilters: true` could not
  clear it, so reads silently returned a subset. `clearFilters` now also clears the
  UserFilter and re-runs the filter control, so the session stores empty filters, and
  `bc_close_page` clears the filters this session added before it closes the page. An
  empty filter value, which BC ignores, is refused instead of sent. Verified live on
  BC 29.1 (page 143).

## [2.4.5] - 2026-11-02

### Fixed

- **`bc_respond_dialog` presses the dialog's own OK/Cancel button (#55).** It sent
  `InvokeAction(Ok)` on `server:c[0]`, which BC answers with a generic dialog action
  instead of the page's button. On a StandardDialog page such as 364 "Send Document to"
  (Send... on a posted invoice), "ok" closed the page without running its OK, so nothing
  was sent, and "cancel" left it open. Those pages' buttons are LookupOk/LookupCancel
  (330/340), not Ok/Cancel. Each response now invokes the dialog's matching action
  control, falling back to `server:c[0]` when there is none (message dialogs).
  Verified live on BC 29.1.

## [2.4.4] - 2026-11-02

### Fixed

- **A posting error shown on the "Error Messages" page is returned as an error (#53).**
  Error Message Management reports posting errors (e.g. Sales-Post's "There is nothing
  to post" after the post confirm) by opening page 700 "Error Messages", not an error
  dialog, so `bc_respond_dialog` returned `success: true` for a post that never happened.
  Every tool now returns `BUSINESS_ERROR` (`source: "errorMessages"`) with the page's
  Error rows as `bcText`; a page with warnings only is not an error. Verified live on
  BC 29.1.
- **Writing a new line by its draft bookmark (#54).** Writing a draft row inserts the
  line, and BC replaces its `DraftRecord…` bookmark with the record's at the same row, so
  `bc_write_data { bookmark: "DraftRecord…", fields: { Type, "No.", Quantity } }` sent the
  dead bookmark for the fields after "No.", got `InvalidBookmarkException` and lost the
  session. A call now addresses its row by position for every field, and a bookmark that
  is not among the loaded rows is refused before anything is sent. The `bc_create_document`
  playbook says to write a line's fields in one call, re-read for the real bookmark, and
  close the page so the last line is saved.

## [2.4.3] - 2026-11-02

### Fixed

- **Dialogs opened by any tool get a `pageContextId` (#52).** Only `bc_execute_action`
  registered the dialogs it opened, so a dialog from `bc_wizard_navigate` (e.g. the
  "Set up SMTP Account" page of the Set Up Email wizard), `bc_write_data`,
  `bc_respond_dialog`, `bc_close_page` or `bc_upload_file` came back with a `formId`
  only and could not be filled or answered. All six now share one `registerDialogs`, and
  each `dialogsOpened` entry carries its own `pageContextId`.

## [2.4.2] - 2026-11-02

### Added

- **AL `Message()` texts in results (#49).** `bc_execute_action`, `bc_respond_dialog`
  and `bc_write_data` return `messages: [{ text, type }]` from BC's `MessageToShow`
  events. Before, an action that reported its result through `Message()` looked like it
  did nothing. Error/Fatal messages still come back as `BUSINESS_ERROR`.

### Fixed

- **`wizardNav` on non-wizard pages (#50).** The Back/Next/Finish icon roles
  (`PreviousRecord`, `NextRecord`/`Start`, `Approve`) now apply only on NavigatePage and
  StandardDialog pages. A list action with `Image = Approve` ("Mark as Handled") was
  tagged `finish`, and `bc_wizard_navigate` could run it.
- **Out-of-range `rowIndex` (#51)** on `bc_execute_action` is now `INVALID_ARGUMENT`,
  not `PROTOCOL_ERROR` with a "Retry" next step.

## [2.4.1] - 2026-11-01

### Fixed

- **Session recovery after BC ends the session (#48).** With NavUserPassword, BC's
  web server keeps the password in server-side session state and deletes it when it
  ends the session itself (idle `SessionTimeout`). The sign-in cookie outlives it, so
  recovery reconnected on a dead sign-in and every call failed with
  `NavCancelCredentialPromptException` until the process restarted. A failed
  `OpenSession` now drops the sign-in, so the next attempt signs in again.
- **A stale bookmark ends the session (#48).** BC's web server abandons the session on
  `InvalidBookmarkException`, so the next request failed with `InvalidSessionException`.
  It is now treated as session-ending: the next call recreates the session, and the
  `INVALID_BOOKMARK` hint says to reopen the page before retrying.

## [2.4.0] - 2026-10-30

### Added

- **Data query tools for BC 29+.** `bc_data_find_tables`, `bc_data_get_table_schema`,
  `bc_data_get_table_relations` and `bc_data_query` front the data query tools of
  Business Central's own MCP server (`{OData URL}/mcp`, `BC_MCP_URL` overrides).
  `bc_data_query` compiles an AL query object and runs it read-only over any table
  the user can read, including tables without an API page, returning pages of up to
  50 rows. bc-mcp connects with the official MCP TypeScript SDK (Streamable HTTP,
  protocol `2025-11-25`), keeps one BC MCP session, and passes the company per call,
  so `bc_switch_company` carries over. They need no web-client session. New error
  codes: `BC_MCP_UNAVAILABLE` (with `reason`, shared with the API tools) and
  `DATA_QUERY_ERROR` (BC's text, including AL compile diagnostics).
- **API tools for BC 29+.** `bc_api_search`, `bc_api_describe`, `bc_api_list` and
  `bc_api_invoke` front the API tools of BC's own MCP server. They reach every installed
  API page and query the user can read (standard, ISV and custom APIs), read them with
  OData filter/select/orderby/paging, and, where an admin enabled it in BC's MCP Server
  Configuration, create, modify or delete records or run bound actions.
  `bc_api_invoke` goes through the `operationId` replay gate. `replaySafe` is true for
  Modify (If-Match etag) and Delete, and false for Create and bound actions; verified
  live on BC 29.1. BC's rejections are `API_ACTION_ERROR` with `details.odataCode`.
  New `bc-api-actions` skill.
- **`bc-data-query` skill and `bc_data_analysis` prompt.** The skill teaches the
  find-tables -> schema -> relations -> query workflow and AL query syntax
  (filters, FlowField `ColumnFilter`, aggregations, joins, date grouping, paging,
  compile errors). Every example and rule in it was run against BC 29.1. The prompt
  is a step-by-step playbook for answering a data question with an AL query.

## [2.3.0] - 2026-10-22

### Added

- **Dialogs opened by `bc_execute_action` are page contexts.** Each
  `dialogsOpened[]` entry (and `dialog`) now carries a `pageContextId`, like the
  request page `bc_run_report` returns. Fill the dialog's input fields with
  `bc_write_data` against that id (the same field lookup, validation and error
  handling as any write), then press the button with `bc_respond_dialog`, which
  stays a plain button press. Answered through the dialog's id,
  `bc_respond_dialog` reports `changedSections` and `openedPages` for the page
  that opened it. `bc_close_page` refuses a dialog's id: closing a modal can
  accept it. A closed dialog also leaves the `dialogs` of the page that opened
  it, and closing that page no longer orphans the dialog's context.

### Fixed

- **`bc_write_data` no longer reports success for a write BC ignores.** BC
  silently drops a `SaveValue` on a control that is not visible, enabled or
  editable (`SaveValueInteraction.InvokeCore` returns early: no echo, no error),
  so such a write used to come back as `success: true`. Before sending, the field
  (or list column) is checked against its published `Visible` / `Enabled` /
  `Editable` state; one BC marked false fails with an error that names the
  reason (a hidden list column says it is hidden) and nothing is sent for it.
  The other fields in the call are still written. BC publishes these properties
  only when false, so a control that does not carry them is written as before,
  including request-page and dialog fields. A line cell BC marked not editable or
  disabled on that row fails the same way. A field of the active wizard step is
  still written: BC leaves those controls published as hidden. A write BC
  accepts but does not echo now carries `echoed: false` and a `warning` that it
  is not confirmed (BC echoes
  only a changed value, so rewriting the current value looks the same). Point 2
  of the review of #45.
- **Property changes on a document's lines subpage reach the lines.** BC reports
  them on the host page's form, naming the subpage only in the change's
  `ControlReference`, so they were applied to the header form and lost: after
  Edit on a Sales Order the line columns still read as not editable. They are
  now applied to the subpage (or factbox) form they belong to, including the
  ones in the response that opens the page (a Sales Order opened without a
  bookmark enables "Line Discount %" there).
- **`bc_write_data` no longer reports a write that may have landed as a definite
  failure.** A timeout or lost socket during one field's SaveValue (or
  SetCurrentRow for a line cell) was folded into that field's result, and the
  call still returned ok. The replay ledger then recorded it as `completed`,
  and the remaining fields were sent to a dead session. Now the call fails with
  that error and sends nothing more, so an `operationId` lands as `unknown` and
  `bc_get_operation` can read it back. A local failure such as "Field not found"
  is still reported per field.

## [2.2.1] - 2026-10-21

### Fixed

- **`bc_read_data` filters on list columns (#44).** A column's filter id now
  comes from the wire `ColumnBinderPath` (`RepeaterColumnControlSerializer`).
  `ColumnBinder.Path` is the parent cell name, not a column id, so every
  column filter failed with "has no columnBinderPath for filtering" and a tree
  column sent `["treenode"]` as its id. Thanks to Tim Falken for the report
  and first fix.

## [2.2.0] - 2026-10-19

### Added

- **`bc_run_tests` (#43).** Runs AL test codeunits through Microsoft's AL Test
  Runner (page 130455 "Command Line Test Tool", the path BcContainerHelper
  uses), so the Permissions Mock, TestPermissions and test personas apply.
  Select by codeunit filter or extension id, optionally narrow by method name,
  and get one row per test method (`codeunitId`, `method`, `status`,
  `durationMs`, `output`, `callStack`) plus a summary. The suite (default `MCP`)
  is rebuilt on every call. A run that stops early returns `outcome: "aborted"`
  with the codeunits that finished; a missing Test Runner app returns
  `TEST_RUNNER_NOT_INSTALLED`.

### Fixed

- **`bc_execute_action` ignores access-key markers.** "Run Next Test" now finds
  the action captioned "Run N&ext Test"; the not-found hint lists plain captions.

## [2.1.0] - 2026-10-19

### Added

- **Business Central 26 on-premises (#42).** BC26 serves the client endpoint
  `/csh` as a SignalR hub; BC28 speaks raw JSON-RPC there. The first connect to
  a server now sends a SignalR handshake: BC26 acks it, BC28 closes the socket
  and the connect retries raw. The answer is cached per server, so later
  connects skip the probe. On SignalR the `IsExecuting` watchdog stands down
  (the hub runs one call at a time, so a probe would queue behind the call it
  watches); `BC_INVOKE_MAX_DURATION` and socket loss still end a stuck call.

### Fixed

- **On-prem sign-in token.** The `/csh` `csrftoken` is now the antiforgery
  request token from `POST /csrf`, as the web client fetches it. BC28 also
  accepted the antiforgery cookie value; BC26 answers that with 401.

## [2.0.1] - 2026-10-18

### Fixed

- **`bc_wizard_navigate` "next" did nothing (#41).** A NavigatePage carries each
  navigation action twice, a hidden action-bar copy and the footer copy. The tool
  invoked the hidden one, which BC ignores, so it returned `success: true` while
  the wizard stayed on step one. It now invokes the visible footer action
  (verified on Company Setup 1803 and Cash Flow Forecast setup 1818).
- **Writing the first line of an empty document.** On a repeater section with no
  rows, `bc_write_data` now says no rows are loaded instead of
  "Loaded rows: 0--1", and when the page is in view mode it says to run `Edit`
  first (BC then adds empty draft rows). Writing a line column without `rowIndex`
  or `bookmark` says so instead of "Field not found".
- **Network loss reported as bad credentials.** An NTLM sign-in that cannot reach
  BC now fails as `ENDPOINT_UNREACHABLE` (retryable) instead of
  `AUTHENTICATION_FAILED`, and `SESSION_LOST` with `reconnectFailed: true` no
  longer says the session was reconnected.
- **Never-sent calls marked in doubt.** A mutating call that failed before any
  frame reached BC (for example "Action not found") no longer leaves its
  `operationId` as `OPERATION_IN_DOUBT`; the id is released so a corrected retry
  can reuse it.

## [2.0.0] - 2026-10-15

### Added

- **Skills over MCP (SEP-2640).** The server exposes skills on the Resources
  primitive: `skills/list`, `skills/get`, and `resources/read` for skill bytes,
  with the `io.modelcontextprotocol/skills` extension advertised in `initialize`
  when skills are present. Ships the `bc-ui-recovery` skill, which tells an agent
  how to recover from failed `bc_*` UI actions (modal-stack reconcile, session
  death, in-doubt writes, `MULTI_ROW_ACTION_UNAVAILABLE`, `CARDPART_STUB`,
  `COMPANY_NOT_FOUND`).
- **`outputSchema` + `structuredContent` on every tool.** Each tool declares a
  JSON Schema for its success result and returns `structuredContent` that
  validates against it, so an agent can branch on results without parsing prose.

### Changed

- **Shared toolbox machine envelope on every failure (BREAKING).** Tool failures
  no longer return an `Error [CODE]: message` text body. They now return the
  shared `@sshadows/bc-toolbox-envelope` error body: a stable `error.code` (one
  of the core codes or a server extension code), `category`, `retryable`, a
  redacted `message`/`details`, and non-empty `nextSteps`. BC-specific error
  codes are folded to the shared core codes (the original code is preserved in
  `details.bcCode`). Consumers that parsed the old error strings must read the
  structured body instead.

## [1.8.0] - 2026-10-14

### Added

- **`operationId` replay safety on every mutating tool.** `bc_write_data`,
  `bc_execute_action`, `bc_respond_dialog`, `bc_wizard_navigate`,
  `bc_close_page`, `bc_switch_company`, `bc_run_report` and `bc_upload_file`
  accept an optional `operationId`. A retry with the same id and input replays
  the stored result without touching BC; different input returns
  `OPERATION_ID_REUSED`; an unresolved outcome (timeout, session loss,
  transport error, crash mid-call) returns `OPERATION_IN_DOUBT` with the
  target snapshot. The ledger lives under `{STATE_DIR}/operations/`, and entries
  expire after `BC_OPERATION_TTL` (24h, completed) and `BC_OPERATION_INDOUBT_TTL`
  (30 days, in doubt). A replay returns download metadata only, not file bytes.
- **`replaySafe` on every mutating result**: true only when BC's response proves
  a re-run cannot apply the change twice (the written value was echoed, or the
  dialog/form was closed).
- **`bc_get_operation`** (read-only): returns a ledger entry and, when the
  outcome is unknown, re-opens the target record by its primary key and record
  bookmark, then returns a read-back (key fields, written fields, document
  lines) with a SHA-256 evidence hash. Readback errors include
  `COMPANY_MISMATCH`, `MODAL_OPEN`, `RECORD_NOT_OPENED` and `KEY_MISMATCH`.
- **REST `Idempotency-Key`** on `pages/write`, `pages/action` and `pages/close`,
  sharing the same ledger as MCP (replay 200 + `Idempotent-Replayed: true`,
  reused 422, in doubt 409).
- **`bc_upload_file`**: answers AL `UploadIntoStream` file dialogs (open the
  dialog with the page's upload action, then send the bytes).
- **MCP tool annotations** (`readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`) on every tool. `serverInfo.version` and
  `/health` report the package version.
- **`SESSION_LOST` recovery state** (`impactedPageContextIds`,
  `reconnectFailed`) in `structuredContent`.

### Changed

- **Long operations no longer die at 30 seconds.** While a call runs, the
  server asks BC every `BC_ISEXECUTING_POLL_INTERVAL` (10s) whether it is still
  working, and only kills the session when BC reports it wedged or
  `BC_INVOKE_MAX_DURATION` (600s) passes. `BC_INVOKE_TIMEOUT` now applies only
  to session open and modal recovery.
- **REST error status codes**: failures are no longer all 400. Auth errors are
  401, `TIMEOUT_ERROR` 504, other ambiguous failures 503, unexpected errors 500;
  ambiguous failures on mutating routes carry `replaySafe: false`.
- **`bc_respond_dialog` `"abort"`** now fails with `INPUT_VALIDATION_ERROR` when
  BC ignores it (the dialog has no Abort button and stays open). Before, it
  returned success while nothing happened.
- **`BC_APPLICATION_ID` is detected when unset.** Before the first session the
  server reads the `applicationId` the web client would use from
  `{BC_BASE_URL}/boot/browser/desktop` (no sign-in needed), so on-prem
  containers that expect `NAV` work without configuration. It falls back to
  `FIN` if detection fails. An explicit value always wins; BC Online always
  uses `FIN`.

### Fixed

- **Stale dialogs are cleared with CloseForm.** Recovery from BC's "a modal
  dialog is open" error used Abort, which BC ignores on confirms, messages and
  request pages, so the dialog stayed open. Closing a dialog counts as No or
  Cancel. A request page with an invalid value is now closed too (its
  discard-changes question is answered Yes, so the report does not run).
  Modals whose close could accept them (RunModal pages, lookups) reset the
  session instead.
- **Form close tracking** follows BC's real close signal, so closed dialogs and
  pages leave the server's page contexts reliably.
- A factbox or subpage update no longer overwrites its host card's record
  bookmark.

## [1.7.2] - 2026-10-07

### Fixed

- **`npx business-central-mcp` no longer crashes with `ERR_MODULE_NOT_FOUND`.**
  `dotenv` was listed as a `devDependency` but is imported at startup via a
  top-level `import` in `dist/core/dotenv-loader.js`, so any production install
  (`npx`, `-g`, Docker `--omit=dev`) failed to resolve it before the server
  could boot. Moved `dotenv` to `dependencies`. Affected 1.7.1.

### Added

- **Prod-install smoke test** (`npm run smoke:prod`, `scripts/smoke-prod-install.mjs`):
  packs the tarball, installs it with `--omit=dev`, and boots the bin, so a
  runtime dependency misclassified as a `devDependency` fails CI/release instead
  of users' installs. Wired into both `ci.yml` and `release.yml`.

## [1.7.1] - 2026-09-16

### Fixed

- **`bc_switch_company` now actually switches company.** The previous
  implementation invoked `InvokeSessionAction { SystemAction: 500 }`
  (ChangeCompany), which BC acknowledges with `InvokeCompleted` while leaving
  the session in the original company — so every switch silently no-oped and
  subsequent reads/writes still hit the old company. Verified against
  decompiled BC (`ChangeCompanyAction.InvokeCore` passes an empty company arg
  and ignores `namedParameters.company`) and live on cronus28: BC binds a
  session to a company only via the `OpenSession` `company` parameter; neither
  the ChangeCompany action nor the per-request envelope `company` rebinds an
  open session. A switch is now a re-`OpenSession` bound to the target company
  on the same WebSocket (`BCSession.changeCompany`), after which all page
  contexts are invalidated as before.

### Added

- **`COMPANY_NOT_FOUND` error.** `bc_switch_company` maps BC's
  `NavWebFailedOpenCompanyException` (unknown or wrong-case company name — the
  `OpenSession` `company` match is case-sensitive) to a typed
  `CompanyNotFoundError`; the session is left untouched on the current company.

## [1.7.0] - 2026-09-01

### Added

- **Central connection config.** A `~/.bc-mcp/config.jsonc` (or `BC_MCP_CONFIG`
  / `<cwd>/.bc-mcp.jsonc`) file defines named `connections`, an optional
  `default`, and an optional `map[]` from repo path to connection, so one
  globally-registered server can serve multiple BC instances without a
  `BC_*` env block per repo. Resolution order per field: an explicit `BC_*`
  env var, then `BC_CONNECTION=<name>`, then a `map[]` path match, then
  `default`. Secrets can be kept out of the file with `${ENV}` references.
  A `<cwd>/.env` (or `BC_ENV_FILE`) is also auto-loaded at startup
  (`override:false` — real environment variables still win). With no config
  file and no `.env` present, the server behaves exactly as before.

### Changed

### Fixed

## [1.6.0] - 2026-08-17

BC Online (SaaS) support: the server now runs against
`businesscentral.dynamics.com` as well as on-prem, with a password-free
sign-in for the UI tools and device-code OAuth for `bc_query`. On-prem
NavUserPassword is unchanged.

### Added

- **SaaS `/csh` web-client session (ESTS cookie).** A portal URL
  `https://businesscentral.dynamics.com/{aadTenant}/{environment}` selects
  `authMode: SaasWeb`. The first UI tool opens a local `127.0.0.1` sign-in
  window (password and MFA stay there — never in env, never in chat); portal
  cookies persist under `STATE_DIR/saas-web-cookies.json` (mode 0600, per
  repo) and are reused across process restarts. The `/csh` WebSocket is
  discovered on the cluster host after sign-in — no cluster URL in config.
- **OAuth / Microsoft Entra ID authentication for `bc_query`.** A SaaS portal
  URL (or `BC_AUTH=OAuth`) acquires a Standard API token via device-code and
  uses it as `Authorization: Bearer` for `bc_query`. Refresh tokens are cached
  under `STATE_DIR` (mode 0600). `BC_USERNAME` / `BC_PASSWORD` are not required
  in this mode.
- **`bc_query` no longer opens a `/csh` session.** The OData tool is
  independent of the web-client WebSocket, so SaaS OAuth works for bulk reads
  even when the first-party web-client cookie session cannot be established.
- **Device-code sign-in surfaces in chat.** When `bc_query` needs a sign-in it
  fails fast with `DEVICE_LOGIN_REQUIRED` whose message carries the
  https://microsoft.com/devicelogin URL and user code (instead of blocking the
  tool call and printing the code on stderr, which MCP clients never show).
  The pending sign-in is persisted in `STATE_DIR/oauth-pending.json`; retrying
  the tool polls once and resumes — same code, no re-prompt — then runs the
  query once sign-in is complete. `BC_CLIENT_ID` is required: a
  publisher-owned multi-tenant public app (see README "bc_query on SaaS") —
  customer tenants never register anything. Borrowed Microsoft first-party
  clients fail at sign-in with `AADSTS65002` on hardened tenants.
- **SaaS URL parsing.** A portal URL such as
  `https://businesscentral.dynamics.com/7bcb54ae-…/DEV` is split into Entra
  tenant + environment. OData is derived as
  `https://api.businesscentral.dynamics.com/v2.0/{tenant}/{environment}`.
  A verified AAD domain (`contoso.onmicrosoft.com`) is accepted in the tenant
  segment as well as a GUID.
- **`npx business-central-mcp login`** primes the SaaS cookie file ahead of
  the first tool call.

### Changed

- Config: new `BC_AUTH`, `BC_AAD_TENANT_ID`, `BC_ENVIRONMENT`, `BC_OAUTH_SCOPE`,
  `BC_CLIENT_ID`. `BC_USERNAME` / `BC_PASSWORD` are required only for
  `NavUserPassword`; a SaaS password in env is ignored.
- **Session-lifecycle hardening.** A dead or revoked SaaS session is detected
  and reopens interactive sign-in via a windowed, episode-based escalation
  (transient outages never destroy valid cookies; a brief portal interstitial
  during backoff never escalates; a genuinely dead session does). A fresh
  sign-in is verified behaviorally — signing in with the wrong Microsoft
  account or tenant fails with a clear, non-retryable error and saves nothing,
  instead of silently degrading into repeat prompts. A session revoked while
  the cluster tab is bound now recovers instead of wedging.
- **HTTP route-gating.** Unknown REST paths `404` and non-`POST` `/mcp` `405`
  *before* any BC session is created, so a stray request (a LAN scanner's
  `GET /favicon.ico`) can no longer trigger session creation or pop the
  interactive SaaS sign-in window. Sign-in-flow errors on the REST path now
  carry their code and payload (verification URL, user code) instead of an
  opaque `500`.

### Fixed

- `bc_query` OData errors preserve their typed BC error (code + hint) instead
  of collapsing a `DEVICE_LOGIN_REQUIRED` into a generic network error.
- Cookie handling: `Set-Cookie` deletions (`Max-Age=0` / past `Expires`) are
  honored per RFC 6265; cookies scoped to a bare public suffix are rejected;
  the portal auth cookie is matched by resolved-GUID suffix so domain-form
  tenants work; the SaaS cluster host is allow-listed to `dynamics.com`.
- OAuth token refresh is single-flighted, so concurrent `bc_query` calls at
  token expiry share one grant instead of racing and wiping the cache; a
  captive-portal non-JSON `200` during device-code polling no longer churns
  the pending code.

## [1.5.0] - 2026-07-25

### Added

- **Multi-row selection.** `bc_execute_action` accepts `bookmarks: string[]` to
  select N rows and invoke a selection-consuming action (Delete) over the whole
  set atomically (`SetCurrentRowAndRowsSelection` + `InvokeAction` in one queue
  entry). The anchor is `bookmarks[0]` and must be a member of the set. Only
  selection-consuming actions act on all rows; Edit/View/DrillDown/New are
  current-row-only and are rejected with `bookmarks[]`. A stale anchor returns
  `INVALID_BOOKMARK`; `BC_MAX_SELECTION` (default 100) caps the set.
- **Generic file download capture.** `bc_execute_action`, `bc_respond_dialog`,
  `bc_wizard_navigate`, and `bc_run_report` now return `downloads: Download[]`
  (inline base64 + optional disk write) and `externalUris[]` via a shared
  `DownloadService`. Only same-origin URLs under an allowlisted BC file path are
  fetched (SSRF/credential-leak guard); external and `mailto:` URIs are surfaced
  but never dereferenced. Per-file/aggregate/count caps and `BC_DOWNLOAD_DIR`
  are configurable.
- **Config.** `BC_MAX_SELECTION`; download limits `BC_MAX_DOWNLOAD_BYTES`,
  `BC_MAX_DOWNLOAD_TOTAL_BYTES`, `BC_MAX_DOWNLOADS`, `BC_DOWNLOAD_DIR`
  (falls back to `BC_REPORT_DIR`).

### Changed

- **BREAKING (`bc_run_report`):** the singular `download` field is replaced by
  `downloads: Download[]` for parity with the other download-capturing tools.
- Default client version / serverMajor now default to BC28.

### Fixed

- **BC 28.3 `/csh` 403.** The WebSocket upgrade now sends an `Origin` header, so
  BC 28.3's `RequestOriginValidationMiddleware` no longer rejects the connection.
  Same-origin only; a no-op on BC 28.0.
- **Multi-row action silent no-op.** A multi-row Delete on a page that forbids it
  (e.g. the Customer list) previously returned success with nothing deleted. BC
  disables such actions server-side (`Enabled=false`); `bc_execute_action` now
  detects that and returns `MULTI_ROW_ACTION_UNAVAILABLE` instead of a lying
  success. Where BC keeps the action enabled it deletes all selected rows.
- Download disk-write filenames are sanitized against path traversal.

## [1.4.0] - 2026-07-11

### Added

- **MCP prompt workflows.** The server now implements the MCP `prompts/*`
  primitive (`prompts/list` + `prompts/get`), shipping 9 parameterized
  workflow templates that encode the correct multi-step tool choreography:
  `bc_find_page`, `bc_read_list`, `bc_edit_record`, `bc_create_document`,
  `bc_post_document`, `bc_set_dimensions`, `bc_report`, `bc_bulk_read`, and
  `bc_run_wizard`. The `prompts` capability is advertised on `initialize`.
- **`bc_query` pagination signal.** The result now surfaces `hasMore` (and the
  raw `@odata.nextLink`) so a caller can tell when `top` exceeded BC's server
  page size and rows were truncated, instead of silently losing data.

### Changed

- **`bc_read_data` rejects an unknown `tab`** with an error listing the
  available tabs, instead of silently returning all header fields.
- **`bc_write_data` rejects an empty `fields` object** instead of reporting a
  vacuous success.

### Fixed

- **Drill-down loads document lines.** A document reached via
  `bc_navigate(drill_down)` (or opened by an action) now exposes its `lines`
  section and FactBoxes, not just `header`. Child-form discovery was extracted
  into a shared `ChildFormHydrationStrategy` and is now run on the drill-down
  and action-opened targets, not only on `bc_open_page`.
- **Tool descriptions synced with current behavior.** Refreshed the
  bc_navigate (dropped the removed `lookup`/`field`), bc_run_report (documents
  `requestPage.pageContextId`/`formId`), bc_respond_dialog, bc_open_page,
  bc_read_data, bc_search_pages, and bc_query tool descriptions to match the
  shipped schema and outputs.
- **Robustness cleanup (low-severity review findings).** Recovery re-auth picks
  the antiforgery cookie by name (not the shared `CfDJ8` prefix); a WebSocket
  send failure fast-fails the pending RPC instead of hanging to timeout; log
  streams handle write errors instead of crashing; the HTTP transport returns
  202 (no body) for JSON-RPC notifications; wizard-step transitions bump the
  page generation; the router prefers the lines section when repeater paths
  collide; report save filenames use the correct extension for excel/word.
  `DataRowPropertyChange` events are now explicitly ignored (verified against
  decompiled BC28: they carry only row-level Selected/Expanded/Draft, never a
  cell), and MessageToShow types are normalized so a casing variant can't slip
  a real error past classification.

## [1.3.0] - 2026-07-10

### Added

- **`bc_query` OData tool.** Bulk, structured reads via BC's Standard API v2.0
  (customers, items, salesOrders, generalLedgerEntries, …) with `$filter`,
  `$select`, `$orderby`, `$top`, and `$expand`. Company-scoped automatically,
  with a per-query `company` override.
- **`lookupCustom` field flag.** Field DTOs surface `lookupCustom` for AL
  `OnLookup` fields so an agent knows a field needs the custom lookup path.
- **Incremental repeater rows.** `bc_read_data` now reflects live row
  inserts/updates/deletes on document lines. BC's top-level `DataRow*` change
  events (previously dropped) are decoded and applied, so reads after New /
  Delete / recompute no longer serve stale or deleted rows.
- **Report request page is addressable.** `bc_run_report` returns a
  `pageContextId` for the request page, so parameters can be filled with
  `bc_write_data` and the report run with `bc_respond_dialog` — the documented
  flow now actually works.

### Changed

- **Stricter input validation.** Page/report IDs must be numeric; `range`
  offset/limit and `rowIndex` are bounded non-negative integers; REST bodies
  are zod-validated and size-capped; the API token is compared in constant
  time. Malformed inputs are rejected up front instead of producing opaque BC
  failures.
- **`bc_navigate`** no longer advertises the non-functional `action: "lookup"`
  / `field` inputs (they were silent no-ops); use `bc_lookup` for field
  lookups.

### Fixed

- **Row-scoped actions target the intended row.** `bc_execute_action` with a
  `bookmark`/`rowIndex` now positions that row before Delete/Edit, instead of
  acting on whatever row was selected.
- **FactBox sections classify correctly.** ListPart/CardPart FactBoxes are no
  longer misclassified as document lines (and no longer flip a Card page to
  Document); verified via `IsSubForm`/`IsPart` on the child form.
- **Silent-success bugs.** `bc_switch_company`, `bc_respond_dialog`, and
  `bc_wizard_navigate` now surface BC posting/validation errors instead of
  reporting success; `bc_respond_dialog` applies close-path events.
- **OData `companies` entity.** `bc_query("companies")` no longer wrongly
  company-scopes the top-level entity (it previously always failed).
- **Session robustness.** Recovery re-authenticates instead of reusing dead
  cookies; concurrent first requests share one session (no leak); the invoke
  timeout clocks execution rather than queue wait; the Tell Me search form is
  closed after use.
- **Line-cell writes** report BC's echoed/validated value, not the raw input.
- **Sign-in** rejects bad credentials up front instead of failing later at the
  WebSocket handshake.

See `docs/code-review-2026-07-10.md` for the full list of resolved findings.

## [1.2.0] - 2026-06-16

### Added

- **Option/enum values on field output.** `bc_open_page` and `bc_read_data`
  now expose `options` (the allowed `{text, value}` choices) and
  `selectedOption` for option/enum and boolean fields, so an agent picks a
  valid value instead of guessing and tripping a validation error. Covers
  card fields and list option-columns (where BC includes them in the list
  payload). These values were already on the wire; they are now surfaced.
- **`bc_read_data` `sort`.** Sort an open list by a column: `sort: { column,
  direction: "asc" | "desc" }`. Resolves the repeater column header and issues
  BC's SortColumn action; errors clearly (with `availableColumns`) when the
  column is missing or not sortable.
- **`bc_read_data` `clearFilters`.** `clearFilters: true` clears
  agent-applied filters and restores the page to its default/native filtered
  state (page-defined `SourceTableView` filters remain) before any filters in
  the same call are applied.

## [1.1.0] - 2026-06-16

### Added

- **Report output capture.** `bc_run_report` with `format: "pdf"` returns the
  rendered report bytes (base64) plus `contentType` and `fileName`, and can
  save to disk via the `BC_REPORT_DIR` env var. Verified end-to-end against
  live BC28 (Trial Balance report). Other formats return a clear error.
- **Page staleness guard.** `bc_open_page` and `bc_read_data` now return a
  `stateVersion`; `bc_write_data` and `bc_execute_action` accept an optional
  `expectedStateVersion` and reject drifted state with a `STALE_CONTEXT`
  error before sending anything to BC. Opt-in — omitting it preserves prior
  behavior.
- **Actionable error taxonomy.** BC field-validation and business errors now
  surface as typed MCP errors (`VALIDATION_ERROR`, `BUSINESS_ERROR`,
  `STALE_CONTEXT`, and others) with next-step hints, instead of raw protocol
  strings or silent successes. The server now decodes BC `MessageToShow`
  events and `PropertyChanged.ValidationResults` (previously dropped).
- **`BC_APPLICATION_ID` env var** (default `FIN`; set `NAV` for some on-prem
  BC27 containers that reject `FIN` with `NavCancelCredentialPromptException`).
- **`BC_REPORT_DIR` env var** for report output capture.

### Changed

- The WebSocket client now dispatches inbound JSON-RPC requests (enables the
  report-download flow; previously inbound requests were dropped).
- Internal: decomposed four large modules — `tool-registry` (definitions
  colocated with operations), `page-context-repo` (CQRS: Store / EventRouter /
  FormStateReducer), `page-service` (factbox/role-center hydration strategies),
  and `bc-session` (extracted pure helpers). Behavior-preserving; no public
  API change.
- Internal: integration test suite reworked for deterministic, back-to-back
  runs (user-rotation session pool, single-process serial). Substantial new
  unit coverage across operations, session, protocol, MCP handler, and the
  REST API layer.

### Fixed

- Dead sessions now fast-fail queued invokes immediately instead of each
  invoke waiting a full 30-second timeout (drain-on-death), eliminating
  cascade hangs after a session-killing protocol error.
- Idempotent session teardown with guaranteed server-side reap; `bc_close_page`
  always frees its page context even when the close errors.

## [1.0.2] - 2026-05-01

Install ergonomics across the three primary MCP hosts. Documentation, build
pipeline, and release automation only — no protocol or runtime changes.

### Added

- **Claude Desktop Extension (`.dxt`).** New `manifest.json` declaring the
  server with four prompted `user_config` fields (`bc_base_url`,
  `bc_username`, `bc_password` (sensitive), `bc_profile` (optional)). Manifest
  validates against `@anthropic-ai/dxt`. Wraps `npx -y business-central-mcp`
  rather than bundling `dist/`, so the `.dxt` tracks the latest npm version
  automatically.
- **`scripts/build-dxt.ts`** that produces `dist-dxt/business-central-mcp.dxt`:
  syncs `manifest.json` version from `package.json`, validates the manifest,
  zips manifest + icon + README + LICENSE via `archiver`. Three vitest tests
  cover artifact existence, size, and version sync.
- **`.github/workflows/release.yml`** triggered on `v*` tag pushes. Builds
  the `.dxt` and attaches it to the GitHub Release with auto-generated notes.
  Hardened with explicit artifact-existence check and
  `fail_on_unmatched_files`.
- **`ROADMAP.md`** capturing deferred work: OAuth/AAD auth, Windows auth,
  Cursor support, interactive `init` wizard, host auto-detection, more tools,
  BC29+ wire-compat verification, `.dxt` signing, MCP marketplace publication,
  the `manifest.json` `entry_point` schema/runtime gap, and the VSCode
  one-click `inputs` opportunity.
- **`icon.png`** (512×512, BC monogram on dark background) for the `.dxt`.
- **`build:dxt` and `validate:dxt` npm scripts.** `archiver` and
  `@types/archiver` added as devDependencies.

### Changed

- **`README.md` rewritten** following readme-design guidelines. New sections:
  Overview table (language, npm, BC versions, auth, tools, tests, license);
  Install with three host-specific subsections (VSCode one-click badge plus
  manual `.vscode/mcp.json`, Claude Code one-line `claude mcp add -e ...`,
  Claude Desktop `.dxt` download plus manual `claude_desktop_config.json`
  with per-OS paths); Configuration table covering 13 env vars
  (including `BC_INVOKE_TIMEOUT`, `BC_RECONNECT_MAX_RETRIES`,
  `BC_RECONNECT_BASE_DELAY` that previously had no documented home);
  ASCII protocol-flow diagram; Key files table; Roadmap section linking to
  `ROADMAP.md`; author/license footer. Old `## Quick start` JSON-paste
  section removed.

## [1.0.1] - 2026-04-28

First stable release of the v2 codebase. Declares the MCP tool output shapes
(`Section[]`) and env var contract as the public API surface — subsequent
breaking changes require a major version bump per semver.

(Note: version `1.0.0` was historically published on 2026-03-04 from the
prior codebase and unpublished; npm forbids version-number reuse, so the
v2 line starts at `1.0.1`.)

### Added

- `Section`-based MCP output shape: `bc_open_page` and `bc_navigate` now return
  a uniform `sections: Section[]` array. Each section carries its own
  `fields[]`, `rows[]`, `actions[]`, `cues[]`, `totalRowCount` as appropriate
  to its kind (header / lines / factbox / subpage / requestPage). FactBox
  contents are now first-class section entries, addressable by `sectionId`.
- `bc_read_data` returns a single refreshed `Section` for the requested
  section id (defaults to `"header"`).
- `BC_PROFILE` env var plumbed into BC's `OpenSession` `profile` field. Selects
  which profile (and therefore which Role Center / Tell Me index) the session
  loads. Verified against decompiled
  `Microsoft.Dynamics.Framework.UI.Web/CallbackRequestData.cs`.
- Auto-recovery on `LogicalModalityViolationException` mid-session: the
  session walks an internal modal stack (DialogOpened-pushed,
  FormClosed-popped), sends `Abort=320` to each, then retries the original
  interaction once. Falls back to `ModalReconcileError` + session reset when
  reconciliation can't clear server-side state.
- Role Center cuegroup support: hosted CardParts surface as sections with
  `cues: SectionCue[]` populated from the new `stackgc`/`stackc` wire types.
  `bc_execute_action { section, cue }` drills down into the underlying list.
- `CardPartStubError` (code `CARDPART_STUB`): structured error when a
  CardPart opens standalone and BC returns a placeholder shell. Tells the
  caller to reach the part through its host page.
- Live wire fixtures committed under `src/protocol/captures/`: Tell Me
  results (`tell-me-result-2026-04-28.json`), Role Center cuegroups
  (`cuegroup-rolecenter-2026-04-28.json`), CardPart standalone
  (`cuegroup-cardpart-standalone-2026-04-28.json`).
- Capture utility scripts: `scripts/capture-tell-me.ts` and
  `scripts/capture-rolecenter.ts`.
- GitHub Actions CI: typecheck, build, and unit/protocol tests on Node 20,
  22, 24.

### Fixed

- **Tell Me search returned empty results.** The original `SearchService` sent
  `SaveValue` against `server:c[0]` (the `gc` container) instead of
  `server:c[0]/c[0]` (the actual `sc` text input). BC accepted the wrong
  path silently, returning `InvokeCompleted` with no `DataLoaded` events.
  Verified by live capture (BC28 BUSINESS MANAGER profile, query `customer`):
  the corrected path returns 23 page rows + 32 report rows. Root cause of
  limits.md #5.
- **Stale `ctx` in `bc_read_data` after filter / range operations.** The
  operation captured `PageContext` before invoking `applyFilters` /
  `scrollRepeater`, both of which produce immutable updates that replace the
  context entry. `buildSection` then projected pre-filter state. Range
  queries with `offset + limit` exceeding the initial viewport silently
  returned empty slices. Now re-fetches the context before building the
  output Section. Regression test added.
- **Promise-queue deadlock during modal recovery.** `reconcileModalStack`
  called `BCSession.invoke` recursively while running inside an
  already-enqueued task, blocking the queue. Split `invoke` into a public
  enqueueing entry point and a private `invokeUnqueued` work function;
  `reconcileModalStack` now uses the unqueued path. Race-against-deadlock
  regression test added.
- Architectural layering restored: `mapRowCellKeys` moved from
  `services/data-service.ts` to `protocol/row-mapping.ts` so `protocol/`
  no longer imports from `services/`.
- Deduplicated `classifyWizardNav` (was four byte-identical copies across
  `services/action-service.ts`, `operations/open-page.ts`,
  `operations/wizard-navigate.ts`, and `protocol/section-dto.ts`) into
  `protocol/wizard-classify.ts`.
- Empty FactBox sections (BC stub responses) are now invalidated after the
  factbox refresh pass so they don't pollute MCP output with empty content.

### Documentation

- `limits.md` items 1–5 updated with verified-fix status:
  - #1 (cuegroup placeholder) — resolved via Role Center cuegroup support.
  - #2 (FactBox invisible) — resolved via section-first-class output.
  - #3 (ApplicationArea filter) — documented as server-side BC behavior; no
    client override exists. Diagnosis and remediation flow via existing
    tools (page 9178 + `bc_open_page` + `bc_write_data`).
  - #4 (stuck modal) — partially resolved with two-stage recovery
    (transparent retry; degraded fallback to session reset).
  - #5 (Tell Me empty) — resolved (controlPath fix + structured extractor +
    optional `BC_PROFILE` for profile-scoped envs).
- `CLAUDE.md` adds protocol notes for Tell Me search (`server:c[0]/c[0]`
  controlPath, profile scoping), cuegroups (`stackgc`/`stackc` wire types),
  and `BC_PROFILE` env var.
- `README.md` documents the new sections-based output shape under "Page
  output shape".
- `.env.example` documents `BC_PROFILE`.
- `src/protocol/captures/README.md` records every empirical wire-format
  finding.

### Internals

- New `FormNode` variants: `StackGroupNode` (cuegroup container) and
  `CueFieldNode` (cue tile).
- New memoised view: `cues(root)` collects cuegroup tiles across the tree.
- New error class: `ModalReconcileError` (code `MODAL_RECONCILE_ERROR`,
  extends `ProtocolError`).
- New `SystemAction.CloseOk = 350` (verified against decompiled
  `Microsoft.Dynamics.Framework.UI.Client.SystemAction.cs`).
- 281 unit + protocol tests, 111 integration tests against BC28.

### Internal architecture (informational)

- 5 implementation plans under `docs/superpowers/plans/` documenting the
  design and execution of this body of work:
  - `2026-04-28-section-first-class.md` (Plan A)
  - `2026-04-28-modal-stack-reconciliation.md` (Plan B)
  - `2026-04-28-rolecenter-cuegroup.md` (Plan C)
  - `2026-04-28-tell-me-extraction.md` (Plan D)
  - `2026-04-28-application-area-diagnostics.md` (Plan E — superseded by
    docs-only resolution; kept for historical context).

## [0.1.0] — Initial development version

Pre-release, in active development. Tagged version in `package.json` but
not yet published to npm.
