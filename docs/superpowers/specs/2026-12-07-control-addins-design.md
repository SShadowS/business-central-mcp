# Control add-ins: read the calls, raise the events

Status: design, 2026-12-07. Triggered by #68 (SwissSalary TapBoard, possibly an add-in grid).
Reviewed by a second model (Fable), whose corrections are folded in.

## Problem

An AL `usercontrol` (control add-in) is a JavaScript component the browser renders. Today the
MCP drops it: a captionless one becomes a `__spacer__` (`form-tree-builder.ts:114`), a captioned
one (BusinessChart) an empty `static` field that `section-dto.ts` then filters as an "add-in
host". The decoder drops the `MethodInvoked` changes that carry the add-in's data
(`wire-types.ts:27-28` resolve the type, `event-decoder.ts` has no case). So a page whose content
lives in an add-in reads as empty, with no hint why.

## What the wire does (verified live, Continia BC 29.0, 2026-12-07)

Probe: `scripts/probe-addins.ts` against Document Output's email template editor
(`CDOa46Editor`, page "Rediger email skabelon", opened by the template card's "Rediger HTML
skabelon" action).

1. **Control.** An add-in is an `ssc` with `ControlAddIn` (`<name>;PublicKeyToken=…`) and
   `ControlAddInManifest` (`ScriptUrls`, `StyleSheetUrls`, `Script`, `RefreshScript`,
   `RecreateScript`, sizes). Live: `server:c[3]/c[0] {"t":"ssc","DesignName":"HTMLEditor",
   "ControlAddIn":"CDOa46Editor;…"}`; Role Center: `BusinessChart`, `PowerBIManagement`.
2. **Open sends no data.** Only `EventRaisedChange {EventName:"ControlAddInRefresh"}` on the
   control. AL apps wait for a ready event raised by the add-in's JS; that is an app convention,
   not a platform handshake ("ControlAddInReady" appears nowhere in the decompiled platform).
3. **Raising an event.** Interaction `InvokeExtensibilityMethod` with `formId`, `controlPath`,
   `namedParameters {MethodName, Arguments: string[] (each JSON text), RefreshData:false}`
   (WebCommon `InvokeExtensibilityMethodInteractionExecutionStrategy`, decompiled from BC27; BC 29
   accepted it as built). It runs the page's AL trigger. Errors come back as an error dialog, not
   an RPC error. A no-op unless the form is Opened.
4. **AL to add-in.** `CurrPage.X.Method(args)` becomes
   `{"t":"MethodInvoked","ControlReference":{controlPath,formId},"MethodName":"…",
   "Arguments":[{"TypeName":null,"Value":"<JSON text>"}]}` in the normal change set
   (`ObservingAutomationHandler.InvokeAutomationMethodCore`, no buffering, no client ack).
   Live: `StartupCompleted` -> `InitEditor(mergeFieldsJson, localizationJson)`;
   `EditorInitialized` -> `SetEmailTemplate(xml with base64 HTML, false)`.
5. **Event and method names are not on the wire.** They exist only in the AL `controladdin`
   declaration. The add-in's JS must call `Microsoft.Dynamics.NAV.InvokeExtensibilityMethod(
   '<Event>', [...])` and define its procedures as globals, and the manifest names those scripts.

Not verified: Document Capture's viewer ("CDC Capture UI AddIn": `AddInReady`, `OnControlAddIn(index,
data)`, procedure `SourceValueChanged(data)`), no environment with DC installed.

## What the representation is, and is not

The `MethodInvoked` log is the complete **server-to-add-in channel**, not a complete picture:

- Some add-ins get only a URL or token and fetch their content elsewhere (Power BI, web page
  viewers), or call APIs with the session's cookies. Their log shows the pointer, not the content.
- The log is input, not state. In an editor the user's edits live in the JS until a save event
  carries them back. An agent reads the template from the log; it can only write by composing a
  save event's arguments itself.

No screenshot feature. Agents want data; a replay of the add-in's JS in a headless browser needs a
faithful `Microsoft.Dynamics.NAV` host shim and still misses everything fetched out of band. If
pixels are ever needed, a real web-client screenshot is the honest route, and is out of scope.

## Design

### 1. Add-in node and section output (read-only)

Built 2026-12-07 (`tests/unit/control-addin.test.ts`):

- `form-tree-builder.ts`: an `ssc` with `ControlAddIn` becomes an `AddInNode` (`type: 'addin'`,
  `addInName` = text before `;`), checked before the field and spacer rules. The manifest is not
  kept yet; step 2 adds it.
- `form-views.ts`: memoised `addIns(root)` view.
- Decoder: `MethodInvoked` -> `AddInCalledEvent { formId, refFormId?, controlPath, method,
  args }` (each `Value` `JSON.parse`d, else the raw string). `EventRaisedChange` stays undecoded:
  nothing reads `ControlAddInRefresh`.
- `FormState.addInCalls: Map<controlPath, AddInCall[]>`, the last 20 per add-in. A hosted part's
  call routes by refFormId like its PropertyChanged. A `ControlAddInRefresh` does not clear it: BC
  re-sends it on every form refresh (`ControlAddInRefresher.TryRefresh`), and the AL that fills the
  add-in usually does not re-run without the ready event, so clearing would lose the only data.
- Section DTO: `addIns: [{ name, addIn, calls: [{ method, args }] }]` on any section, `name` the
  DesignName. Empty `calls` means AL sent nothing yet (no separate `ready` flag). Strings longer
  than 20000 chars (`MAX_ADDIN_ARG_CHARS`, a constant until someone needs it tunable) are cut with
  a `…[N more chars]` suffix. The operation ledger never sees them: the target descriptor and the
  `bc_get_operation` read-back copy fields and rows only.
- `section-dto.ts`: the `addInHost` filter stays for non-add-in captionless fields only.

### 2. Event discovery from the add-in's scripts (read-only)

Built 2026-12-07 (`src/services/addin-scripts.ts`, `tests/unit/addin-scripts.test.ts`, live in
`tests/integration/addin-event.test.ts`).

How BC serves the scripts (live Cronus29, `scripts/probe-addins.ts` with `PROBE_FETCH=1`):
`ScriptUrls` are one-element arrays. Relative ones (`Resources/ExtractedResources/<hash>/…`) load
from the web client base (`ConnectionFactory.httpBaseUrl`) over the session's HTTP client, 200
`text/javascript`. Every manifest starts with the platform shim `js/ScriptControlAddIn.js`;
BusinessChart also names Highcharts on `https://bc-cdn.dynamics.com`. `Script` is the startup
script's text inline (the fixture's whole `echo.js`; Microsoft's `Initialize();`). `Version`
changes with the add-in's app.

- `bc_read_data { includeAddInEvents: true }` adds `events: [{ name, startup? }]` to each
  `addIns` entry (`AddInScriptScanner`, built in both server entry points). The tool description
  says it is a heuristic; there is no `source` field.
- Fetch: same origin as `httpBaseUrl` only (no CDN, no third party), platform shim skipped,
  `BCHttpClient.get` (no redirects), 2 MB per add-in in total, a failed file logged and skipped.
  Cached per add-in name + manifest `Version`.
- Scan: `InvokeExtensibilityMethod\(\s*(['"])([^'"]+)\1`, names in order of first appearance.
  `startup: true` for events raised by `Script` or by the functions it calls, up to 3 calls deep
  (live BusinessChart: `Initialize` -> `raiseAddInReady` -> `AddInReady`). No argument count:
  the JS passes variables, the count would mislead.
- Not done: scanning on an unknown event in `bc_addin_event`; the caller reads first.

### 3. `bc_addin_event` (write, gated)

Built 2026-12-07 (`ActionService.raiseAddInEvent`, `ExecuteActionOperation.raiseAddInEvent`,
`src/operations/addin-event.tool.ts`), verified live on Cronus29 against fixture page 50996
("MCP Echo AddIn", `tests/integration/addin-event.test.ts`): Ready brings back `Init({greeting,
n})`, Echo returns `Show` with the value sent, Fail's AL error comes back as an error, an unknown
add-in is `ADDIN_NOT_FOUND` with `availableAddIns`. The wire add-in name replaces spaces with
underscores (`MCP_Echo_AddIn`). The output's `calls` are cut like the section's and do land in the
operation ledger with the rest of the output.

- Input: `pageContextId`, `section?`, `addIn` (design name, add-in name or controlPath), `event`,
  `args?: unknown[]` (each sent as JSON text), `operationId?`.
- Sends one `InvokeExtensibilityMethod`; returns the calls it produced (`calls`), changed fields,
  `dialogsOpened` (an AL error arrives as an error dialog), `openedPages`, like `bc_execute_action`.
- `readOnlyHint: false`, `destructiveHint: true`, gated by `operationId` like every mutating tool.
  `replaySafe` is always false: an event runs arbitrary AL and nothing in BC's answer proves a
  re-run cannot apply twice.
- Never raised implicitly. `bc_open_page` and `bc_read_data` do not raise ready events; the
  description tells the caller to raise the startup event (from `events`), then any follow-up the
  calls ask for (CDO needs `StartupCompleted` then `EditorInitialized`).

### 4. One adapter: BusinessChart

Microsoft-owned, stable, on every Role Center. Built 2026-12-07 (`src/protocol/business-chart.ts`,
`tests/unit/business-chart.test.ts`, live in `tests/integration/addin-event.test.ts`).

Live Cronus29: raising `AddInReady` on Role Center 9022's "Business Performance" part makes AL call
`Update(<JSON>)`, 4.8 KB for five rows: `DataTable` (rows keyed by column name), `XDimension`,
`ZDimension`, `Measures`, `MeasureTypes` (name -> number), `DefaultType`, `YAxisMinimum/Maximum`
(`"NaN"` when unset), plus `Resources` (month and weekday names, UI strings) and
`XDimensionColumn` (a .NET DataColumn dump that repeats the whole table).

`decodeAddInCall` rewrites that call's argument, wherever calls are shown (section `addIns` and
`bc_addin_event`), to `{ x, z?, yAxis?, measures: [{ name, type }], rows }`. Type names come from
the comments in BusinessChartAddIn.js (10 Column, 17 Pie, 18 Doughnut, ...); an unknown number
stays a number. The rows stay as BC sent them rather than being pivoted into series: with a z
dimension that is one row per x/z pair, which an agent reads as easily. No adapters for third-party add-ins (CDO, Document Capture, SwissSalary): they
track app versions we do not control, and an agent can read the parsed JSON itself.

## Order of work

1. Encoder + interaction type (done in the probe, uncommitted) with a unit test on the frame.
2. Step 1 (node, decoder, FormState, DTO, output schema). Unit tests from the live capture
   (sanitized: the CDO merge fields and template, no session ids).
3. `bc_addin_event`, integration-tested on a fixture add-in in the wizard-part app (a tiny
   `controladdin` whose ready event makes AL call a method with a known payload), so Cronus29
   covers it without Continia.
4. Step 2 script scan (done 2026-12-07).
5. BusinessChart adapter (done 2026-12-07).

## Open questions

- ~~Do calls made in `OnOpenPage` arrive in the OpenForm response?~~ There are none: BC 29 refuses
  them with "The control add-in on control Echo on page MCP AddIn Host has not been instantiated."
  (live Cronus29, an error dialog on open). AL can call an add-in only after its JS is up.
- Extension objects (`DN.ExtensionObjectChangeHandler`: Tour, Camera, PageNotifier) are a separate
  channel; out of scope, ignored as today.
- #68: if TapBoard is an add-in, this design exposes its data once the caller raises its ready
  event. Waiting on the reporter.
