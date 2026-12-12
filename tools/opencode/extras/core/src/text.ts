// Text in terminal cells, shared by the sections that fit text to the sidebar's width.

/** The terminal cells a string takes: a wide character such as an emoji takes two. */
export const cells = (s: string) => Bun.stringWidth(s);

/** Cuts a string to `max` cells, ending it with an ellipsis when cut. */
export const shorten = (s: string, max: number) => {
  if (max <= 0) {
    return '';
  }
  if (cells(s) <= max) {
    return s;
  }
  let out = '';
  for (const ch of s) {
    if (cells(out + ch) > max - 1) {
      break;
    }
    out += ch;
  }
  return `${out}…`;
};
