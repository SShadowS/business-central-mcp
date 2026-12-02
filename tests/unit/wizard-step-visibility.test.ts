// tests/unit/wizard-step-visibility.test.ts
//
// 2026-12-02 report: on a NavigatePage whose step groups are bound to page variables, the
// fields reported after Next were another step's, and the shown step's field read as hidden.
// BC publishes every step change as PropertyChanged Visible on the step group AND its
// descendants (effective Visible; live cronus29 fixture page 50993, cronus283 page 1803), and
// nothing when Next fails. Visibility must come from those events, never a client step count.

import { describe, it, expect, vi } from 'vitest';
import { ok } from '../../src/core/result.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const nav = (caption: string, icon: string) => ({ t: 'ac', Caption: caption, SystemAction: 0, Icon: { Identifier: `Actions/${icon}/16.png` } });
const step = (n: number, visible: boolean, field: Record<string, unknown>) => ({
  t: 'gc', DesignName: `Step${n}`, Caption: `Step${n}`, ExpressionProperties: { Visible: true },
  ...(visible ? {} : { Visible: false }),
  Children: [{ ...field, ...(visible ? {} : { Visible: false }) }],
});

// Shape of fixture page 50993 as opened directly: an ownerless DialogOpened (MappingHint NAVIGATEPAGE).
const WIZARD = {
  t: 'lf', ServerId: 'W1', Caption: 'MCP Wizard Step Repro', PageType: 9, MappingHint: 'NAVIGATEPAGE',
  Children: [
    step(1, true, { t: 'sc', Caption: 'Intro', Editable: false, ColumnBinder: { Name: 'b1' } }),
    step(2, false, { t: 'sc', Caption: 'Account', Editable: false, ColumnBinder: { Name: 'b2' } }),
    step(3, false, { t: 'sc', Caption: 'Bank System', ColumnBinder: { Name: 'b3' } }),
    step(4, false, { t: 'sc', Caption: 'Picked System', Editable: false, ColumnBinder: { Name: 'b4' } }),
    { t: 'gc', Children: [nav('Back', 'PreviousRecord'), nav('Next', 'NextRecord')] },
  ],
};

const show = (from: number, to: number): BCEvent[] => [
  { type: 'PropertyChanged', formId: 'W1', controlPath: `server:c[${from}]`, changes: { Visible: false } },
  { type: 'PropertyChanged', formId: 'W1', controlPath: `server:c[${from}]/c[0]`, changes: { Visible: false } },
  { type: 'PropertyChanged', formId: 'W1', controlPath: `server:c[${to}]`, changes: { Visible: true } },
  { type: 'PropertyChanged', formId: 'W1', controlPath: `server:c[${to}]/c[0]`, changes: { Visible: true } },
] as BCEvent[];
const failedNext: BCEvent[] = [
  { type: 'DialogOpened', formId: 'E1', controlTree: { MappingHint: 'ErrorDialog', Message: 'You must select a bank system before you can continue.' } },
] as BCEvent[];

async function openWizard(answers: BCEvent[][]) {
  const repo = new PageContextRepository();
  const invoke = vi.fn(async (interaction: { type: string }) =>
    ok(interaction.type === 'OpenForm'
      ? [{ type: 'DialogOpened', formId: 'W1', controlTree: WIZARD }] as BCEvent[]
      : answers.shift() ?? []));
  const session = { invoke } as never;
  const opened = await new PageService(session, repo, logger).openPage('50993');
  if (!opened.ok) throw new Error(opened.error.message);
  const pcId = opened.value.pageContextId;
  const fields = () => buildSection(repo.get(pcId)!, 'header')!.fields!.map(f => `${f.name}${f.editable ? '(e)' : ''}`);
  return { pcId, fields, actions: new ActionService(session, repo, logger) };
}

describe('wizard step visibility follows BC, not a step counter', () => {
  it('stays on the shown step after a Next that BC refused', async () => {
    const w = await openWizard([show(0, 1), show(1, 2), failedNext]);
    expect(w.fields()).toEqual(['Intro']);
    await w.actions.executeWizardNav(w.pcId, 'next');
    expect(w.fields()).toEqual(['Account']);
    await w.actions.executeWizardNav(w.pcId, 'next');
    expect(w.fields()).toEqual(['Bank System(e)']);
    await w.actions.executeWizardNav(w.pcId, 'next'); // BC answers with an error dialog only
    expect(w.fields()).toEqual(['Bank System(e)']);
  });

  it('shows the step the AL chose when Next skips one', async () => {
    const w = await openWizard([show(0, 2)]);
    await w.actions.executeWizardNav(w.pcId, 'next');
    expect(w.fields()).toEqual(['Bank System(e)']);
  });
});
