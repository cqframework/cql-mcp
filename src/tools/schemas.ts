import { z } from 'zod';

/** A CQL parameter as the execute and test-run tools take it. */
export const cqlParameterSchema = z.object({
  name: z.string(),
  type: z.string().optional(),
  value: z.string(),
});

/** A CQL parameter as `cql_debug_start` receives it; `type` is optional, as for the other tools. */
export type CqlParameter = z.infer<typeof cqlParameterSchema>;

/** A value in the object form of `cql_debug_start.parameters`; it is written out as CQL text. */
export type ScalarParameterValue = string | number | boolean | null;

/**
 * The `{ name: value }` object form of `cql_debug_start.parameters`. Only strings, numbers,
 * booleans and null can be written out as CQL text; anything else is rejected, naming the parameter.
 */
export const cqlParameterObjectSchema = z
  .record(z.string(), z.unknown())
  .superRefine((obj, ctx) => {
    for (const [name, value] of Object.entries(obj)) {
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'value must be a string, number, boolean or null',
        });
      }
    }
  });

/** `[{ name, type, value }]`, the documented parameter form (ADR-0004 §2.2). */
export const cqlParametersSchema = z.array(cqlParameterSchema);
