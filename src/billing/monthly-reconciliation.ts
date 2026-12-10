/** Enumerate closed monthly gaps inclusively, without charging existing invoices again. */
export function missingMonthlyPeriods(first: string, last: string, existing: ReadonlySet<string>): string[] {
  const valid = /^\d{4}-(0[1-9]|1[0-2])$/;
  if (!valid.test(first) || !valid.test(last) || first > last) return [];
  const [year, month] = first.split('-').map(Number);
  const [endYear, endMonth] = last.split('-').map(Number);
  const result: string[] = [];
  for (let index = year * 12 + month - 1; index <= endYear * 12 + endMonth - 1; index++) {
    const period = `${String(Math.floor(index / 12)).padStart(4, '0')}-${String(index % 12 + 1).padStart(2, '0')}`;
    if (!existing.has(period)) result.push(period);
  }
  return result;
}
