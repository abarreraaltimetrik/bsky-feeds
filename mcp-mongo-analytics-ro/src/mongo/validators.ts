import { ObjectId, type Document } from 'mongodb'
import { z } from 'zod'
import type { CollectionMetadata, CollectionFieldMetadata, Collections, CollectionName, FilterOperator } from './collections.js'
import { ValidationError } from '../util/errors.js'

const logicalOperators = ['$and', '$or', '$nor'] as const

export type LogicalOperator = (typeof logicalOperators)[number]

export type MongoFilter = Document
export type MongoProjection = Document
export type MongoSort = Document

const isoDate = z
  .string()
  .refine((val) => !Number.isNaN(Date.parse(val)), 'Invalid ISO date string')

function scalarSchema(field: CollectionFieldMetadata) {
  switch (field.type) {
    case 'string':
      return z.string().min(1)
    case 'number':
      return z.number()
    case 'boolean':
      return z.boolean()
    case 'date':
      return z.union([isoDate, z.date(), z.number()])
    case 'objectId':
      return z.string().regex(/^[0-9a-fA-F]{24}$/)
    case 'string[]':
      return z.array(z.string().min(1))
    case 'number[]':
      return z.array(z.number())
    default:
      return z.never()
  }
}

const regexSchema = z
  .object({
    pattern: z.string().min(1).max(256),
    options: z
      .string()
      .regex(/^[gimsuy]*$/)
      .optional(),
  })
  .strict()

function operatorSchema(field: CollectionFieldMetadata) {
  const valueSchema = scalarSchema(field)
  const entries: Record<FilterOperator, z.ZodTypeAny> = {
    $eq: valueSchema,
    $ne: valueSchema,
    $in: z.array(valueSchema).min(1).max(100),
    $nin: z.array(valueSchema).min(1).max(100),
    $gt: valueSchema,
    $gte: valueSchema,
    $lt: valueSchema,
    $lte: valueSchema,
    $exists: z.boolean(),
    $regex: regexSchema,
    $all: z.array(valueSchema).min(1).max(20),
  }
  const picked: Record<string, z.ZodTypeAny> = {}
  for (const op of field.operators) {
    picked[op] = entries[op]
  }
  return z.object(picked).strict().refine((obj) => Object.keys(obj).length > 0, {
    message: 'Operator object cannot be empty',
  })
}

function filterFieldSchema(field: CollectionFieldMetadata) {
  const opSchema = operatorSchema(field)
  const valueSchema = scalarSchema(field)
  if (field.type.endsWith('[]')) {
    return z.union([opSchema, valueSchema])
  }
  return z.union([valueSchema, opSchema])
}

type FilterSchemaCache = Map<string, z.ZodTypeAny>
const filterCache: FilterSchemaCache = new Map()

export function buildFilterSchema<T extends keyof Collections>(
  metadata: CollectionMetadata<Collections[T]>,
): z.ZodTypeAny {
  const cacheKey = metadata.name
  const cached = filterCache.get(cacheKey)
  if (cached) return cached

  const fieldSchemas: Record<string, z.ZodTypeAny> = {}
  for (const [field, fieldMeta] of Object.entries(metadata.fields)) {
    fieldSchemas[field] = filterFieldSchema(fieldMeta)
  }

  const baseSchema: z.ZodTypeAny = z.object(fieldSchemas).partial().strict()
  const lazySchema: z.ZodTypeAny = z.lazy(() =>
    baseSchema
      .extend({
        $and: z.array(lazySchema).min(1).max(5).optional(),
        $or: z.array(lazySchema).min(1).max(5).optional(),
        $nor: z.array(lazySchema).min(1).max(5).optional(),
      })
      .strict(),
  )

  filterCache.set(cacheKey, lazySchema)
  return lazySchema
}

export function buildProjectionSchema<T extends keyof Collections>(
  metadata: CollectionMetadata<Collections[T]>,
): z.ZodType<MongoProjection> {
  const projectionFields: Record<string, z.ZodTypeAny> = {}
  for (const [field, config] of Object.entries(metadata.fields)) {
    if (config.projectable === false) continue
    projectionFields[field] = z.union([
      z.literal(1),
      z.literal(0),
      z.literal(true),
      z.literal(false),
    ])
  }
  return z.object(projectionFields).partial().strict()
}

export function buildSortSchema<T extends keyof Collections>(
  metadata: CollectionMetadata<Collections[T]>,
): z.ZodType<MongoSort> {
  const sortFields: Record<string, z.ZodTypeAny> = {}
  for (const field of metadata.allowedSortFields) {
    sortFields[field] = z.union([z.literal(1), z.literal(-1), z.literal('asc'), z.literal('desc')])
  }
  return z.object(sortFields).partial().strict()
}

export function sanitizeFilter(value: unknown, metadata: CollectionMetadata<any>): MongoFilter {
  const schema = buildFilterSchema(metadata)
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ValidationError(parsed.error.message)
  }
  return normalizeFilter(parsed.data, metadata)
}

function normalizeFilter(filter: any, metadata: CollectionMetadata<any>): MongoFilter {
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(filter)) {
    if (logicalOperators.includes(key as LogicalOperator)) {
      normalized[key] = (value as any[]).map((clause) => normalizeFilter(clause, metadata))
      continue
    }
    const fieldMeta = metadata.fields[key]
    if (!fieldMeta) {
      throw new ValidationError(`Field ${key} is not allowed for collection ${metadata.name}`)
    }
    normalized[key] = normalizeValue(value, fieldMeta)
  }
  return normalized
}

function normalizeValue(value: any, metadata: CollectionFieldMetadata): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
    const result: Record<string, unknown> = {}
    for (const [operator, val] of Object.entries(value)) {
      if (operator === '$regex') {
        result[operator] = buildRegex(val)
      } else if (operator === '$exists') {
        result[operator] = Boolean(val)
      } else {
        result[operator] = castScalar(val, metadata)
      }
    }
    return result
  }
  return castScalar(value, metadata)
}

function castScalar(value: any, metadata: CollectionFieldMetadata): unknown {
  switch (metadata.type) {
    case 'string':
      return typeof value === 'string' ? value : String(value)
    case 'number':
      if (typeof value === 'number') return value
      if (typeof value === 'string' && value.trim().length > 0) {
        const num = Number(value)
        if (Number.isNaN(num)) throw new ValidationError('Expected numeric value')
        return num
      }
      throw new ValidationError('Expected numeric value')
    case 'boolean':
      if (typeof value === 'boolean') return value
      if (typeof value === 'string') {
        if (value === 'true') return true
        if (value === 'false') return false
      }
      throw new ValidationError('Expected boolean value')
    case 'date':
      if (value instanceof Date) return value
      if (typeof value === 'number') return new Date(value)
      if (typeof value === 'string') return new Date(Date.parse(value))
      throw new ValidationError('Expected date value')
    case 'objectId':
      if (value instanceof ObjectId) return value
      if (typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value)) {
        return new ObjectId(value)
      }
      throw new ValidationError('Expected ObjectId string')
    case 'string[]':
      if (Array.isArray(value)) {
        return value.map((item) => String(item))
      }
      return String(value)
    case 'number[]':
      if (Array.isArray(value)) {
        return value.map((item) => {
          const num = Number(item)
          if (Number.isNaN(num)) {
            throw new ValidationError('Expected numeric array value')
          }
          return num
        })
      }
      {
        const num = Number(value)
        if (Number.isNaN(num)) throw new ValidationError('Expected numeric array value')
        return num
      }
    default:
      return value
  }
}

const limitSchema = z.number().int().positive().max(5000)
const skipSchema = z.number().int().min(0).max(1000000)
const booleanSchema = z.boolean().optional()

export function validatePagination(limit: unknown, maxLimit: number, defaultLimit: number) {
  const parsedLimit = limit === undefined ? defaultLimit : limitSchema.max(maxLimit).parse(limit)
  return parsedLimit
}

export function validateSkip(skip: unknown) {
  return skip === undefined ? 0 : skipSchema.parse(skip)
}

export function normalizeSort(sort: unknown, metadata: CollectionMetadata<any>): MongoSort | undefined {
  if (sort === undefined) return undefined
  const schema = buildSortSchema(metadata)
  const parsed = schema.safeParse(sort)
  if (!parsed.success) {
    throw new ValidationError(parsed.error.message)
  }
  const normalized: Record<string, 1 | -1> = {}
  for (const [field, direction] of Object.entries(parsed.data)) {
    normalized[field] = direction === 'desc' || direction === -1 ? -1 : 1
  }
  return normalized
}

export function normalizeProjection(projection: unknown, metadata: CollectionMetadata<any>) {
  if (projection === undefined) return undefined
  const schema = buildProjectionSchema(metadata)
  const parsed = schema.safeParse(projection)
  if (!parsed.success) {
    throw new ValidationError(parsed.error.message)
  }
  const normalized: Record<string, 1 | 0> = {}
  for (const [field, include] of Object.entries(parsed.data)) {
    normalized[field] = include === 0 || include === false ? 0 : 1
  }
  return normalized
}

const simpleStageSchema = z.object({}).passthrough()

export const aggregatePipelineSchema = z
  .array(simpleStageSchema)
  .max(50)
  .refine((stages) => stages.every((stage) => Object.keys(stage).length === 1), {
    message: 'Each stage must contain exactly one operator',
  })

export interface FacetValidationOptions {
  maxFacets: number
  maxFacetPipelineLength: number
}

export function validateAggregatePipeline(
  pipeline: unknown,
  metadata: CollectionMetadata<any>,
  allowedStages: Set<string>,
  allowedCollections: Set<string>,
  facetLimits: FacetValidationOptions,
): Document[] {
  const parsed = aggregatePipelineSchema.safeParse(pipeline)
  if (!parsed.success) {
    throw new ValidationError(parsed.error.message)
  }
  const matchIndex = parsed.data.findIndex((stage) => '$match' in stage)
  if (matchIndex > 0) {
    throw new ValidationError('$match stage must be first when provided')
  }
  return parsed.data.map((stage, index) =>
    validateStage(stage, index, metadata, allowedStages, allowedCollections, facetLimits),
  )
}

function validateStage(
  stage: Record<string, unknown>,
  index: number,
  metadata: CollectionMetadata<any>,
  allowedStages: Set<string>,
  allowedCollections: Set<string>,
  facetLimits: FacetValidationOptions,
): Document {
  const [[operator, body]] = Object.entries(stage)
  if (!allowedStages.has(operator)) {
    throw new ValidationError(`Stage ${operator} is not allowed`)
  }
  switch (operator) {
    case '$match':
      return { $match: sanitizeFilter(body, metadata) }
    case '$sort':
      return { $sort: normalizeSort(body, metadata) ?? {} }
    case '$project':
      return { $project: normalizeProjection(body, metadata) ?? {} }
    case '$limit':
      return { $limit: limitSchema.parse(body) }
    case '$skip':
      return { $skip: skipSchema.parse(body) }
    case '$lookup':
      return validateLookupStage(body, allowedCollections)
    case '$facet':
      return validateFacetStage(body, metadata, allowedStages, allowedCollections, facetLimits)
    default:
      return stage
  }
}

function validateLookupStage(body: unknown, allowedCollections: Set<string>): Document {
  const schema = z
    .object({
      from: z.string(),
      localField: z.string().min(1),
      foreignField: z.string().min(1),
      as: z.string().min(1),
    })
    .strict()
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new ValidationError(parsed.error.message)
  }
  if (!allowedCollections.has(parsed.data.from)) {
    throw new ValidationError(`$lookup from collection ${parsed.data.from} is not permitted`)
  }
  return { $lookup: parsed.data }
}

function validateFacetStage(
  body: unknown,
  metadata: CollectionMetadata<any>,
  allowedStages: Set<string>,
  allowedCollections: Set<string>,
  facetLimits: FacetValidationOptions,
): Document {
  const schema = z
    .record(z.array(simpleStageSchema).max(facetLimits.maxFacetPipelineLength))
    .max(facetLimits.maxFacets)
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new ValidationError(parsed.error.message)
  }
  const facets: Record<string, unknown> = {}
  for (const [facetName, stages] of Object.entries(parsed.data)) {
    facets[facetName] = stages.map((stage) =>
      validateStage(stage, 0, metadata, allowedStages, allowedCollections, facetLimits),
    )
  }
  return { $facet: facets }
}

export const allowDiskUseSchema = booleanSchema

function buildRegex(value: unknown): RegExp {
  const parsed = regexSchema.safeParse(value)
  if (!parsed.success) {
    throw new ValidationError('Invalid regex definition')
  }
  return new RegExp(parsed.data.pattern, parsed.data.options)
}
