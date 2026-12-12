export const ORIGIN_API = "https://api.cursor.com";

export function isCursorOriginBaseURL(value: string): boolean {
  return value === ORIGIN_API || value === `${ORIGIN_API}/`;
}
