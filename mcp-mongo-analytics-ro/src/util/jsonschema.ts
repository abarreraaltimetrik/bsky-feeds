import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { JSONSchema7 } from 'zod-to-json-schema'

export function schemaToJson(schema: z.ZodTypeAny, definitionName: string): JSONSchema7 {
  return zodToJsonSchema(schema, definitionName) as JSONSchema7
}
