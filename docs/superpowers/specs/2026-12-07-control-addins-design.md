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
data)`, procedure `SourceValueChanged(data)`), no environment with DC installed; BusinessChart's
payload; how the manifest's `ScriptUrls` are served (path base, auth).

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

- `form-tree-builder.ts`: an `ssc` with `ControlAddIn` becomes an `AddInNode`
  (`kind: 'addin'`, `controlPath`, `designName`, `caption?`, `addInName` = text before `;`,
  `manifest` kept for step 2). It is checked before the spacer rule.
- `form-views.ts`: memoised `addIns(root)` view.
- Decoder: `MethodInvoked` -> `AddInMethodInvokedEvent { formId, refFormId?, controlPath,
  method, args: unknown[] }` (each `Value` `JSON.parse`d, falling back to the raw string).
  `EventRaisedChange` -> `AddInEventRaisedEvent { …, eventName }`, used only to note
  `ControlAddInRefresh`.
- `FormState.addInCalls: Map<controlPath, AddInCall[]>`, routed like other control changes
  (refFormId for hosted parts). A `ControlAddInRefresh` does not clear it: BC re-sends it on every
  form refresh (`ControlAddInRefresher.TryRefresh`), and the AL that fills the add-in usually does
  not re-run without the ready event, so clearing would lose the only data. Keep the last 20 calls
  per control.
- Section DTO: `addIns: [{ name, controlPath, addIn, ready: boolean, calls: [{ method, args }],
  events?: [...] }]` on header/lines/factbox sections, with `ready` true once any call arrived.
  Arguments are truncated per string at `BC_MAX_ADDIN_ARG_CHARS` (default 20000) with a
  `truncated` marker; full values are never written to the operation ledger (the target descriptor
  and `settle` strip `addIns[].calls`).
- `section-dto.ts`: the `addInHost` filter stays for non-add-in captionless fields only.

### 2. Event discovery from the add-in's scripts (read-only)

- On first need (a `bc_read_data` with `includeAddInEvents`, or an `bc_addin_event` call without a
  known event), fetch the manifest's `ScriptUrls` and `Script`/`RefreshScript` text with the
  session's HTTP client, same-origin only, through the same guard as downloads
  (`collectDownloads`/`BCHttpClient`, extended with the add-in resource path once verified live),
  capped at 2 MB per add-in.
- Scan for `InvokeExtensibilityMethod\(\s*['"]([^'"]+)['"]\s*,\s*\[([^\]]*)\]` -> event name plus
  argument count (best effort), and for the event raised from `Script` (the startup script), marked
  `startup: true`, since that is the usual ready event.
- Cache per add-in name + script hash for the session. Output `events: [{ name, args?, startup? }]`
  with `source: 'script-scan'`, so the caller knows it is a heuristic.

### 3. `bc_addin_event` (write, gated)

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

Microsoft-owned, stable, on every Role Center. Decode its update call into
`chart: { type, series: [{ name, points: [{ x, y }] }] }` on the add-in entry. Payload shape to be
captured live first. No adapters for third-party add-ins (CDO, Document Capture, SwissSalary): they
track app versions we do not control, and an agent can read the parsed JSON itself.

## Order of work

1. Encoder + interaction type (done in the probe, uncommitted) with a unit test on the frame.
2. Step 1 (node, decoder, FormState, DTO, output schema). Unit tests from the live capture
   (sanitized: the CDO merge fields and template, no session ids).
3. `bc_addin_event`, integration-tested on a fixture add-in in the wizard-part app (a tiny
   `controladdin` whose ready event makes AL call a method with a known payload), so Cronus29
   covers it without Continia.
4. Step 2 script scan, after verifying how `ScriptUrls` are served.
5. BusinessChart adapter, after a live capture of its payload.

## Open questions

- Do calls made in `OnOpenPage` arrive in the OpenForm response? (Probably, `MethodInvoked` is
  queued per form until changes are collected; no example seen yet.)
- Extension objects (`DN.ExtensionObjectChangeHandler`: Tour, Camera, PageNotifier) are a separate
  channel; out of scope, ignored as today.
- #68: if TapBoard is an add-in, this design exposes its data once the caller raises its ready
  event. Waiting on the reporter.
