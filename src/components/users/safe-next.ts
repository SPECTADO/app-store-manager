/** Same-origin relative path only: starts with one '/', no scheme-relative '//' or backslash tricks. */
export function safeNextPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\u0000-\u001f]/.test(raw)) return '/';
  return raw;
}
