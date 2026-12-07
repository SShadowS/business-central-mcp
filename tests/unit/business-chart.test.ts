// tests/unit/business-chart.test.ts
//
// BusinessChart's data call. Live Cronus29 (2026-12-07): raising AddInReady on the "Business
// Performance" part of Role Center 9022 made AL call Update(<JSON>) (4.8 KB), mostly resource
// strings and a .NET DataColumn dump repeating the table. Type names from BusinessChartAddIn.js.
import { describe, it, expect } from 'vitest';
import { decodeAddInCall } from '../../src/protocol/business-chart.js';

const rows = [
  { 'Sales (LCY)': 1752004.7, 'Customer Name': '10000 - Customer Card' },
  { 'Sales (LCY)': 1542301.0, 'Customer Name': '30000 - Lauritzen Kontormøbler A/S' },
];
const update = {
  Resources: { MonthNames: ['January'], NoDataAvailable: 'There is nothing to show in this view.', Accessibility: {} },
  DataTable: rows,
  XDimension: 'Customer Name',
  ZDimension: null,
  ShowChartCondensed: false,
  YAxisMinimum: 'NaN',
  YAxisMaximum: 'NaN',
  XDimensionColumn: { Caption: 'Customer Name', ColumnName: 'Customer Name', Table: rows, DataType: 'System.String, …' },
  ZDimensionColumn: null,
  Measures: ['Sales (LCY)'],
  MeasureTypes: { 'Sales (LCY)': 18 },
  DefaultType: 10,
};

describe('decodeAddInCall', () => {
  it('turns BusinessChart Update into the chart: x, measures with type names, rows', () => {
    expect(decodeAddInCall('BusinessChart', { method: 'Update', args: [update] })).toEqual({
      method: 'Update',
      args: [{ x: 'Customer Name', measures: [{ name: 'Sales (LCY)', type: 'Doughnut' }], rows }],
    });
  });

  it('keeps a z dimension, a y-axis range, the default type and an unknown type number', () => {
    const z = { ...update, ZDimension: 'Year', YAxisMinimum: 0, YAxisMaximum: 100, Measures: ['A', 'B'], MeasureTypes: { B: 99 } };
    expect(decodeAddInCall('BusinessChart', { method: 'Update', args: [z] }).args[0]).toEqual({
      x: 'Customer Name', z: 'Year', yAxis: { min: 0, max: 100 },
      measures: [{ name: 'A', type: 'Column' }, { name: 'B', type: 99 }], rows,
    });
  });

  it('leaves other add-ins and other calls as they are', () => {
    const call = { method: 'Update', args: [update] };
    expect(decodeAddInCall('CDOa46Editor', call)).toBe(call);
    const other = { method: 'SetSettings', args: [{ a: 1 }] };
    expect(decodeAddInCall('BusinessChart', other)).toBe(other);
  });
});
