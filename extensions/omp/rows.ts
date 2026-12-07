/** Rows OMP draws as they are, since OMP 19 hands extensions no `Text` to wrap them. */

const ESCAPE = String.fromCodePoint(0x1b);
const RESET = `${ESCAPE}[0m`;
/** Splits a painted line into text and the color sequences between it. */
const SGR = new RegExp(`(${ESCAPE}\\[[\\d;:]*m)`, "u");
/** Code points a terminal draws two cells wide, the table `@agntn/tools` 0.4.2 counts with. */
const WIDE =
  /^(?:\p{Extended_Pictographic}|[\u1100-\u115F\u231A\u231B\u2329\u232A\u2630-\u2637\u268A-\u268F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DFF\u4E00-\u9FFF\uA000-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18DFF}\u{1AFF0}-\u{1B2FF}\u{1D15E}-\u{1D164}\u{1D1BB}-\u{1D1C0}\u{1D300}-\u{1D376}\u{1F000}-\u{1FAFF}\u{20000}-\u{3FFFD}])$/u;
/** Marks that sit on the character before them. */
const ZERO_WIDTH = /^[\p{Mn}\p{Me}]$/u;
/** Emoji drawn two cells wide whatever their code points add up to, as `1️⃣`. */
const EMOJI = /^\p{RGI_Emoji}$/v;

let graphemes: Intl.Segmenter | undefined;

/**
 * @param carry - Color sequences since the last reset, closed ones included.
 * @param sequence - The next one in the line.
 * @returns {string} What a new row has to reopen.
 */
function carried(carry: string, sequence: string): string {
  return sequence === RESET || sequence === `${ESCAPE}[m` ? "" : carry + sequence;
}

/**
 * Counts no fewer cells than the terminal draws, so a row never spills past `width`.
 *
 * @param grapheme - One character as a terminal draws it.
 * @returns {number} The cells it takes.
 */
function cells(grapheme: string): number {
  let size = 0;
  for (const point of grapheme.normalize("NFC")) {
    if (WIDE.test(point)) size += 2;
    else if (!ZERO_WIDTH.test(point)) size += 1;
  }
  return Math.max(EMOJI.test(grapheme) ? 2 : 1, size);
}

/**
 * @param grapheme - One character as a terminal draws it.
 * @param width - Cells per row.
 * @returns {{ segment: string; size: number }} It, or `…` when it's wider than the row.
 */
function fitted(grapheme: string, width: number): { segment: string; size: number } {
  const size = cells(grapheme);
  return size > width ? { segment: "…", size: 1 } : { segment: grapheme, size };
}

/**
 * Cuts one painted line into rows, reopening its colors on each new row.
 *
 * @param line - Line without line breaks.
 * @param width - Cells per row.
 * @returns {string[]} The rows, at least one.
 */
function wrapLine(line: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  let used = 0;
  let carry = "";
  graphemes ??= new Intl.Segmenter();
  for (const [index, part] of line.split(SGR).entries()) {
    if (index % 2 === 1) {
      row += part;
      carry = carried(carry, part);
      continue;
    }
    for (const cut of graphemes.segment(part)) {
      const { segment, size } = fitted(cut.segment, width);
      if (used > 0 && used + size > width) {
        rows.push(carry ? row + RESET : row);
        row = carry;
        used = 0;
      }
      row += segment;
      used += size;
    }
  }
  rows.push(row);
  return rows;
}

/**
 * @param text - Painted text, lines split by `\n`.
 * @returns {{ render(width: number): readonly string[] }} Rows wrapped once per width.
 */
export function terminalRows(text: string): { render(width: number): readonly string[] } {
  const lines = text.split("\n");
  let drawn = { width: Number.NaN, rows: [] as readonly string[] };
  return {
    render(width) {
      if (drawn.width !== width) {
        drawn = { width, rows: lines.flatMap((line) => wrapLine(line, Math.max(1, width))) };
      }
      return drawn.rows;
    },
  };
}
