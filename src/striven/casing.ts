/**
 * Striven's OpenAPI document spells fields in PascalCase (`TotalCount`, `Data`, `Id`),
 * but the live API responds in camelCase (`totalCount`, `data`, `id`). Observed in
 * earlier live runs (see docs/API_EVIDENCE.md). Code written against the spec reads
 * responses through this normaliser so a casing difference can never look like an
 * empty result.
 */
export function toPascalKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toPascalKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key.charAt(0).toUpperCase() + key.slice(1)] = toPascalKeys(inner);
    }
    return out;
  }
  return value;
}

export interface StrivenReadApi {
  get<T>(path: string): Promise<T>;
  search<T>(path: string, body: Record<string, unknown>): Promise<T>;
}

/** Wraps a read client so every response comes back in the spec's PascalCase. */
export class PascalCaseReader implements StrivenReadApi {
  constructor(private readonly inner: StrivenReadApi) {}

  async get<T>(path: string): Promise<T> {
    return toPascalKeys(await this.inner.get<unknown>(path)) as T;
  }

  async search<T>(path: string, body: Record<string, unknown>): Promise<T> {
    return toPascalKeys(await this.inner.search<unknown>(path, body)) as T;
  }
}

/** The `Data` array of a search envelope, or an error when the shape is not recognised. */
export function searchRows<T>(envelope: unknown, what: string): { rows: T[]; totalCount: number | undefined } {
  const object = envelope as { Data?: unknown; TotalCount?: unknown } | null;
  // Striven answers an empty search as { TotalCount: 0, Data: null }. Only an explicit zero
  // count makes a missing list mean "no results"; anything else still stops.
  if (object && object.TotalCount === 0 && (object.Data === null || object.Data === undefined)) {
    return { rows: [], totalCount: 0 };
  }
  if (!object || !Array.isArray(object.Data)) {
    throw new Error(`Unexpected ${what} response from Striven: no Data array. Stopping rather than assuming no results.`);
  }
  return {
    rows: object.Data as T[],
    totalCount: typeof object.TotalCount === "number" ? object.TotalCount : undefined,
  };
}
