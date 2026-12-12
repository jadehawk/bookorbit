import { lstat, readdir } from 'fs/promises';
import { isAbsolute, join, normalize, parse, relative, sep } from 'path';

// Concurrent imports often walk the same large library root. Reuse a completed
// listing only while the directory identity and modification times still match.
// Bound the cache to library roots, not every author/series/book directory.
const ROOT_CACHE_LIMIT = 8;
const ROOT_ENTRY_LIMIT = 50_000;
const ROOT_CACHE_TTL_MS = 30_000;
type RootListing = { version: string; expiresAt: number; entries: string[] };
const rootListings = new Map<string, RootListing>();
const pendingRootListings = new Map<string, Promise<string[]>>();

async function directoryVersion(path: string): Promise<string | null> {
  const info = await lstat(path);
  if (!info.isDirectory?.() || !Number.isFinite(info.mtimeMs) || !Number.isFinite(info.ctimeMs)) return null;
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
}

async function readLibraryRoot(path: string, segment: string): Promise<string[]> {
  const version = await directoryVersion(path).catch(() => null);
  if (version === null) return readdir(path);
  const cached = rootListings.get(path);
  // A newly created name may not be in a cached listing yet (especially on a
  // network filesystem with attribute caching). Never use a cached miss, or
  // an alias whose uniqueness/spelling might have changed.
  if (cached?.version === version && cached.expiresAt > Date.now() && cached.entries.includes(segment)) return cached.entries;
  rootListings.delete(path);

  // Share only reads of the same directory version. A failed listing is never cached.
  const key = JSON.stringify([path, version]);
  const pending = pendingRootListings.get(key);
  if (pending) return pending;
  const read = (async () => {
    const entries = await readdir(path);
    if (entries.length <= ROOT_ENTRY_LIMIT && (await directoryVersion(path).catch(() => null)) === version) {
      if (rootListings.size >= ROOT_CACHE_LIMIT) rootListings.delete(rootListings.keys().next().value!);
      rootListings.set(path, { version, expiresAt: Date.now() + ROOT_CACHE_TTL_MS, entries });
    }
    return entries;
  })();
  pendingRootListings.set(key, read);
  try {
    return await read;
  } finally {
    pendingRootListings.delete(key);
  }
}

function foldPathValue(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

function splitSegments(value: string): string[] {
  return value.split(sep).filter(Boolean);
}

function resolveWalkStart(normalizedPath: string, basePath: string | undefined): { start: string; segments: string[] } | null {
  if (basePath === undefined) {
    const { root } = parse(normalizedPath);
    if (!root) return null;
    return { start: root, segments: splitSegments(normalizedPath.slice(root.length)) };
  }

  const normalizedBase = normalize(basePath);
  const relativePath = relative(normalizedBase, normalizedPath);
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return null;

  return { start: normalizedBase, segments: splitSegments(relativePath) };
}

/**
 * Resolves the spelling a path is actually stored under, which can differ from the requested
 * spelling on case-insensitive or normalization-insensitive filesystems. Passing basePath keeps
 * the walk inside a known-good root instead of listing every directory up from the filesystem root.
 */
export async function resolveExistingPathSpelling(inputPath: string, basePath?: string): Promise<string | null> {
  const normalizedPath = normalize(inputPath);
  const walk = resolveWalkStart(normalizedPath, basePath);
  if (!walk) return null;

  try {
    await lstat(normalizedPath);
  } catch {
    return null;
  }

  let currentPath = walk.start;

  for (const segment of walk.segments) {
    let entries: string[];
    try {
      entries = basePath !== undefined && currentPath === walk.start ? await readLibraryRoot(currentPath, segment) : await readdir(currentPath);
    } catch {
      return null;
    }

    if (entries.includes(segment)) {
      currentPath = join(currentPath, segment);
      continue;
    }

    const foldedSegment = foldPathValue(segment);
    const matches = entries.filter((entry) => foldPathValue(entry) === foldedSegment);
    if (matches.length !== 1) return null;
    currentPath = join(currentPath, matches[0]!);
  }

  return currentPath;
}

export async function pathsReferToSameEntry(firstPath: string, secondPath: string, basePath?: string): Promise<boolean> {
  const normalizedFirst = normalize(firstPath);
  const normalizedSecond = normalize(secondPath);
  if (normalizedFirst === normalizedSecond) return true;
  if (foldPathValue(normalizedFirst) !== foldPathValue(normalizedSecond)) return false;

  try {
    const [firstStat, secondStat, resolvedFirst, resolvedSecond] = await Promise.all([
      lstat(normalizedFirst),
      lstat(normalizedSecond),
      resolveExistingPathSpelling(normalizedFirst, basePath),
      resolveExistingPathSpelling(normalizedSecond, basePath),
    ]);

    return firstStat.dev === secondStat.dev && firstStat.ino === secondStat.ino && resolvedFirst !== null && resolvedFirst === resolvedSecond;
  } catch {
    return false;
  }
}
