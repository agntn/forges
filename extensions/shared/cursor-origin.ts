export const ORIGIN_API = "https://api.cursor.com";

export function isCursorOriginBaseURL(value: string): boolean {
  const root = value.toLowerCase();
  return root === ORIGIN_API || root === `${ORIGIN_API}/`;
}
