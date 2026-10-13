/** Next.js instrumentation hook (sync.md §1): boots the platform once per server process. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const g = globalThis as { __smBooted?: boolean };
  if (g.__smBooted) return; // dev double-register / HMR guard
  g.__smBooted = true;
  try {
    const { boot } = await import('./lib/boot');
    await boot();
  } catch (e) {
    g.__smBooted = false;
    throw e; // fail fast: a server that cannot migrate or read its env must not start
  }
}
