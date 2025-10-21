import { describe, expect, test } from 'vitest'
import { COLLECTIONS } from '../../src/mongo/collections.js'
import {
  sanitizeFilter,
  validateAggregatePipeline,
} from '../../src/mongo/validators.js'
import { ValidationError } from '../../src/util/errors.js'

const metadata = COLLECTIONS.post
const allowedCollections = new Set(Object.keys(COLLECTIONS))
const allowedStages = new Set(['$match', '$project', '$sort', '$limit', '$lookup'])

describe('validator guardrails', () => {
  test('rejects filters for unknown fields', () => {
    expect(() => sanitizeFilter({ unknown: 'value' }, metadata)).toThrow(ValidationError)
  })

  test('rejects disallowed aggregation stages', () => {
    expect(() =>
      validateAggregatePipeline(
        [{ $out: 'forbidden' }],
        metadata,
        allowedStages,
        allowedCollections,
        { maxFacets: 5, maxFacetPipelineLength: 5 },
      ),
    ).toThrow(ValidationError)
  })

  test('requires $match when present to be first stage', () => {
    expect(() =>
      validateAggregatePipeline(
        [{ $sort: { indexedAt: -1 } }, { $match: { indexedAt: { $gt: 0 } } }],
        metadata,
        new Set(['$match', '$sort']),
        allowedCollections,
        { maxFacets: 5, maxFacetPipelineLength: 5 },
      ),
    ).toThrow(ValidationError)
  })

  test('lookup only allowed collections', () => {
    expect(() =>
      validateAggregatePipeline(
        [
          { $match: { algoTags: 'feed' } },
          { $lookup: { from: 'forbidden', localField: 'uri', foreignField: 'uri', as: 'match' } },
        ],
        metadata,
        new Set(['$match', '$lookup']),
        allowedCollections,
        { maxFacets: 5, maxFacetPipelineLength: 5 },
      ),
    ).toThrow(ValidationError)
  })
})
