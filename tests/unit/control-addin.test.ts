// tests/unit/control-addin.test.ts
//
// A control add-in (AL `usercontrol`) is an `ssc` with `ControlAddIn`; AL's calls to it arrive as
// `MethodInvoked` changes. Shapes from the live capture of Continia Document Output's email
// template editor (BC 29.0, 2026-12-07, `scripts/probe-addins.ts`), content shortened.
import { describe, it, expect } from 'vitest';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { HANDLER_TYPES } from '../../src/protocol/handler-types.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { buildAllSections } from '../../src/protocol/section-dto.js';
import type { BCEvent } from '../../src/protocol/types.js';

const editor = {
  t: 'lf', ServerId: 'ED', Caption: 'Rediger email skabelon', PageType: 0,
  Children: [
    { t: 'gc', Caption: 'General', Children: [{ t: 'sc', Caption: 'Code', StringValue: 'RMA' }] },
    { t: 'gc', Children: [
      { t: 'ssc', DesignName: 'HTMLEditor', ControlAddIn: 'CDOa46Editor;PublicKeyToken=null',
        ControlAddInManifest: { ScriptUrls: ['/x.js'], Script: 'start.js' } },
    ] },
  ],
};

const methodInvoked = (method: string, values: string[], formId = 'ED') => ({
  handlerType: HANDLER_TYPES.LogicalClientChange,
  parameters: [formId, [{
    t: 'MethodInvoked', ControlReference: { controlPath: 'server:c[1]/c[0]', formId },
    MethodName: method, Arguments: values.map(Value => ({ TypeName: null, Value })),
  }]],
});

function openEditor(): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('pc:ed', 'ED');
  repo.applyToPage('pc:ed', [{ type: 'FormCreated', formId: 'ED', isReload: false, controlTree: editor } as BCEvent]);
  return repo;
}

const header = (repo: PageContextRepository) => buildAllSections(repo.get('pc:ed')!).find(s => s.kind === 'header')!;

describe('control add-ins', () => {
  it('decodes MethodInvoked with each argument parsed from JSON text', () => {
    const events = new EventDecoder().decode([methodInvoked('SetEmailTemplate', ['"<root/>"', 'false', '{"a":[1]}', 'not json'])]);
    expect(events).toEqual([{
      type: 'AddInCalled', formId: 'ED', refFormId: 'ED', controlPath: 'server:c[1]/c[0]',
      method: 'SetEmailTemplate', args: ['<root/>', false, { a: [1] }, 'not json'],
    }]);
  });

  it('lists the add-in on its section, with no calls before AL made any', () => {
    const s = header(openEditor());
    expect(s.addIns).toEqual([{ name: 'HTMLEditor', addIn: 'CDOa46Editor', calls: [] }]);
    expect(s.fields?.map(f => f.name)).toEqual(['Code']);
  });

  it('keeps the calls AL made, oldest first, and the last 20 only', () => {
    const repo = openEditor();
    const decoder = new EventDecoder();
    repo.applyEvents(decoder.decode([methodInvoked('InitEditor', ['{"fields":["No"]}', '{}'])]));
    repo.applyEvents(decoder.decode([methodInvoked('SetEmailTemplate', ['"<root/>"', 'false'])]));
    expect(header(repo).addIns![0]!.calls).toEqual([
      { method: 'InitEditor', args: [{ fields: ['No'] }, {}] },
      { method: 'SetEmailTemplate', args: ['<root/>', false] },
    ]);
    for (let i = 0; i < 25; i++) repo.applyEvents(decoder.decode([methodInvoked('Tick', [String(i)])]));
    const calls = header(repo).addIns![0]!.calls;
    expect(calls).toHaveLength(20);
    expect(calls[0]).toEqual({ method: 'Tick', args: [5] });
  });

  it('cuts a long string argument and says how much it cut', () => {
    const repo = openEditor();
    repo.applyEvents(new EventDecoder().decode([methodInvoked('Load', [JSON.stringify({ html: 'x'.repeat(20_050) })])]));
    const arg = header(repo).addIns![0]!.calls[0]!.args[0] as { html: string };
    expect(arg.html).toBe(`${'x'.repeat(20_000)}…[50 more chars]`);
  });
});
