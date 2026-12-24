import type { Plugin } from 'vite';

/** One song of the generated table: plain text and numbers. */
type Row = Record<string, string | number>;

/** A table of songs as text, a line per song and a block per field, which compresses far better than objects. */
export function packRows(rows: readonly Row[]): string {
  const fields = Object.keys(rows[0]!);
  return fields
    .map((f) =>
      [
        `${f}:${typeof rows[0]![f] === 'number' ? 'n' : 's'}`,
        ...rows.map((r) => String(r[f]).replaceAll(' | ', '|')),
      ].join('\n'),
    )
    .join('\f');
}

/** The way back, run once when the app starts. Kept free of anything outside it: its source is shipped. */
export function unpackRows(text: string): Row[] {
  const rows: Row[] = [];
  for (const block of text.split('\f')) {
    const [head = '', ...values] = block.split('\n');
    const [field = '', type] = head.split(':');
    values.forEach((v, i) => {
      (rows[i] ??= {})[field] = type === 'n' ? Number(v) : v.replaceAll('|', ' | ');
    });
  }
  return rows;
}

const HEAD = 'export const POP_DATA: readonly PopSong[] = ';

/**
 * Stores the big generated song table compactly in the build (about 6 KB less to download). The source
 * file stays readable, and the build stops if the table would not come back exactly as it was.
 */
export function packSongs(): Plugin {
  return {
    name: 'lineup-pack-songs',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/songs/pop-data.ts')) return null;
      const start = code.indexOf(HEAD);
      const end = code.lastIndexOf('];');
      if (start < 0 || end < 0) throw new Error('pop-data.ts is not laid out as expected');
      // the table is a literal in this repository's own generated file
      const rows = new Function(`return ${code.slice(start + HEAD.length, end + 1)}`)() as Row[];
      const text = packRows(rows);
      if (JSON.stringify(unpackRows(text)) !== JSON.stringify(rows))
        throw new Error('the song table does not survive packing');
      return {
        code: `const unpackRows = ${unpackRows.toString()};\nexport const POP_DATA = unpackRows(${JSON.stringify(text)});`,
        map: null,
      };
    },
  };
}
