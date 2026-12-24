import { describe, expect, it } from 'vitest';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { FormProjection, type FormState } from '../../src/protocol/form-state.js';
import { actions } from '../../src/protocol/form-views.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import { allMessages, collectMessages } from '../../src/protocol/mutation-result.js';

// AL Notification.Send. Wire shapes captured live on cronus28 (fixture page 50974): a ChildInserted
// or ChildRemoved on the root form with PropertyName "Notifications", also for a part's notification.
const nlc = (Caption: string, ...buttons: string[]) => ({
  t: 'nlc', Caption, StringValue: '', Name: 'x', NotificationId: '5d0c6a10-0000-4000-8000-000000000002',
  Actions: [
    { t: 'ac', Caption: 'Dismiss', Name: 'NotificationDismiss', Importance: 2, SystemAction: 360, Action: { t: 'clact' } },
    ...buttons.map((b, i) => ({ t: 'ac', Caption: b, Name: `NotificationAction${i + 1}`, Importance: 2, Action: { t: 'clact' } })),
  ],
});
const ref = { controlPath: 'server:', formId: 'F' };
const inserted = (Index: number, control: object) => ({ t: 'ChildInserted', ControlReference: ref, PropertyName: 'Notifications', ControlInserted: control, Index, DataRowUpdatedChanges: [] });
const removed = (Index: number) => ({ t: 'ChildRemoved', ControlReference: ref, PropertyName: 'Notifications', Index });
const decode = (...changes: object[]) => new EventDecoder().decode([{ handlerType: 'DN.LogicalClientChangeHandler', parameters: ['F', changes] }]);

const form = (extra: object = {}): FormState => ({
  ...new FormProjection().createInitial('F'),
  root: buildFormTree({ t: 'lf', ServerId: 'F', PageType: 0, Children: [{ t: 'ac', Caption: 'Run' }], ...extra }),
});
const apply = (state: FormState, ...changes: object[]) => decode(...changes).reduce((s, e) => new FormProjection().apply(s, e), state);
const buttons = (s: FormState) => actions(s.root).map(a => [a.properties.caption, a.controlPath]);

describe('notifications', () => {
  it('are messages of type Notification, with the buttons the caller can press', () => {
    const events = decode(inserted(0, nlc('Credit limit exceeded.', 'Show details')), inserted(1, nlc('Plain.')));
    const expected = [
      { text: 'Credit limit exceeded.', type: 'Notification', actions: ['Show details'] },
      { text: 'Plain.', type: 'Notification' },
    ];
    expect(collectMessages(events)).toEqual(expected);
    expect(allMessages(events)).toEqual(expected);
  });

  it('that come inside an opened form are reported too, and keep their buttons', () => {
    const tree = { t: 'lf', ServerId: 'F', PageType: 0, Children: [{ t: 'ac', Caption: 'Run' }], Notifications: [nlc('On open.', 'Do it')] };
    const events = new EventDecoder().decode([{ handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: ['FormToShow', tree] }]);
    expect(collectMessages(events)).toEqual([{ text: 'On open.', type: 'Notification', actions: ['Do it'] }]);
    expect(buttons(form({ Notifications: tree.Notifications }))).toEqual([['Run', 'server:c[0]'], ['Do it', 'server:n[0]/a[1]']]);
  });

  it('are no message when BC takes one away', () => {
    expect(collectMessages(decode(removed(0)))).toEqual([]);
  });

  it('follow BC\'s index, so a button is pressed on the right one', () => {
    let s = apply(form(), inserted(0, nlc('A', 'a')), inserted(1, nlc('B', 'b')));
    expect(buttons(s)).toEqual([['Run', 'server:c[0]'], ['a', 'server:n[0]/a[1]'], ['b', 'server:n[1]/a[1]']]);
    s = apply(s, removed(0));
    expect(buttons(s)).toEqual([['Run', 'server:c[0]'], ['b', 'server:n[0]/a[1]']]);
    s = apply(s, inserted(0, nlc('C', 'c')));
    expect(buttons(s)).toEqual([['Run', 'server:c[0]'], ['c', 'server:n[0]/a[1]'], ['b', 'server:n[1]/a[1]']]);
  });

  it('leave the form alone when the change is for its children', () => {
    const s = form();
    expect(apply(s, { ...inserted(0, nlc('A', 'a')), PropertyName: 'Children' })).toBe(s);
  });
});
