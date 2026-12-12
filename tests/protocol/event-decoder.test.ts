import { describe, it, expect } from 'vitest';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { HANDLER_TYPES } from '../../src/protocol/handler-types.js';

describe('EventDecoder', () => {
  const decoder = new EventDecoder();

  it('decodes DataRefreshChange from LogicalClientChangeHandler', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['formId123', [{
        t: 'DataRefreshChange',
        ControlReference: { controlPath: 'server:c[1]' },
        HasSortingChanged: false,
        CurrentRowOnly: false,
        RowChanges: [
          { t: 'DataRowInserted', DataRowInserted: [0, { cells: { 'No.': '10000' } }] },
        ],
      }]],
    }];
    const events = decoder.decode(handlers);
    const dataLoaded = events.find(e => e.type === 'DataLoaded');
    expect(dataLoaded).toBeDefined();
    expect(dataLoaded!.formId).toBe('formId123');
    if (dataLoaded?.type === 'DataLoaded') {
      expect(dataLoaded.currentRowOnly).toBe(false);
      expect(dataLoaded.rows.length).toBe(1);
    }
  });

  it('decodes ChildInserted into ControlInserted (filter line from Filter(AddLine), live BC 23.3 shape)', () => {
    const line = { t: 'flc', Caption: 'Show results:', Children: [{ t: 'sec', StringValue: 'No.' }, { t: 'fvc', Caption: 'No.', StringValue: '' }] };
    const events = decoder.decode([{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['3F6', [{
        t: 'ChildInserted', ControlReference: { controlPath: 'server:c[2]', formId: '3F6' },
        PropertyName: 'Children', ControlInserted: line, Index: 2, DataRowUpdatedChanges: [],
      }]],
    }]);
    expect(events).toEqual([{ type: 'ControlInserted', formId: '3F6', controlPath: 'server:c[2]', index: 2, control: line, refFormId: '3F6' }]);
  });

  it('decodes ChildRemoved into ControlRemoved (decompiled LogicalChangeSetSerializer shape)', () => {
    const events = decoder.decode([{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['3F6', [{ t: 'ChildRemoved', ControlReference: { controlPath: 'server:c[1]', formId: '3F6' }, PropertyName: 'Children', Index: 0 }]],
    }]);
    expect(events).toEqual([{ type: 'ControlRemoved', formId: '3F6', controlPath: 'server:c[1]', index: 0, refFormId: '3F6' }]);
  });

  it('decodes a top-level DataRowInserted into a RowDelta insert', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['f1', [
        { t: 'DataRowInserted', ControlReference: { controlPath: 'server:c[1]' }, DataRowInserted: [2, { bookmark: 'bmX', cells: { 'No.': '99' } }] },
      ]],
    }];
    const rd = decoder.decode(handlers).find(e => e.type === 'RowDelta');
    expect(rd).toBeDefined();
    if (rd?.type === 'RowDelta') {
      expect(rd.op).toBe('insert');
      expect(rd.controlPath).toBe('server:c[1]');
      expect(rd.bookmark).toBe('bmX');
      expect(rd.index).toBe(2);
      expect(rd.cells!['No.']).toBe('99');
    }
  });

  it('decodes a top-level DataRowUpdated into a RowDelta update', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['f1', [
        { t: 'DataRowUpdated', ControlReference: { controlPath: 'server:c[1]' }, DataRowUpdated: [0, { bookmark: 'bmU', cells: { 'No.': '5' } }] },
      ]],
    }];
    const rd = decoder.decode(handlers).find(e => e.type === 'RowDelta');
    expect(rd?.type).toBe('RowDelta');
    if (rd?.type === 'RowDelta') expect(rd.op).toBe('update');
  });

  it('decodes a top-level DataRowRemoved into a RowDelta remove (by bookmark)', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['f1', [
        { t: 'DataRowRemoved', ControlReference: { controlPath: 'server:c[1]' }, Bookmark: 'bmGone' },
      ]],
    }];
    const rd = decoder.decode(handlers).find(e => e.type === 'RowDelta');
    expect(rd?.type).toBe('RowDelta');
    if (rd?.type === 'RowDelta') {
      expect(rd.op).toBe('remove');
      expect(rd.bookmark).toBe('bmGone');
    }
  });

  it('ignores DataRowPropertyChange (row-level Selected/Expanded/Draft, not a cell)', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['f1', [
        { t: 'DataRowPropertyChange', ControlReference: { controlPath: 'server:c[1]' }, PropertyName: 'Selected', PropertyValue: true, Index: 0 },
      ]],
    }];
    const events = decoder.decode(handlers);
    expect(events.find(e => e.type === 'RowDelta')).toBeUndefined();
    expect(events.length).toBe(0);
  });

  it('normalizes a lowercase MessageToShow Type to the canonical union', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['MessageToShow', { Text: 'boom', Type: 'error' }],
    }];
    const msg = decoder.decode(handlers).find(e => e.type === 'MessageToShow');
    expect(msg?.type === 'MessageToShow' && msg.messageType).toBe('Error');
  });

  it('decodes PropertyChanges', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['formId456', [{
        t: 'PropertyChanges',
        ControlReference: { controlPath: 'server:c[2]/c[0]/c[3]' },
        Changes: { StringValue: 'Hello', Editable: true },
      }]],
    }];
    const events = decoder.decode(handlers);
    const propChanged = events.find(e => e.type === 'PropertyChanged');
    expect(propChanged).toBeDefined();
    if (propChanged?.type === 'PropertyChanged') {
      expect(propChanged.formId).toBe('formId456');
      expect(propChanged.controlPath).toBe('server:c[2]/c[0]/c[3]');
      expect(propChanged.changes['StringValue']).toBe('Hello');
    }
  });

  it('decodes CallbackResponseProperties', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.CallbackResponseProperties,
      parameters: [{
        SequenceNumber: 42,
        CompletedInteractions: [{ InvocationId: 'cb-001', Duration: 150 }],
      }],
    }];
    const events = decoder.decode(handlers);
    const completed = events.find(e => e.type === 'InvokeCompleted');
    expect(completed).toBeDefined();
    if (completed?.type === 'InvokeCompleted') {
      expect(completed.sequenceNumber).toBe(42);
      expect(completed.completedInteractions[0]!.invocationId).toBe('cb-001');
    }
  });

  it('decodes FormToShow event', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['FormToShow', { formId: 'newForm789', ParentForm: 'parentForm123', IsReload: false }, {}],
    }];
    const events = decoder.decode(handlers);
    const formCreated = events.find(e => e.type === 'FormCreated');
    expect(formCreated).toBeDefined();
    if (formCreated?.type === 'FormCreated') {
      expect(formCreated.formId).toBe('newForm789');
      expect(formCreated.parentFormId).toBe('parentForm123');
    }
  });

  it('decodes DialogToShow event', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['DialogToShow', { formId: 'dialog001', OwnerForm: 'owner123' }, {}],
    }];
    const events = decoder.decode(handlers);
    const dialogOpened = events.find(e => e.type === 'DialogOpened');
    expect(dialogOpened).toBeDefined();
    if (dialogOpened?.type === 'DialogOpened') {
      expect(dialogOpened.ownerFormId).toBe('owner123');
    }
  });

  // Shape from decompiled LogicalChangeSetSerializer.Write(LogicalControlDataRowBookmarkChange):
  // ControlReference, Value (new key), PreviousValue (old key); no Bookmark property.
  it('decodes a row re-key (DataRowBookmarkChange: Value / PreviousValue)', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['formId999', [{
        t: 'DataRowBookmarkChange', // the web client receives the long type name
        ControlReference: { controlPath: 'server:c[1]', formId: 'part1' },
        Value: '1D_JAAAAACLAQAAAAJ7BjEAMAAxADAAMAA5',
        PreviousValue: 'DraftRecord3',
      }]],
    }];
    const events = decoder.decode(handlers);
    expect(events.find(e => e.type === 'BookmarkChanged')).toEqual({
      type: 'BookmarkChanged', formId: 'formId999', controlPath: 'server:c[1]',
      bookmark: '1D_JAAAAACLAQAAAAJ7BjEAMAAxADAAMAA5', previousBookmark: 'DraftRecord3', refFormId: 'part1',
    });
  });

  it('drops a DataRowBookmarkChange without Value/PreviousValue instead of inventing an empty key', () => {
    const events = decoder.decode([{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['f', [{ t: 'DataRowBookmarkChange', ControlReference: { controlPath: 'server:c[1]' }, Bookmark: 'x' }]],
    }]);
    expect(events.some(e => e.type === 'BookmarkChanged')).toBe(false);
  });

  it('drops a re-key whose Value equals PreviousValue', () => {
    const events = decoder.decode([{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['f', [{ t: 'DataRowBookmarkChange', ControlReference: { controlPath: 'server:c[1]' }, Value: 'K', PreviousValue: 'K' }]],
    }]);
    expect(events.some(e => e.type === 'BookmarkChanged')).toBe(false);
  });

  it('keeps the row bookmark a PropertyChanges change names (captured: error-messages-page-2026-11-02)', () => {
    const events = decoder.decode([{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['BF', [{ t: 'PropertyChanges', ControlReference: { controlPath: 'server:c[2]/cr', formId: 'BF' }, Bookmark: 'C_vAIAAACHBQ', Changes: { Selected: true } }]],
    }]);
    expect(events[0]).toMatchObject({ type: 'PropertyChanged', controlPath: 'server:c[2]/cr', rowBookmark: 'C_vAIAAACHBQ', changes: { Selected: true } });
  });

  it('handles abbreviated change types (drch)', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['formId', [{
        t: 'drch',
        ControlReference: { controlPath: 'server:c[1]' },
        CurrentRowOnly: false,
        RowChanges: [],
      }]],
    }];
    const events = decoder.decode(handlers);
    expect(events.find(e => e.type === 'DataLoaded')).toBeDefined();
  });

  it('handles abbreviated PropertyChanges (lcpchs)', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['formId', [{
        t: 'lcpchs',
        ControlReference: { controlPath: 'c[0]' },
        Changes: { Caption: 'Test' },
      }]],
    }];
    const events = decoder.decode(handlers);
    expect(events.find(e => e.type === 'PropertyChanged')).toBeDefined();
  });

  it('skips unknown handler types', () => {
    const handlers = [{ handlerType: 'DN.UnknownHandler', parameters: [] }];
    expect(decoder.decode(handlers)).toEqual([]);
  });

  it('handles single PropertyChange (lcpch)', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['formId', [{
        t: 'lcpch',
        ControlReference: { controlPath: 'c[0]' },
        PropertyName: 'Visible',
        PropertyValue: false,
      }]],
    }];
    const events = decoder.decode(handlers);
    const prop = events.find(e => e.type === 'PropertyChanged');
    expect(prop).toBeDefined();
    if (prop?.type === 'PropertyChanged') expect(prop.changes['Visible']).toBe(false);
  });

  it('keeps ControlReference.formId as refFormId (hosted part State on its host, live wire shape)', () => {
    // cronus29 Customer Card 21: root change set 61A carries factbox 60F's own
    // State as a lone lcpch on server: with ControlReference.formId = 60F.
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['61A', [
        { t: 'lcpch', ControlReference: { controlPath: 'server:', formId: '60F' }, PropertyName: 'State', PropertyValue: 0 },
        { t: 'lcpch', ControlReference: { controlPath: 'server:', formId: '61A' }, PropertyName: 'State', PropertyValue: 0 },
      ]],
    }];
    expect(decoder.decode(handlers)).toEqual([
      { type: 'PropertyChanged', formId: '61A', controlPath: 'server:', changes: { State: 0 }, refFormId: '60F' },
      { type: 'PropertyChanged', formId: '61A', controlPath: 'server:', changes: { State: 0 }, refFormId: '61A' },
    ]);
  });

  it('keeps ControlReference.formId as refFormId on a hosted part\'s rows', () => {
    // cronus28 Bank Account Card 370: two ListPart FactBoxes' rows on the host's change set,
    // both at the part-relative `server:c[0]`; only ControlReference.formId tells them apart.
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientChange,
      parameters: ['63', [
        { t: 'drch', ControlReference: { controlPath: 'server:c[0]', formId: '61' }, RowChanges: [] },
        { t: 'DataRowRemoved', ControlReference: { controlPath: 'server:c[0]', formId: '62' }, Bookmark: 'bm1' },
      ]],
    }];
    expect(decoder.decode(handlers)).toEqual([
      { type: 'DataLoaded', formId: '63', controlPath: 'server:c[0]', currentRowOnly: false, rows: [], refFormId: '61' },
      { type: 'RowDelta', formId: '63', controlPath: 'server:c[0]', op: 'remove', bookmark: 'bm1', refFormId: '62' },
    ]);
  });

  it('does not decode ClosePendingForm (ghost-form cache key) as a form close', () => {
    // CallbackHandler sends ClosePendingForm { FormCacheKey } for an unshown
    // pending ghost form; a real close is PropertyChanged State=0 (BCSession).
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['ClosePendingForm', { FormCacheKey: 'cacheKey123' }, {}],
    }];
    expect(decoder.decode(handlers).some(e => e.type === 'FormClosed')).toBe(false);
  });

  it('decodes MessageToShow with full payload', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['MessageToShow', {
        Text: 'Caution: Your program license expires in 1 days.',
        Type: 'Warning',
        Actions: ['Ok'],
        DefaultAction: 'Ok',
        AutomationId: '00000000-0000-0000-0300-0000836bd2d2',
      }],
    }];
    const events = decoder.decode(handlers);
    const msg = events.find(e => e.type === 'MessageToShow');
    expect(msg).toBeDefined();
    if (msg?.type === 'MessageToShow') {
      expect(msg.formId).toBe('');
      expect(msg.text).toBe('Caution: Your program license expires in 1 days.');
      expect(msg.messageType).toBe('Warning');
      expect(msg.actions).toEqual(['Ok']);
      expect(msg.defaultAction).toBe('Ok');
      expect(msg.automationId).toBe('00000000-0000-0000-0300-0000836bd2d2');
    }
  });

  it('decodes MessageToShow applying defaults when optional fields are absent', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['MessageToShow', { Text: 'Something happened.' }],
    }];
    const events = decoder.decode(handlers);
    const msg = events.find(e => e.type === 'MessageToShow');
    expect(msg).toBeDefined();
    if (msg?.type === 'MessageToShow') {
      expect(msg.text).toBe('Something happened.');
      expect(msg.messageType).toBe('None');
      expect(msg.actions).toEqual(['Ok']);
      expect(msg.defaultAction).toBe('Ok');
      expect(msg.automationId).toBeUndefined();
    }
  });

  it('decodes UriToShow (style=1/Download) as FileDownloadReady event', () => {
    // Wire shape verified from live BC28 capture (2026-06-15): Trial Balance PDF.
    // ResponseManager.RegisterUriToShowEvents emits:
    //   params[0]="UriToShow", params[1]=relativeUrl, params[2]=style.ToString("D")
    const relativeUrl = 'DynamicFileHandler.axd?form=41D&sessionid=DEFAULT&type=File&fid=abc123&fname=Trial%20Balance.pdf';
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['UriToShow', relativeUrl, '1'],
    }];
    const events = decoder.decode(handlers);
    const ev = events.find(e => e.type === 'FileDownloadReady');
    expect(ev).toBeDefined();
    if (ev?.type === 'FileDownloadReady') {
      expect(ev.relativeUrl).toBe(relativeUrl);
      expect(ev.style).toBe('1');
      expect(ev.formId).toBe('');
    }
  });

  it('defaults UriToShow style to "1" when style param is absent', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['UriToShow', 'DynamicFileHandler.axd?fname=x.pdf'],
    }];
    const events = decoder.decode(handlers);
    const ev = events.find(e => e.type === 'FileDownloadReady');
    expect(ev).toBeDefined();
    if (ev?.type === 'FileDownloadReady') {
      expect(ev.style).toBe('1');
    }
  });

  it('does not emit FileDownloadReady when UriToShow has no URL', () => {
    const handlers = [{
      handlerType: HANDLER_TYPES.LogicalClientEventRaising,
      parameters: ['UriToShow'],
    }];
    const events = decoder.decode(handlers);
    expect(events.find(e => e.type === 'FileDownloadReady')).toBeUndefined();
  });
});
