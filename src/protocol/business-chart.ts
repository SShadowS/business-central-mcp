// src/protocol/business-chart.ts
//
// The one add-in whose data we reshape: Microsoft's BusinessChart (System Application, on every
// Role Center). AL sends it Update(<chart JSON>); live Cronus29 (2026-12-07) that JSON is 4.8 KB for
// five rows, mostly resource strings and `XDimensionColumn`, a .NET DataColumn dump that repeats the
// table. The rest is kept, the measure types named as BusinessChartAddIn.js names them.

/** `MeasureTypes` / `DefaultType` numbers, from the comments in BusinessChartAddIn.js (BC 29). */
const CHART_TYPES: Record<number, string> = {
  0: 'Point', 3: 'Line', 5: 'StepLine', 10: 'Column', 11: 'StackedColumn', 12: 'StackedColumn100',
  13: 'Area', 15: 'StackedArea', 16: 'StackedArea100', 17: 'Pie', 18: 'Doughnut', 25: 'Radar', 33: 'Funnel',
};

interface AddInCallView { readonly method: string; readonly args: readonly unknown[] }

/** A call as the caller reads it: BusinessChart's Update reshaped to its chart, anything else as is. */
export function decodeAddInCall<T extends AddInCallView>(addIn: string, call: T): T | AddInCallView {
  const d = call.args[0] as Record<string, unknown> | undefined;
  if (addIn !== 'BusinessChart' || call.method !== 'Update' || !d || typeof d !== 'object' || !Array.isArray(d.DataTable)) return call;
  const types = (d.MeasureTypes ?? {}) as Record<string, number>;
  const typeOf = (n: number | undefined) => (typeof n === 'number' ? CHART_TYPES[n] ?? n : undefined);
  const measures = Array.isArray(d.Measures) ? (d.Measures as string[]) : [];
  const min = d.YAxisMinimum, max = d.YAxisMaximum;
  return {
    method: call.method,
    args: [{
      x: d.XDimension,
      ...(d.ZDimension ? { z: d.ZDimension } : {}),
      ...(typeof min === 'number' && typeof max === 'number' ? { yAxis: { min, max } } : {}),
      measures: measures.map(name => ({ name, type: typeOf(types[name]) ?? typeOf(d.DefaultType as number) })),
      rows: d.DataTable,
    }],
  };
}
