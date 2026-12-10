/** Returns the value, or throws if it is missing. Use where the code's own logic guarantees presence. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`Invariant violated: ${what} is missing`);
  return value;
}

export function first<T>(items: readonly T[], what: string): T {
  return must(items[0], `first ${what}`);
}

export function last<T>(items: readonly T[], what: string): T {
  return must(items.at(-1), `last ${what}`);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
