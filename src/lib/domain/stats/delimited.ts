/**
 * Delimited text (TSV / CSV) for report files (docs/design/stats.md §4). Pure, hand-written RFC 4180: quoted
 * fields with "" escapes, delimiters and newlines inside quotes, CRLF or LF, an optional trailing newline. The
 * delimiter is sniffed on the header line (tab first, else comma), never taken from a file extension. Columns are
 * found by name (Apple: "Rely on column names"; values are not case sensitive).
 */

export interface Table {
  header: string[];
  rows: string[][];
  delimiter: '\t' | ',';
}

function sniffDelimiter(text: string): '\t' | ',' {
  const nl = text.search(/\r?\n/);
  const headerLine = nl === -1 ? text : text.slice(0, nl);
  return headerLine.includes('\t') ? '\t' : ',';
}

/** Parses the whole text; the first record is the header. Blank lines are skipped. A leading BOM is ignored. */
export function parseDelimited(text: string): Table {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delimiter = sniffDelimiter(src);
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endField = () => {
    record.push(field);
    field = '';
  };
  const endRecord = () => {
    endField();
    if (!(record.length === 1 && record[0] === '')) records.push(record);
    record = [];
  };
  while (i < src.length) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field === '') {
      quoted = true;
      i += 1;
    } else if (ch === delimiter) {
      endField();
      i += 1;
    } else if (ch === '\r' && src[i + 1] === '\n') {
      endRecord();
      i += 2;
    } else if (ch === '\n' || ch === '\r') {
      endRecord();
      i += 1;
    } else {
      field += ch;
      i += 1;
    }
  }
  if (field !== '' || record.length > 0) endRecord();
  const [header = [], ...rows] = records;
  return { header, rows, delimiter };
}

const norm = (s: string) => s.trim().toLowerCase();

/** Index of the column named `name` (case-insensitive, trimmed); −1 if absent. */
export function columnIndex(t: Table, name: string): number {
  const wanted = norm(name);
  return t.header.findIndex((h) => norm(h) === wanted);
}

/** The column names of `names` that `t` lacks (for `{ error: 'format', missing }`). */
export function missingColumns(t: Table, names: readonly string[]): string[] {
  return names.filter((n) => columnIndex(t, n) === -1);
}

/** Strict integer cell: '' / undefined → null; '1,234', '1.5', '12abc' → null (no locale guessing). Trims spaces. */
export function toInt(cell: string | undefined): number | null {
  if (cell === undefined) return null;
  const s = cell.trim();
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}
