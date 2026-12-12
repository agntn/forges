/** The Origin web host and the two spellings of its API base. */
export function isCursorOriginBaseURL(value: string): boolean {
  return /^https:\/\/(?:api\.cursor\.com(?:\/v1\/origin)?|origin\.cursor\.com)\/?$/i.test(value);
}
