import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/** Validates a request body/query at the HTTP boundary; 400 with the zod issues on failure. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException({ message: 'Invalid request', issues: z.treeifyError(result.error) });
  return result.data;
}
