const CHUNK_RELOAD_STORAGE_KEY = 'crazy_chunk_reload_at';
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_PATTERNS = [
  /Loading chunk [\w/-]+ failed/i,
  /Loading CSS chunk [\w/-]+ failed/i,
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
];

/**
 * Returns true when an error represents a failed or timed-out JS/CSS chunk load.
 */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;

  if (typeof error === 'object') {
    const maybeError = error as { name?: unknown; message?: unknown };
    if (maybeError.name === 'ChunkLoadError') {
      return true;
    }
    if (typeof maybeError.message === 'string') {
      return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(maybeError.message as string));
    }
  }

  if (typeof error === 'string') {
    return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(error));
  }

  return false;
}

/**
 * Triggers a single guarded page reload to recover from stale or timed-out chunks.
 * Returns true if a reload was initiated, or false if skipped due to cooldown.
 */
export function attemptChunkReload(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof window !== 'undefined'
    ? window.sessionStorage
    : null,
  reload: () => void = () => window.location.reload(),
  now: number = Date.now(),
): boolean {
  try {
    if (storage) {
      const lastReloadRaw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
      const lastReloadAt = lastReloadRaw ? Number(lastReloadRaw) : 0;
      if (Number.isFinite(lastReloadAt) && now - lastReloadAt < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }
      storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    }
  } catch {
    // Ignore storage access errors (e.g. private browsing restrictions)
  }

  reload();
  return true;
}
