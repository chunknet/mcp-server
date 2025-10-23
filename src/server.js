#!/usr/bin/env node
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Contract, JsonRpcProvider } from 'ethers';

const NAME = 'chunk-mcp';
const VERSION = '0.1.0';

const TWO_POW_112 = 2n ** 112n;

const DEFAULTS = {
  chunk: {
    rpc: process.env.CHUNK_RPC || 'https://rpc.chunknet.org',
    // MedianFeeds on Chunk chain
    median: process.env.CHUNK_MEDIAN_ADDR || '0x78D02A47fA898ffF4B37A9B414Eace5eed3e7fAD',
  },
};

// Minimal ABIs for Chunk MedianFeeds
const COMMON_FEEDS_READER_ABI = [
  {
    name: 'quoteMetrics',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'names_', type: 'string[]' }],
    outputs: [
      {
        name: 'quotes',
        type: 'tuple[]',
        components: [
          { name: 'value', type: 'uint256' },
          { name: 'updateTS', type: 'uint32' },
        ],
      },
    ],
  },
  {
    name: 'getMetrics',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      {
        type: 'tuple[]',
        components: [
          { name: 'name', type: 'string' },
          { name: 'description', type: 'string' },
          { name: 'currency', type: 'string' },
          { name: 'tags', type: 'string[]' },
        ],
      },
    ],
  },
];

const MEDIAN_EXTRA_ABI = [
  ...COMMON_FEEDS_READER_ABI,
  {
    name: 'getSignedMerkleTreeRoot',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      {
        type: 'tuple',
        components: [
          { name: 'epoch', type: 'uint32' },
          { name: 'v', type: 'uint8' },
          { name: 'r', type: 'bytes32' },
          { name: 's', type: 'bytes32' },
          { name: 'root', type: 'bytes32' },
        ],
      },
    ],
  },
];

function getProvider(rpcUrl) {
  return new JsonRpcProvider(rpcUrl);
}

function getDefaults(chain) {
  const key = (chain || 'chunk').toLowerCase();
  if (!DEFAULTS[key]) throw new Error(`Unsupported chain: ${chain}`);
  return DEFAULTS[key];
}

function resolveConnection({ chain, rpcUrl, contractAddress }) {
  const defaults = getDefaults(chain);
  const rpc = rpcUrl || defaults.rpc;
  const addr = contractAddress || defaults.median;
  if (!addr) throw new Error('Median contract address is required');
  return { rpc, addr };
}

const METRICS_CACHE_TTL_MS = parseInt(process.env.METRICS_CACHE_TTL_MS || '30000', 10);
const metricsCache = new Map(); // key -> { expiry:number, data: any[] }

function metricsCacheKey({ chain, rpcUrl, contractAddress }) {
  return JSON.stringify({ chain: (chain||'chunk').toLowerCase(), rpcUrl: rpcUrl || '', contractAddress: (contractAddress||'').toLowerCase() });
}

async function fetchMetrics({ rpcUrl, contractAddress, chain }) {
  const { rpc, addr } = resolveConnection({ chain, rpcUrl, contractAddress });
  const provider = getProvider(rpc);
  const contract = new Contract(addr, COMMON_FEEDS_READER_ABI, provider);
  const metrics = await contract.getMetrics();
  // Normalize array of tuples into plain objects
  return metrics.map((m) => ({
    name: m.name ?? m[0],
    description: m.description ?? m[1],
    currency: m.currency ?? m[2],
    tags: (m.tags ?? m[3]) || [],
  }));
}

async function getMetricsCached(params) {
  const key = metricsCacheKey(params || {});
  const now = Date.now();
  const cached = metricsCache.get(key);
  if (cached && cached.expiry > now) return cached.data;
  const data = await fetchMetrics(params || {});
  data.sort((a,b) => (a.name||'').localeCompare(b.name||''));
  metricsCache.set(key, { expiry: now + METRICS_CACHE_TTL_MS, data });
  return data;
}

async function fetchQuotes({ names, rpcUrl, contractAddress, chain }) {
  if (!Array.isArray(names) || names.length === 0) throw new Error('names array is required');
  const { rpc, addr } = resolveConnection({ chain, rpcUrl, contractAddress });
  const provider = getProvider(rpc);
  const contract = new Contract(addr, COMMON_FEEDS_READER_ABI, provider);
  const quotes = await contract.quoteMetrics(names);
  return quotes.map((q, i) => {
    const raw = BigInt(q.value ?? q[0]);
    const updateTS = Number(q.updateTS ?? q[1]);
    return {
      name: names[i],
      rawValue: raw.toString(),
      normalized: Number(raw / TWO_POW_112),
      updateTS,
    };
  });
}

async function fetchSignedMerkleRoot({ rpcUrl, contractAddress, chain }) {
  const { rpc, addr } = resolveConnection({ chain, rpcUrl, contractAddress });
  const provider = getProvider(rpc);
  const contract = new Contract(addr, MEDIAN_EXTRA_ABI, provider);
  const r = await contract.getSignedMerkleTreeRoot();
  return {
    epoch: Number(r.epoch ?? r[0]),
    v: Number(r.v ?? r[1]),
    r: r.r ?? r[2],
    s: r.s ?? r[3],
    root: r.root ?? r[4],
  };
}

async function main() {
  const server = new McpServer({ name: NAME, version: VERSION }, {
    instructions: [
      'Query Chunk MedianFeeds (metrics and latest quotes).',
      'Tools: list_metrics, quote_metrics, get_signed_root.',
      `Defaults: RPC=${DEFAULTS.chunk.rpc}, MedianFeeds=${DEFAULTS.chunk.median}.`,
      'Override via env: CHUNK_RPC, CHUNK_MEDIAN_ADDR.'
    ].join(' ')
  });

  // Enable subscriptions capability
  server.server.registerCapabilities({ resources: { subscribe: true } });

  // Track resource subscriptions (URIs)
  const subscriptions = new Set();

  server.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    try {
      const uri = request.params.uri;
      subscriptions.add(uri);
      return {};
    } catch (e) {
      return {};
    }
  });

  server.server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    try {
      const uri = request.params.uri;
      subscriptions.delete(uri);
      return {};
    } catch (e) {
      return {};
    }
  });

  // Tools
  server.tool(
    'list_metrics',
    'List available metric definitions from a MedianFeeds contract',
    {
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
      currency: z.string().optional(),
      tagIncludes: z.array(z.string()).optional(),
      nameContains: z.string().optional(),
      limit: z.number().int().positive().max(1000).optional(),
      offset: z.number().int().nonnegative().optional(),
    },
    async (args) => {
      let metrics = await getMetricsCached(args);
      if (args.currency) metrics = metrics.filter(m => (m.currency || '').toLowerCase() === args.currency.toLowerCase());
      if (args.tagIncludes && args.tagIncludes.length) metrics = metrics.filter(m => (m.tags||[]).some(t => args.tagIncludes.includes(t)));
      if (args.nameContains) metrics = metrics.filter(m => (m.name||'').toLowerCase().includes(args.nameContains.toLowerCase()));
      const total = metrics.length;
      const offset = args.offset ?? 0;
      const limit = args.limit ?? total;
      const slice = metrics.slice(offset, offset + limit);
      return { structuredContent: { metrics: slice, total, offset, limit } };
    },
  );

  server.tool(
    'quote_metrics',
    'Get last quotes for given metric names',
    {
      names: z.array(z.string()),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
      // formatting
      format: z.enum(['raw','int','decimal','all']).optional(),
      decimals: z.number().int().min(0).max(36).optional(),
    },
    async (args) => {
      const quotes = await fetchQuotes(args);
      const formatted = quotes.map(q => addFormatted(q, args.format, args.decimals));
      return { structuredContent: { quotes: formatted } };
    },
  );

  server.tool(
    'get_signed_root',
    'Get current signed Merkle tree root (epoch) from MedianFeeds',
    {
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    },
    async (args) => {
      const root = await fetchSignedMerkleRoot(args);
      return { structuredContent: root };
    },
  );

  // Additional tools
  server.tool(
    'get_metrics_count',
    'Get total metrics count',
    {
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    },
    async (args) => {
      const { rpc, addr } = resolveConnection(args);
      const provider = getProvider(rpc);
      const contract = new Contract(addr, [
        { name: 'getMetricsCount', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
      ], provider);
      const count = await contract.getMetricsCount();
      return { structuredContent: { count: Number(count) } };
    },
  );

  server.tool(
    'has_metric',
    'Check if metric exists by name',
    {
      name: z.string(),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    },
    async (args) => {
      const { rpc, addr } = resolveConnection(args);
      const provider = getProvider(rpc);
      const contract = new Contract(addr, [
        { name: 'hasMetric', type: 'function', stateMutability: 'view', inputs: [{ name: 'name', type: 'string' }], outputs: [{ type: 'bool', name: 'has' }, { type: 'uint256', name: 'id' }] },
      ], provider);
      const res = await contract.hasMetric(args.name);
      const has = typeof res.has === 'boolean' ? res.has : res[0];
      const id = (res.id ?? res[1]).toString();
      return { structuredContent: { has, id } };
    },
  );

  server.tool(
    'get_metrics_map',
    'Get mapping name -> id (index-based)',
    {
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    },
    async (args) => {
      const metrics = await getMetricsCached(args);
      const map = Object.fromEntries(metrics.map((m, i) => [m.name, i]));
      return { structuredContent: { map } };
    },
  );

  server.tool(
    'quote_by_ids',
    'Quote metrics by numeric ids',
    {
      ids: z.array(z.number().int().nonnegative()),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
      format: z.enum(['raw','int','decimal','all']).optional(),
      decimals: z.number().int().min(0).max(36).optional(),
    },
    async (args) => {
      const { rpc, addr } = resolveConnection(args);
      const provider = getProvider(rpc);
      const contract = new Contract(addr, [
        ...COMMON_FEEDS_READER_ABI,
        { name: 'quoteMetrics', type: 'function', stateMutability: 'view', inputs: [{ name: 'ids', type: 'uint256[]' }], outputs: [{
          name: 'quotes', type: 'tuple[]', components: [ { name: 'value', type: 'uint256' }, { name: 'updateTS', type: 'uint32' } ]
        }]},
      ], provider);
      const quotes = await contract["quoteMetrics(uint256[])"](args.ids);
      const out = quotes.map((q, i) => {
        const raw = BigInt(q.value ?? q[0]);
        const updateTS = Number(q.updateTS ?? q[1]);
        return addFormatted({ id: args.ids[i], rawValue: raw.toString(), normalized: Number(raw / TWO_POW_112), updateTS }, args.format, args.decimals);
      });
      return { structuredContent: { quotes: out } };
    },
  );

  server.tool(
    'quote_metrics_at_block',
    'Quote metrics at specific block number',
    {
      names: z.array(z.string()),
      blockNumber: z.number().int().nonnegative(),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
      format: z.enum(['raw','int','decimal','all']).optional(),
      decimals: z.number().int().min(0).max(36).optional(),
    },
    async (args) => {
      const { rpc, addr } = resolveConnection(args);
      const provider = getProvider(rpc);
      const blockNumber = args.blockNumber;
      const quotes = await new Contract(addr, COMMON_FEEDS_READER_ABI, provider).quoteMetrics(args.names, { blockTag: blockNumber });
      const out = quotes.map((q, i) => {
        const raw = BigInt(q.value ?? q[0]);
        const updateTS = Number(q.updateTS ?? q[1]);
        return addFormatted({ name: args.names[i], rawValue: raw.toString(), normalized: Number(raw / TWO_POW_112), updateTS }, args.format, args.decimals);
      });
      return { structuredContent: { quotes: out, blockNumber } };
    },
  );

  server.tool(
    'quote_metrics_at_epoch_end',
    'Quote metrics at the end of an epoch (current by default)',
    {
      names: z.array(z.string()),
      epochDuration: z.number().int().positive().default(900).optional(),
      epochId: z.number().int().nonnegative().optional(),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
      format: z.enum(['raw','int','decimal','all']).optional(),
      decimals: z.number().int().min(0).max(36).optional(),
    },
    async (args) => {
      const root = await fetchSignedMerkleRoot(args);
      const epoch = args.epochId ?? root.epoch;
      const endTs = epoch + (args.epochDuration ?? 900);
      const { rpc, addr } = resolveConnection(args);
      const provider = getProvider(rpc);
      const blockNumber = await getLatestBlockBefore(provider, endTs);
      const quotes = await new Contract(addr, COMMON_FEEDS_READER_ABI, provider).quoteMetrics(args.names, { blockTag: blockNumber });
      const out = quotes.map((q, i) => {
        const raw = BigInt(q.value ?? q[0]);
        const updateTS = Number(q.updateTS ?? q[1]);
        return addFormatted({ name: args.names[i], rawValue: raw.toString(), normalized: Number(raw / TWO_POW_112), updateTS }, args.format, args.decimals);
      });
      return { structuredContent: { quotes: out, epoch, blockNumber } };
    },
  );

  server.tool(
    'quote_metrics_at_timestamp',
    'Quote metrics at specific UNIX timestamp (seconds)',
    {
      names: z.array(z.string()),
      timestamp: z.number().int().nonnegative(),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
      format: z.enum(['raw','int','decimal','all']).optional(),
      decimals: z.number().int().min(0).max(36).optional(),
    },
    async (args) => {
      const { rpc, addr } = resolveConnection(args);
      const provider = getProvider(rpc);
      const blockNumber = await getLatestBlockBefore(provider, args.timestamp);
      const quotes = await new Contract(addr, COMMON_FEEDS_READER_ABI, provider).quoteMetrics(args.names, { blockTag: blockNumber });
      const out = quotes.map((q, i) => {
        const raw = BigInt(q.value ?? q[0]);
        const updateTS = Number(q.updateTS ?? q[1]);
        return addFormatted({ name: args.names[i], rawValue: raw.toString(), normalized: Number(raw / TWO_POW_112), updateTS }, args.format, args.decimals);
      });
      return { structuredContent: { quotes: out, blockNumber } };
    },
  );

  server.tool(
    'get_health',
    'Get basic RPC health (chainId, latest block)',
    {
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
    },
    async (args) => {
      const rpc = args.rpcUrl || getDefaults(args.chain).rpc;
      const provider = getProvider(rpc);
      const [network, blockNumber] = await Promise.all([provider.getNetwork(), provider.getBlockNumber()]);
      return { structuredContent: { chainId: Number(network.chainId), blockNumber } };
    },
  );

  server.tool(
    'check_staleness',
    'Check if metrics are stale given maxAgeSeconds',
    {
      names: z.array(z.string()),
      maxAgeSeconds: z.number().int().positive(),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    },
    async (args) => {
      const quotes = await fetchQuotes(args);
      const now = Math.floor(Date.now() / 1000);
      const results = quotes.map(q => ({
        name: q.name,
        updateTS: q.updateTS,
        ageSeconds: Math.max(0, now - q.updateTS),
        stale: now - q.updateTS > args.maxAgeSeconds,
      }));
      return { structuredContent: { results, maxAgeSeconds: args.maxAgeSeconds } };
    },
  );

  server.tool(
    'check_thresholds',
    'Check metric thresholds against current values',
    {
      rules: z.array(z.object({
        name: z.string(),
        op: z.enum(['lt','lte','gt','gte','eq','neq']),
        value: z.union([z.string(), z.number()]), // decimal or raw depending on format
      })).nonempty(),
      format: z.enum(['raw','decimal']).optional(),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    },
    async (args) => {
      const names = args.rules.map(r => r.name);
      const quotes = await fetchQuotes({ ...args, names });
      const byName = Object.fromEntries(quotes.map(q => [q.name, BigInt(q.rawValue)]));
      const fmt = args.format || 'decimal';
      const results = args.rules.map(r => {
        const actualRaw = byName[r.name];
        if (actualRaw === undefined) return { name: r.name, error: 'no_value' };
        const thresholdRaw = (fmt === 'raw') ? parseRawToBigInt(r.value) : parseDecimalToBigInt112(r.value);
        const cmp = compareBigInt(actualRaw, thresholdRaw);
        const pass =
          (r.op === 'lt' && cmp < 0) ||
          (r.op === 'lte' && cmp <= 0) ||
          (r.op === 'gt' && cmp > 0) ||
          (r.op === 'gte' && cmp >= 0) ||
          (r.op === 'eq' && cmp === 0) ||
          (r.op === 'neq' && cmp !== 0);
        return {
          name: r.name,
          op: r.op,
          pass,
          thresholdRaw: thresholdRaw.toString(),
          actualRaw: actualRaw.toString(),
          actualDecimal: formatDecimal(actualRaw, 8),
        };
      });
      return { structuredContent: { results, format: fmt } };
    },
  );

  // Resource template for metrics
  server.resource(
    'median_metrics',
    new ResourceTemplate('chunk://median/{chain}/metrics', {
      list: async () => ({
        resources: [
          { uri: 'chunk://median/chunk/metrics', name: 'Chunk Median metrics' },
        ],
      }),
      complete: {
        chain: () => Promise.resolve(['chunk']),
      },
    }),
    { mimeType: 'application/json' },
    async (_uri, variables) => {
      const chain = variables['chain'];
      const metrics = await fetchMetrics({ chain });
      return { contents: [{ uri: _uri.toString(), mimeType: 'application/json', text: JSON.stringify(metrics, null, 2) }] };
    },
  );

  // Resource for single metric quote
  server.resource(
    'median_metric_quote',
    new ResourceTemplate('chunk://median/{chain}/metric/{name}', {
      list: async () => ({ resources: [] }),
      complete: {
        chain: () => Promise.resolve(['chunk']),
        name: async (value, context) => {
          const chain = context?.arguments?.chain || 'chunk';
          const metrics = await getMetricsCached({ chain });
          const names = metrics.map(m => m.name);
          if (!value) return names.slice(0, 50);
          const lower = value.toLowerCase();
          return names.filter(n => n.toLowerCase().includes(lower)).slice(0, 50);
        },
      },
    }),
    { mimeType: 'application/json' },
    async (_uri, variables) => {
      const chain = variables['chain'];
      const name = variables['name'];
      const quote = (await fetchQuotes({ names: [name], chain }))[0];
      return { contents: [{ uri: _uri.toString(), mimeType: 'application/json', text: JSON.stringify(quote, null, 2) }] };
    },
  );

  // Batch: ids for names
  server.tool(
    'ids_for_names',
    'Resolve on-chain metric ids for the given names',
    {
      names: z.array(z.string().min(1)).nonempty(),
      chain: z.string().optional(),
      rpcUrl: z.string().url().optional(),
      contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
    },
    async (args) => {
      const { rpc, addr } = resolveConnection(args);
      const provider = getProvider(rpc);
      const contract = new Contract(addr, [ { name: 'hasMetric', type: 'function', stateMutability: 'view', inputs: [{ name: 'name', type: 'string' }], outputs: [{ type: 'bool' }, { type: 'uint256' }] } ], provider);
      const out = {};
      await Promise.all(args.names.map(async (n) => {
        const r = await contract.hasMetric(n);
        const has = (typeof r[0] === 'boolean') ? r[0] : r.has;
        const id = r[1] ?? r.id;
        out[n] = has ? id.toString() : null;
      }));
      return { structuredContent: { ids: out } };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  startEpochPolling(server, subscriptions).catch(() => {});
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Helpers
function pow10(n) { let r = 1n; for (let i=0;i<n;i++) r *= 10n; return r; }
function formatDecimal(rawBigInt, decimals=8) {
  const intPart = rawBigInt / TWO_POW_112;
  const rem = rawBigInt % TWO_POW_112;
  if (decimals === 0) return intPart.toString();
  const scale = pow10(decimals);
  const fracTimes = rem * scale;
  let frac = fracTimes / TWO_POW_112;
  const rem2 = fracTimes % TWO_POW_112;
  if (rem2 * 2n >= TWO_POW_112) {
    frac += 1n;
    if (frac >= scale) { return (intPart + 1n).toString(); }
  }
  const fracStr = frac.toString().padStart(decimals, '0');
  return `${intPart.toString()}.${fracStr}`;
}
function addFormatted(entry, format='all', decimals=8) {
  const raw = BigInt(entry.rawValue);
  const base = { ...entry };
  if (format === 'raw') return base;
  if (format === 'int') return { ...base, normalized: Number(raw / TWO_POW_112) };
  if (format === 'decimal') return { ...base, decimal: formatDecimal(raw, decimals) };
  return { ...base, normalized: Number(raw / TWO_POW_112), decimal: formatDecimal(raw, decimals) };
}

async function getLatestBlockBefore(provider, timestamp) {
  const latestNum = await provider.getBlockNumber();
  let low = 0;
  let high = latestNum;
  const latest = await provider.getBlock(high);
  if (!latest || latest.timestamp < timestamp) throw new Error('Stale chain or future timestamp');
  let lowBlock = await provider.getBlock(low);
  if (lowBlock.timestamp > timestamp) throw new Error('Block not found before timestamp');
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    const mb = await provider.getBlock(mid);
    if (mb.timestamp > timestamp) {
      high = mid;
    } else {
      low = mid;
      lowBlock = mb;
    }
  }
  return low;
}

// Epoch polling for notifications
async function startEpochPolling(mcp, subscriptions) {
  let lastEpoch = undefined;
  const chain = 'chunk';
  const rpc = getDefaults(chain).rpc;
  const addr = getDefaults(chain).median;
  const provider = getProvider(rpc);
  const contract = new Contract(addr, MEDIAN_EXTRA_ABI, provider);
  async function check() {
    try {
      const r = await contract.getSignedMerkleTreeRoot();
      const epoch = Number(r.epoch ?? r[0]);
      if (lastEpoch !== undefined && epoch !== lastEpoch) {
        // Only notify subscribed URIs
        if (subscriptions.has('chunk://median/chunk/metrics')) {
          await mcp.server.sendResourceUpdated({ uri: 'chunk://median/chunk/metrics' });
        }
        // Per-metric subscriptions
        for (const uri of subscriptions) {
          if (uri.startsWith('chunk://median/chunk/metric/')) {
            await mcp.server.sendResourceUpdated({ uri });
          }
        }
      }
      lastEpoch = epoch;
    } catch {}
  }
  // initial fetch
  await check();
  setInterval(check, 30000);
}

function parseRawToBigInt(v) {
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string') return BigInt(v);
  throw new Error('Unsupported raw value');
}

function parseDecimalToBigInt112(v) {
  // v can be number or string decimal. Convert to BigInt scaled by 2**112
  if (typeof v === 'number') {
    // avoid float issues by converting via string
    v = String(v);
  }
  if (typeof v !== 'string') throw new Error('Unsupported decimal value');
  const s = v.trim();
  if (!s) return 0n;
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const parts = body.split('.');
  const intPart = parts[0] ? BigInt(parts[0]) : 0n;
  const fracStr = parts[1] || '';
  const fracDigits = BigInt(fracStr.length);
  let fracInt = fracStr ? BigInt(fracStr) : 0n;
  // value = intPart + fracInt / 10^d
  // scaled = value * 2^112 = intPart*2^112 + (fracInt*2^112)/10^d
  const base = intPart * TWO_POW_112;
  if (fracDigits === 0n) return neg ? -base : base;
  const denom = pow10(Number(fracDigits));
  let fracScaled = (fracInt * TWO_POW_112) / denom;
  const rem = (fracInt * TWO_POW_112) % denom;
  if (rem * 2n >= denom) {
    fracScaled += 1n; // round half up
  }
  const res = base + fracScaled;
  return neg ? -res : res;
}

function compareBigInt(a, b) { return a === b ? 0 : (a > b ? 1 : -1); }

