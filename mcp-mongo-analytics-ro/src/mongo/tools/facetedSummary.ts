import { z } from 'zod'
import { COLLECTIONS } from '../collections.js'
import type { ToolDefinition } from '../../types.js'
import {
  sanitizeFilter,
  normalizeSort,
  validateAggregatePipeline,
  validatePagination,
} from '../validators.js'
import { appendRowLevelPredicate, buildFacetedSummaryPipeline } from '../pipelines.js'
import { ValidationError } from '../../util/errors.js'

const collectionsEnum = z.enum(Object.keys(COLLECTIONS) as [string, ...string[]])

const facetSchema = z.object({
  name: z.string().min(1),
  filter: z.any().optional(),
  pipeline: z.array(z.record(z.any())).optional(),
  sort: z.any().optional(),
  limit: z.number().int().positive().max(5000).optional(),
})

const inputSchema = z.object({
  collection: collectionsEnum,
  baseFilter: z.any().optional(),
  facets: z.array(facetSchema).min(1),
})

const outputSchema = z.object({
  facets: z.record(z.array(z.record(z.any()))),
})

export const facetedSummaryTool: ToolDefinition<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>
> = {
  name: 'faceted_summary',
  description: 'Execute validated $facet aggregations for summarising data.',
  inputSchema,
  outputSchema,
  handler: async (input, context) => {
    const metadata = COLLECTIONS[input.collection as keyof typeof COLLECTIONS]
    if (input.facets.length > context.config.maxFacetBranches) {
      throw new ValidationError(
        `Too many facets requested (${input.facets.length}); max is ${context.config.maxFacetBranches}`,
      )
    }
    const allowedCollections = new Set(Object.keys(COLLECTIONS))
    const baseFilter = input.baseFilter ? sanitizeFilter(input.baseFilter, metadata) : {}
    const effectiveBaseFilter = appendRowLevelPredicate(baseFilter, context.config.rowLevelPredicate) ?? {}

    const facets = input.facets.map((facet) => {
      const match = facet.filter ? sanitizeFilter(facet.filter, metadata) : undefined
      const sanitizedLimit = facet.limit
        ? validatePagination(facet.limit, context.config.maxLimit, context.config.maxLimit)
        : undefined
      const sanitizedSort = facet.sort ? normalizeSort(facet.sort, metadata) : undefined
      const sanitizedPipeline = facet.pipeline
        ? validateAggregatePipeline(
            facet.pipeline,
            metadata,
            context.config.allowedAggregateStages,
            allowedCollections,
            {
              maxFacets: context.config.maxFacetBranches,
              maxFacetPipelineLength: context.config.maxFacetPipelineLength,
            },
          )
        : undefined
      return {
        name: facet.name,
        match,
        pipeline: sanitizedPipeline,
        sort: sanitizedSort,
        limit: sanitizedLimit,
      }
    })

    const summaryPipeline = buildFacetedSummaryPipeline(
      metadata,
      {
        baseFilter: effectiveBaseFilter,
        facets: facets.map((facet) => ({
          name: facet.name,
          match: facet.match,
          pipeline: facet.pipeline,
          sort: facet.sort,
          limit: facet.limit,
        })),
      },
      context.config.maxFacetBranches,
    )

    const cursor = context.db.collection(input.collection).aggregate(summaryPipeline, {
      maxTimeMS: context.config.maxTimeMS,
      allowDiskUse: context.config.allowDiskUse,
    })

    const [doc] = await cursor.toArray()
    const facetsResult = doc ?? {}

    return {
      result: {
        facets: facetsResult,
      },
      audit: {
        queryShape: {
          collection: input.collection,
          facets: facets.map((facet) => facet.name),
        },
        rowCount: Object.keys(facetsResult).length,
      },
    }
  },
}
