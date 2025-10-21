import { createServer } from './mcp.js'
import { logger } from './logger.js'
import { closeMongoClient } from './mongo/client.js'

async function main() {
  try {
    const server = await createServer()
    process.on('SIGINT', async () => {
      logger.info('Received SIGINT, closing MongoDB client')
      await closeMongoClient()
      process.exit(0)
    })
    process.on('SIGTERM', async () => {
      logger.info('Received SIGTERM, closing MongoDB client')
      await closeMongoClient()
      process.exit(0)
    })
    await server.start()
  } catch (err) {
    logger.error({ err }, 'Failed to start MCP server')
    process.exit(1)
  }
}

main()
