import { copy } from "./copy";
import { isDetailDateKey, sortDetailRows } from "./detail-sort";

export const DAILY_SORT_COLUMNS = [
  {
    key: "day",
    get label() { return copy("daily.sort.date.label"); },
    get title() { return copy("daily.sort.date.title"); },
  },
  {
    key: "total_tokens",
    get label() { return copy("daily.sort.total.label"); },
    get title() { return copy("daily.sort.total.title"); },
  },
  {
    key: "input_tokens",
    get label() { return copy("daily.sort.input.label"); },
    get title() { return copy("daily.sort.input.title"); },
  },
  {
    key: "output_tokens",
    get label() { return copy("daily.sort.output.label"); },
    get title() { return copy("daily.sort.output.title"); },
  },
  {
    key: "cached_input_tokens",
    get label() { return copy("daily.sort.cached.label"); },
    get title() { return copy("daily.sort.cached.title"); },
  },
  {
    key: "reasoning_output_tokens",
    get label() { return copy("daily.sort.reasoning.label"); },
    get title() { return copy("daily.sort.reasoning.title"); },
  },
];

type AnyRecord = Record<string, any>;

export function getDetailsSortColumns(dateKey: any) {
  const key = isDetailDateKey(dateKey) ? dateKey : "day";
  return DAILY_SORT_COLUMNS.map((col, index) => (index === 0 ? { ...col, key } : col));
}

export function sortDailyRows(rows: any, { key, dir }: AnyRecord) {
  return sortDetailRows(rows, { key, dir });
}
