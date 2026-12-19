/** `\`, `%` and `_` escaped, so ILIKE takes them literally. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** An ILIKE pattern matching `s` anywhere, wildcards taken literally. */
export const likeText = (s: string) => `%${escapeLike(s)}%`;

/** An ILIKE pattern matching exactly `s` (case ignored), wildcards taken literally. */
export const likeExact = (s: string) => escapeLike(s);
