import { z } from 'zod'
import { COLLECTIONS } from '../collections.js'
import type { ToolDefinition } from '../../types.js'
import { sanitizeFilter } from '../validators.js'
import { buildTimeseriesRollupPipeline } from '../pipelines.js'

const collectionsEnum = z.enum(Object.keys(COLLECTIONS) as [string, ...string[]])

const dateInput = z.union([z.string().datetime(), z.number(), z.date()])

const inputSchema = z.object({
  collection: collectionsEnum,
  timeField: z.string().min(1),
  range: z.object({
    start: dateInput,
    end: dateInput,
  }),
  granularity: z.enum(['minute', 'hour', 'day', 'week', 'month']).default('hour'),
  metrics: z
    .array(
      z.object({
        field: z.string().min(1),
        operator: z.enum(['sum', 'avg', 'min', 'max', 'count']),
        as: z.string().min(1).optional(),
      }),
    )
    .min(1),
  groupBy: z.array(z.string().min(1)).max(5).optional(),
  filter: z.any().optional(),
})

const outputSchema = z.object({
  buckets: z.array(
    z.object({
      bucket: z.string(),
      group: z.record(z.any()).nullable(),
      metrics: z.record(z.any()),
    }),
  ),
})

function toDate(value: z.infer<typeof dateInput>): Date {
  if (value instanceof Date) return value
  if (typeof value === 'number') return new Date(value)
  return new Date(Date.parse(value))
}

export const timeseriesRollupTool: ToolDefinition<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>
> = {
  name: 'timeseries_rollup',
  description: 'Create time-bucketed analytics with validated aggregations.',
  inputSchema,
  outputSchema,
  handler: async (input, context) => {
    const metadata = COLLECTIONS[input.collection as keyof typeof COLLECTIONS]
    const rawFilter = input.filter ?? {}
    const sanitizedFilter = Object.keys(rawFilter).length
      ? sanitizeFilter(rawFilter, metadata)
      : {}

    const pipeline = buildTimeseriesRollupPipeline(
      metadata,
      {
        timeField: input.timeField,
        start: toDate(input.range.start),
        end: toDate(input.range.end),
        granularity: input.granularity,
        metrics: input.metrics,
        groupBy: input.groupBy,
        filter: sanitizedFilter,
      },
      context.config.rowLevelPredicate,
    )

    const cursor = context.db.collection(input.collection).aggregate(pipeline, {
      maxTimeMS: context.config.maxTimeMS,
      allowDiskUse: context.config.allowDiskUse,
    })

    const docs = await cursor.toArray()
    const buckets = docs.map((doc) => ({
      bucket: new Date(doc.bucket).toISOString(),
      group: doc.group ?? null,
      metrics: doc.metrics ?? {},
    }))

    return {
      result: { buckets },
      audit: {
        queryShape: {
          collection: input.collection,
          timeField: input.timeField,
          granularity: input.granularity,
          metrics: input.metrics.map((m) => m.operator),
        },
        rowCount: buckets.length,
      },
    }
  },
}
