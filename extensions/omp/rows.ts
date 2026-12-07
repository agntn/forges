/** Rows OMP draws as they are, since OMP 19 hands extensions no `Text` to wrap them. */

const ESCAPE = String.fromCodePoint(0x1b);
const RESET = `${ESCAPE}[0m`;
/** Splits a painted line into text and the color sequences between it. */
const SGR = new RegExp(`(${ESCAPE}\\[[\\d;:]*m)`, "u");
/** Emoji, flags and the East Asian wide blocks, which a terminal draws two cells wide. */
const TWO_CELLS =
  /\p{Emoji_Presentation}|\p{Regional_Indicator}|\p{Extended_Pictographic}\uFE0F|[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;

let graphemes: Intl.Segmenter | undefined;

/**
 * @param carry - Color sequences in force.
 * @param sequence - The next one in the line.
 * @returns {string} What a new row has to reopen.
 */
function carried(carry: string, sequence: string): string {
  return sequence === RESET || sequence === `${ESCAPE}[m` ? "" : carry + sequence;
}

/**
 * @param grapheme - One character as a terminal draws it.
 * @param width - Cells per row.
 * @returns {{ segment: string; size: number }} It, or `…` when it's wider than the row.
 */
function fitted(grapheme: string, width: number): { segment: string; size: number } {
  const size = TWO_CELLS.test(grapheme) ? 2 : 1;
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
