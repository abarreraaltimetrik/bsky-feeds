import { beforeAll, afterAll, describe, expect, test } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { loadConfig } from '../../src/config.js'
import { TokenBucketRateLimiter } from '../../src/util/rateLimiter.js'
import { metricsRegistry } from '../../src/util/metrics.js'
import { COLLECTIONS } from '../../src/mongo/collections.js'
import { mongoTools } from '../../src/mongo/tools/index.js'
import type { ToolDefinition } from '../../src/types.js'
import type { ToolRuntimeContext } from '../../src/types.js'

let memoryServer: MongoMemoryServer
let client: MongoClient
let context: ToolRuntimeContext
let config: ReturnType<typeof loadConfig>

function getTool(name: string): ToolDefinition {
  const tool = mongoTools.find((item) => item.name === name)
  if (!tool) {
    throw new Error(`Tool ${name} not found`)
  }
  return tool
}

describe('Mongo MCP tools integration', () => {
  beforeAll(async () => {
    memoryServer = await MongoMemoryServer.create()
    const uri = memoryServer.getUri()
    process.env.MCP_READONLY = 'true'
    process.env.MONGO_URI = uri
    process.env.MONGO_DB = 'test'
    process.env.CURSOR_SECRET = 'integration-secret-1234567890'
    process.env.READ_PREFERENCE = 'secondaryPreferred'
    process.env.READ_CONCERN = 'majority'
    process.env.DEFAULT_LIMIT = '2'
    process.env.MAX_LIMIT = '5'
    process.env.MAX_TIME_MS = '5000'
    process.env.ALLOW_DISK_USE = 'false'
    process.env.ENABLE_ATLAS_SEARCH = 'false'
    process.env.ENABLE_EXPLAIN = 'true'

    config = loadConfig()
    client = new MongoClient(uri)
    await client.connect()
    const db = client.db(config.mongoDb)
    await db.collection('post').insertMany([
      {
        uri: 'at://example/1',
        indexedAt: Date.now() - 1_000,
        algoTags: ['feed'],
        author: 'did:example:1',
        sort_weight: 1,
      },
      {
        uri: 'at://example/2',
        indexedAt: Date.now() - 500,
        algoTags: ['feed'],
        author: 'did:example:2',
        sort_weight: 2,
      },
      {
        uri: 'at://example/3',
        indexedAt: Date.now() - 100,
        algoTags: ['feed'],
        author: 'did:example:3',
        sort_weight: 3,
      },
    ])

    context = {
      config,
      db,
      logger: console as any,
      requestId: 'test-request',
      redactionPolicy: undefined,
      rateLimiter: new TokenBucketRateLimiter(config.rateLimit),
      metrics: metricsRegistry,
      collections: COLLECTIONS,
    }
  })

  afterAll(async () => {
    await client.close()
    await memoryServer.stop()
  })

  test('find_many paginates with cursor tokens', async () => {
    const tool = getTool('find_many')
    const first = await tool.handler(
      {
        collection: 'post',
        filter: { algoTags: 'feed' },
        limit: 2,
        sort: { indexedAt: -1 },
      },
      context,
    )
    expect(first.result.items).toHaveLength(2)
    expect(first.result.nextCursor).toBeDefined()

    const second = await tool.handler(
      {
        collection: 'post',
        cursor: first.result.nextCursor,
      },
      context,
    )
    expect(second.result.items).toHaveLength(1)
    expect(second.result.nextCursor).toBeUndefined()
  })

  test('explain returns execution stats for find', async () => {
    const tool = getTool('explain')
    const result = await tool.handler(
      {
        collection: 'post',
        operation: 'find',
        filter: { algoTags: 'feed' },
      },
      context,
    )
    expect(result.result.explanation).toHaveProperty('executionStats')
  })

  test('schema introspection caps sample size', async () => {
    const tool = getTool('schema_introspection')
    const result = await tool.handler(
      {
        collection: 'post',
        sampleSize: 200,
      },
      context,
    )
    expect(result.result.sampleSize).toBeLessThanOrEqual(200)
    expect(result.result.fields.length).toBeGreaterThan(0)
  })
})
