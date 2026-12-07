// tests/unit/addin-scripts.test.ts
//
// Event discovery from a control add-in's scripts. Shapes from live Cronus29 (2026-12-07,
// scripts/probe-addins.ts PROBE_FETCH): the manifest's `Script` is the startup script inline (the
// fixture's whole echo.js; Microsoft's add-ins just "Initialize();"), `ScriptUrls` are one-element
// arrays, relative ones served from the web client base, plus the platform shim and CDN files.
import { describe, it, expect, vi } from 'vitest';
import { scanEvents, AddInScriptScanner } from '../../src/services/addin-scripts.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import { addIns } from '../../src/protocol/form-views.js';
import type { BCHttpClient } from '../../src/connection/bc-http.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe('scanEvents', () => {
  it('marks events the startup script raises itself as startup', () => {
    const script = "window.Show = function (v) {};\nMicrosoft.Dynamics.NAV.InvokeExtensibilityMethod('Ready', []);";
    expect(scanEvents(script, [])).toEqual([{ name: 'Ready', startup: true }]);
  });

  it('follows the startup script one call into the files (BusinessChart: Initialize();)', () => {
    const file = [
      'function Initialize() {',
      '  var x = { a: 1 };',
      '  if (x) { Microsoft.Dynamics.NAV.InvokeExtensibilityMethod("AddInReady", null); }',
      '}',
      'function Refresh() { Microsoft.Dynamics.NAV.InvokeExtensibilityMethod("Refresh", []); }',
      'var onClick = function (p) { Microsoft.Dynamics.NAV.InvokeExtensibilityMethod(\'DataPointClicked\', [p]); };',
    ].join('\n');
    expect(scanEvents('Initialize();', [file])).toEqual([
      { name: 'AddInReady', startup: true },
      { name: 'Refresh' },
      { name: 'DataPointClicked' },
    ]);
  });

  it('follows a helper the startup function calls (live BusinessChartAddIn.js: Initialize -> raiseAddInReady)', () => {
    const file = [
      'function Initialize() {',
      '  window.addEventListener("resize", onResize);',
      '  raiseAddInReady();',
      '}',
      'function raiseAddInReady() {',
      '  Microsoft.Dynamics.NAV.InvokeExtensibilityMethod("AddInReady", null);',
      '}',
      'function raiseRefresh() { Microsoft.Dynamics.NAV.InvokeExtensibilityMethod("Refresh", null); }',
      'function Initialize2() { Initialize2(); }',
    ].join('\n');
    expect(scanEvents('Initialize();', [file])).toEqual([{ name: 'AddInReady', startup: true }, { name: 'Refresh' }]);
    expect(scanEvents('Initialize2();', [file])).toEqual([{ name: 'AddInReady' }, { name: 'Refresh' }]);
  });

  it('finds a function assigned to a name, and lists each event once', () => {
    const file = "Startup = function () { Microsoft.Dynamics.NAV.InvokeExtensibilityMethod('StartupCompleted', []); };\n"
      + "function save(h) { Microsoft.Dynamics.NAV.InvokeExtensibilityMethod('Save', [h]); Microsoft.Dynamics.NAV.InvokeExtensibilityMethod('Save', [h]); }";
    expect(scanEvents('Startup();', [file])).toEqual([{ name: 'StartupCompleted', startup: true }, { name: 'Save' }]);
  });
});

const lf = (manifest: unknown) => buildFormTree({ t: 'lf', ServerId: 'F', Children: [
  { t: 'ssc', DesignName: 'Chart', ControlAddIn: 'BusinessChart;PublicKeyToken=x', ControlAddInManifest: manifest },
] });

describe('AddInScriptScanner', () => {
  const manifest = {
    ScriptUrls: [
      ['js/ScriptControlAddIn.js?h=DC5A'],
      ['https://bc-cdn.dynamics.com/common/js/highcharts-9.1.1.js'],
      ['Resources/ExtractedResources/EF7E/Resources/BusinessChart/js/BusinessChartAddIn.js'],
      ['http://evil.example/x.js'],
    ],
    Script: 'Initialize();',
    Version: '639264866340000000',
  };

  it('fetches only the add-in\'s own same-origin files, once per add-in version', async () => {
    const get = vi.fn(async (_url: string) => ({ bytes: Buffer.from('function Initialize() { Microsoft.Dynamics.NAV.InvokeExtensibilityMethod("AddInReady", []); }'), contentType: 'text/javascript' }));
    const scanner = new AddInScriptScanner({ get } as unknown as BCHttpClient, 'http://cronus29/BC', logger);
    const node = addIns(lf(manifest))[0]!;
    expect(await scanner.events(node)).toEqual([{ name: 'AddInReady', startup: true }]);
    expect(get.mock.calls.map(c => c[0])).toEqual(['Resources/ExtractedResources/EF7E/Resources/BusinessChart/js/BusinessChartAddIn.js']);
    await scanner.events(node);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('still answers from the startup script when a file fails', async () => {
    const get = vi.fn(async () => { throw new Error('HTTP 404'); });
    const scanner = new AddInScriptScanner({ get } as unknown as BCHttpClient, 'http://cronus29/BC', logger);
    const node = addIns(lf({ ScriptUrls: [['Resources/x.js']], Script: "Microsoft.Dynamics.NAV.InvokeExtensibilityMethod('Ready', []);", Version: '1' }))[0]!;
    expect(await scanner.events(node)).toEqual([{ name: 'Ready', startup: true }]);
  });
});
