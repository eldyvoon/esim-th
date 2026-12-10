import { z } from 'zod';
import { Prisma } from '../generated/prisma/client';

const JsonValue = z.json();

/**
 * Converts any value to what a Prisma Json column accepts: a JSON round trip (Dates become strings,
 * Decimals use their toJSON), validated so no `any` escapes, and null mapped to JsonNull.
 */
export function toJsonInput(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  const text = JSON.stringify(value ?? null);
  const json = JsonValue.parse(JSON.parse(text));
  return json ?? Prisma.JsonNull;
}

/** Parses a JSON string into `unknown` (JSON.parse itself returns `any`). */
export function parseJson(text: string): unknown {
  return JsonValue.parse(JSON.parse(text));
}
