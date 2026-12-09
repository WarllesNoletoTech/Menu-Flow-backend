/** Conservative ESC/POS Font A geometry at 203 dpi (12 dots per column). */
export const thermalColumns = (paper: number) => paper === 58 ? 30 : 46;
export function safePrintText(value: unknown): string {
  return String(value ?? '').normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\u00a0/g, ' ');
}
export function wrapPrintText(value: unknown, columns: number): string[] {
  const words = safePrintText(value).trim().split(/\s+/u).filter(Boolean);
  const result: string[] = []; let line = '';
  for (const word of words) {
    let chars = Array.from(word);
    if (line && Array.from(line).length + 1 + chars.length <= columns) { line += ' ' + word; continue; }
    if (line) { result.push(line); line = ''; }
    while (chars.length > columns) result.push(chars.splice(0, columns).join(''));
    line = chars.join('');
  }
  if (line) result.push(line);
  return result.length ? result : [''];
}
export function fitPrintContent(content: string, paper: number): string {
  const width = thermalColumns(paper);
  return content.replace(/\r\n?/g, '\n').split('\n').flatMap(raw => {
    const line = safePrintText(raw);
    return Array.from(line).length <= width ? [line] : wrapPrintText(line, width);
  }).join('\n');
}
