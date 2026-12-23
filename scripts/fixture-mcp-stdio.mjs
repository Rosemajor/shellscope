import readline from 'node:readline';

const tools = [
  {
    name: 'echo',
    description: 'Echo the given text back',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
    },
  },
  {
    name: 'fail',
    description: 'Always returns an MCP tool error',
    inputSchema: { type: 'object', properties: {} },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(message) {
  if (!message || typeof message !== 'object' || message.id === undefined) return null;
  const { id, method, params = {} } = message;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'Fixture MCP', version: '1.0.0' },
      },
    };
  }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
  if (method === 'tools/call') {
    const name = params.name;
    const args = params.arguments || {};
    if (name === 'echo') {
      if (typeof args.text !== 'string') {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'text argument is required' }] } };
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `echo:${args.text}` }] } };
    }
    if (name === 'fail') {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'fixture failure' }] } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try { message = JSON.parse(trimmed); } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const response = handle(message);
  if (response) send(response);
});
rl.on('close', () => process.exit(0));
