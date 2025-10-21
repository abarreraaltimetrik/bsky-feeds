import { randomUUID } from 'crypto'
import { COLLECTIONS } from './mongo/collections.js'
import { mongoTools } from './mongo/tools/index.js'
import { schemaToJson } from './util/jsonschema.js'
import { loadConfig } from './config.js'
import { logger, createRequestLogger } from './logger.js'
import { loadRedactionPolicy } from './security/policy.js'
import { TokenBucketRateLimiter } from './util/rateLimiter.js'
import { metricsRegistry } from './util/metrics.js'
import type { ToolDefinition } from './types.js'
import type { ToolRuntimeContext } from './types.js'
import { getDb, closeMongoClient } from './mongo/client.js'
import { RateLimitError, ValidationError } from './util/errors.js'

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number | string | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: number | string | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

interface ServerContext {
  config: ReturnType<typeof loadConfig>
  tools: Map<string, ToolDefinition>
  redactionPolicy?: ReturnType<typeof loadRedactionPolicy>
  rateLimiter: TokenBucketRateLimiter
}

export class McpServer {
  private buffer = ''
  private contentLength: number | null = null
  private initialized = false
  private readonly tools: Map<string, ToolDefinition>

  constructor(private readonly context: ServerContext, private readonly db: Awaited<ReturnType<typeof getDb>>) {
    this.tools = context.tools
  }

  async start(): Promise<void> {
    logger.info('Starting MCP Mongo analytics server')
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => this.handleChunk(chunk))
    process.stdin.on('end', () => this.shutdown())
    process.stdin.resume()
  }

  private handleChunk(chunk: string) {
    this.buffer += chunk
    while (true) {
      if (this.contentLength === null) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n')
        if (headerEnd === -1) return
        const header = this.buffer.slice(0, headerEnd)
        const match = /Content-Length: (\d+)/i.exec(header)
        if (!match) {
          logger.error('Invalid MCP frame: missing Content-Length header')
          this.buffer = this.buffer.slice(headerEnd + 4)
          continue
        }
        this.contentLength = Number.parseInt(match[1], 10)
        this.buffer = this.buffer.slice(headerEnd + 4)
      }
      if (this.buffer.length < this.contentLength) {
        return
      }
      const message = this.buffer.slice(0, this.contentLength)
      this.buffer = this.buffer.slice(this.contentLength)
      this.contentLength = null
      this.dispatchMessage(message)
    }
  }

  private dispatchMessage(message: string) {
    try {
      const request = JSON.parse(message) as JsonRpcRequest
      if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
        return this.sendError(null, -32600, 'Invalid request')
      }
      this.handleRequest(request).catch((err) => {
        logger.error({ err }, 'Unhandled error while processing request')
        this.sendError(request.id ?? null, -32603, 'Internal error')
      })
    } catch (err) {
      logger.error({ err }, 'Failed to parse JSON-RPC payload')
      this.sendError(null, -32700, 'Parse error')
    }
  }

  private async handleRequest(request: JsonRpcRequest): Promise<void> {
    switch (request.method) {
      case 'initialize':
        return this.handleInitialize(request)
      case 'tools/list':
        return this.handleToolsList(request)
      case 'tools/call':
        return this.handleToolsCall(request)
      case 'shutdown':
        return this.handleShutdown(request)
      default:
        return this.sendError(request.id ?? null, -32601, `Unknown method ${request.method}`)
    }
  }

  private async handleInitialize(request: JsonRpcRequest): Promise<void> {
    this.initialized = true
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id: request.id ?? null,
      result: {
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'mcp-mongo-analytics-ro',
          version: '1.0.0',
        },
      },
    }
    this.writeResponse(response)
  }

  private async handleToolsList(request: JsonRpcRequest): Promise<void> {
    if (!this.initialized) {
      return this.sendError(request.id ?? null, -32001, 'Server not initialized')
    }
    const tools = Array.from(this.tools.values()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: schemaToJson(tool.inputSchema, `${tool.name}Input`),
      output_schema: schemaToJson(tool.outputSchema, `${tool.name}Output`),
    }))
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id: request.id ?? null,
      result: { tools },
    }
    this.writeResponse(response)
  }

  private async handleToolsCall(request: JsonRpcRequest): Promise<void> {
    if (!this.initialized) {
      return this.sendError(request.id ?? null, -32001, 'Server not initialized')
    }
    const params = request.params ?? {}
    const name = params.name
    if (typeof name !== 'string') {
      return this.sendError(request.id ?? null, -32602, 'Tool name is required')
    }
    const tool = this.tools.get(name)
    if (!tool) {
      return this.sendError(request.id ?? null, -32601, `Tool ${name} not found`)
    }
    const args = params.arguments ?? {}
    const caller = (params.caller as { id?: string; name?: string } | undefined)?.name ?? 'anonymous'
    const requestId = randomUUID()
    const childLogger = createRequestLogger(requestId).child({ tool: name, caller })

    const parsed = tool.inputSchema.safeParse(args)
    if (!parsed.success) {
      childLogger.warn({ issues: parsed.error.issues }, 'Tool input validation failed')
      return this.sendError(request.id ?? null, -32602, 'Invalid tool arguments', parsed.error.issues)
    }

    try {
      this.context.rateLimiter.tryConsume(caller)
    } catch (err) {
      if (err instanceof RateLimitError) {
        childLogger.warn('Rate limit exceeded')
        return this.sendError(request.id ?? null, -32005, err.message)
      }
      throw err
    }

    const start = Date.now()

    try {
      const runtimeContext: ToolRuntimeContext = {
        config: this.context.config,
        db: this.db,
        logger: childLogger,
        requestId,
        redactionPolicy: this.context.redactionPolicy,
        rateLimiter: this.context.rateLimiter,
        metrics: metricsRegistry,
        collections: COLLECTIONS,
      }

      const execution = await tool.handler(parsed.data, runtimeContext)
      const validatedOutput = tool.outputSchema.parse(execution.result)
      const duration = Date.now() - start
      metricsRegistry.incrementCounter(`tool.${tool.name}.calls`)
      metricsRegistry.recordHistogram(`tool.${tool.name}.latency`, duration)

      childLogger.info(
        {
          durationMs: duration,
          audit: execution.audit,
        },
        'Tool executed successfully',
      )

      const response: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: request.id ?? null,
        result: validatedOutput,
      }
      this.writeResponse(response)
    } catch (err) {
      const duration = Date.now() - start
      if (err instanceof ValidationError) {
        childLogger.warn({ durationMs: duration, err }, 'Validation error during tool execution')
        return this.sendError(request.id ?? null, -32602, err.message)
      }
      childLogger.error({ durationMs: duration, err }, 'Unhandled error during tool execution')
      this.sendError(request.id ?? null, -32603, 'Internal tool error')
    }
  }

  private async handleShutdown(request: JsonRpcRequest): Promise<void> {
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id: request.id ?? null,
      result: null,
    }
    this.writeResponse(response)
    this.shutdown()
  }

  private shutdown() {
    logger.info('Shutting down MCP server')
    closeMongoClient()
      .catch((err) => logger.error({ err }, 'Failed to close MongoDB client'))
      .finally(() => process.exit(0))
  }

  private sendError(id: number | string | null, code: number, message: string, data?: unknown) {
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        data,
      },
    }
    this.writeResponse(response)
  }

  private writeResponse(response: JsonRpcResponse) {
    const payload = JSON.stringify(response)
    const frame = `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`
    process.stdout.write(frame)
  }
}

export async function createServer(): Promise<McpServer> {
  const config = loadConfig()
  const redactionPolicy = loadRedactionPolicy(config.redactionPolicyPath)
  const rateLimiter = new TokenBucketRateLimiter(config.rateLimit)
  const db = await getDb(config)
  const tools = new Map<string, ToolDefinition>()
  for (const tool of mongoTools) {
    tools.set(tool.name, tool)
  }
  return new McpServer({ config, tools, redactionPolicy, rateLimiter }, db)
}
