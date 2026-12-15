// A stdio server with protocol revision 2026-07-28 on, for tests/mcp-tasks.test.mjs.
import { createFirecrawlMcpServer } from '../../dist/server.js';

const instance = createFirecrawlMcpServer({
  apiUrl: process.env.FIRECRAWL_API_URL,
  apiKey: 'fc-task-test',
  modernProtocol: true,
  // tests/mcp-refund.test.mjs turns the refund tool on for the task path.
  refundEndpoint: process.env.FIRECRAWL_REFUND_ENABLED === 'true',
  refundResultHint: process.env.FIRECRAWL_REFUND_RESULT_HINT === 'all' ? 'all' : 'none',
});
await instance.start({ transportType: 'stdio' });
