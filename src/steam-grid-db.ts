export type Game = { id: number; name: string; release_date?: number };
const api = 'https://www.steamgriddb.com/api/v2';
const artworkCdn = /^https:\/\/cdn\d*\.steamgriddb\.com\//i;

export class SteamGridDb {
  constructor(private readonly key: string) {}

  async search(term: string): Promise<Game[]> {
    const response = await fetch(`${api}/search/autocomplete/${encodeURIComponent(term)}`, {
      headers: { Authorization: `Bearer ${this.key}` },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`SteamGridDB returned HTTP ${response.status}.`);

    const result = await response.json() as { success?: boolean; data?: unknown };
    if (result.success !== true || !Array.isArray(result.data)) throw new Error('Unexpected SteamGridDB search response.');
    return result.data.filter(isGame);
  }

  async hero(gameId: number): Promise<string | null> {
    try {
      const response = await fetch(`${api}/heroes/game/${gameId}?limit=3&nsfw=false&humor=false`, {
        headers: { Authorization: `Bearer ${this.key}` },
        signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) return null;
      const result = await response.json() as { success?: boolean; data?: unknown };
      if (result.success !== true || !Array.isArray(result.data)) return null;
      const asset = result.data.find((entry) => entry?.nsfw === false && entry?.humor === false
        && typeof entry.url === 'string' && artworkCdn.test(entry.url));
      return asset?.url ?? null;
    } catch {
      return null;
    }
  }
}

function isGame(value: unknown): value is Game {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('name' in value)) return false;
  return typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0
    && typeof value.name === 'string' && value.name.trim().length > 0;
}
