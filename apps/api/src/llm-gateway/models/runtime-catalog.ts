import { CATALOG, type Catalog, type CatalogModel } from '@kortix/llm-catalog';

const DEFAULT_SOURCE_URL = 'https://models.dev/api.json';
// Was 24h — a full day for a new model launch (or a provider's own metadata
// fix) to reach every deployment is a bad user experience once the web
// connect modal reads this SAME live catalog instead of a baked snapshot
// (see apps/web/src/lib/llm-providers.ts). 1h is a large freshness win (24x)
// while staying trivially light on models.dev — one small JSON GET/hour per
// deployment, no auth, no burst — and the existing atomic last-known-good
// swap (see `refresh` below) makes ANY interval safe: a failed/slow fetch
// never replaces `current` with a partial or broken catalog, it just keeps
// serving the last good one and logs the miss.
const DEFAULT_REFRESH_MS = 60 * 60 * 1_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const CUSTOM_PROVIDERS: ModelsDevProvider[] = [
  { id: 'cheaperinference', name: 'CheaperInference', env: ['CUSTOM_CHEAPERINFERENCE_API_KEY'], api: 'https://api.cheaperinference.com/v1', npm: '@ai-sdk/openai-compatible', models: {} },
  { id: 'azure-foundry-sourcingtool', name: 'Azure Foundry - sourcingtool', env: ['CUSTOM_AZURE_FOUNDRY_API_KEY'], api: 'https://sourcingtool2-resource.services.ai.azure.com/api/projects/sourcingtool2/openai/v1', npm: '@ai-sdk/openai-compatible', models: {} },
];
const CUSTOM_MODEL_IDS: Record<string, string[]> = {
  cheaperinference: ['claude-opus-5','claude-fable-5','claude-sonnet-5','claude-sonnet-4.6','claude-sonnet-4.5','claude-haiku-4.5','claude-opus-4.8','claude-opus-4.7','claude-opus-4.6','claude-opus-4.5','gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna','gpt-5.5','gpt-5.4','gpt-5.4-mini','glm-5.2','glm-5.1','glm-5','glm-4.7','glm-4.6','glm-4.5','glm-4.5-air','gemini-3.1-pro-preview','gemini-3.1-pro','gemini-3.1-flash-lite','gemini-3-5-flash','gemini-3-flash-preview','gemini-2.5-flash','deepseek-v4-flash','deepseek-v4-pro','kimi-k3','minimax-m2.7','grok-4.5','aion-labs.aion-2-0'],
  'azure-foundry-sourcingtool': ['DeepSeek-V3-0324','gpt-4.1','gpt-5.3-codex','gpt-5.4','gpt-5.4-2','gpt-5.6-luna','gpt-5.6-sol','gpt-5.6-terra','gpt-chat-latest','gpt-oss-120b','grok-4-1-fast-reasoning','grok-4-20-reasoning','Kimi-K2.6','mistral-ocr-4-0','model-router','model-router-2','text-embedding-3-large','text-embedding-3-small'],
};

function addCustomProviders(data: ModelsDevResponse): ModelsDevResponse {
  const out = { ...data }
  for (const provider of CUSTOM_PROVIDERS) {
    const models = Object.fromEntries((CUSTOM_MODEL_IDS[provider.id!] ?? []).map((id) => [id, { id, name: id, reasoning: /^(gpt-5|glm-5|deepseek|kimi|grok)/.test(id), tool_call: true, temperature: true, limit: { context: 200000, output: 131072 } }]));
    out[provider.id!] = { ...provider, models };
  }
  return out;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface ModelsDevModel extends CatalogModel {
  release_date?: string | null;
}

// Passed straight through from models.dev — no transformation needed, unlike
// `released`/`release_date` above. Kept as its own list (rather than
// spreading `model` wholesale) so a stray upstream field never leaks into
// the normalized `Catalog` shape @kortix/llm-catalog's `CatalogModel`
// declares. Mirrors apps/web/scripts/enrich-llm-catalog-capabilities.ts's
// field set exactly — the baked snapshot and this live path must never
// diverge in SHAPE, only in freshness (see that script's header comment).
const PASSTHROUGH_MODEL_FIELDS = [
  'description',
  'reasoning_options',
  'structured_output',
  'interleaved',
  'open_weights',
  'knowledge',
  'last_updated',
  'family',
  'modalities',
  'cost',
] as const;

interface ModelsDevProvider {
  id?: string;
  name?: string;
  env?: string[];
  doc?: string;
  api?: string | null;
  npm?: string | null;
  models?: Record<string, ModelsDevModel>;
}

type ModelsDevResponse = Record<string, ModelsDevProvider>;

export interface RuntimeCatalogStatus {
  source: 'seed' | 'api';
  sourceUrl: string;
  revision: number;
  providerCount: number;
  modelCount: number;
  fetchedAt: string;
  lastError?: string;
}

export interface RuntimeModelCatalog {
  snapshot(): Catalog;
  status(): RuntimeCatalogStatus;
  refresh(): Promise<boolean>;
  start(): Promise<void>;
  stop(): void;
}

export interface RuntimeModelCatalogOptions {
  seed: Catalog;
  sourceUrl?: string;
  fetchImpl?: FetchLike;
  refreshIntervalMs?: number;
  timeoutMs?: number;
  logger?: Pick<Console, 'info' | 'warn'>;
}

function normalizeCatalog(data: ModelsDevResponse, sourceUrl: string, fetchedAt: string): Catalog {
  data = addCustomProviders(data);
  const providers: Catalog['providers'] = [];
  let modelCount = 0;

  for (const [providerKey, provider] of Object.entries(data)) {
    if (!provider || typeof provider !== 'object') continue;
    const id = provider.id || providerKey;
    const models = Object.entries(provider.models ?? {}).map(([modelKey, model]) => {
      const passthrough: Record<string, unknown> = {};
      for (const field of PASSTHROUGH_MODEL_FIELDS) {
        if (model[field] !== undefined) passthrough[field] = model[field];
      }
      return {
        id: model.id || modelKey,
        name: model.name || model.id || modelKey,
        released: model.released ?? model.release_date ?? null,
        attachment: model.attachment,
        reasoning: model.reasoning,
        tool_call: model.tool_call,
        temperature: model.temperature,
        limit: model.limit,
        ...passthrough,
      } as CatalogModel;
    });
    modelCount += models.length;
    providers.push({
      id,
      name: provider.name || id,
      env: Array.isArray(provider.env) ? provider.env : undefined,
      doc: provider.doc,
      api: provider.api,
      npm: provider.npm,
      models,
    });
  }

  if (providers.length === 0 || modelCount === 0) {
    throw new Error('catalog API returned no providers or models');
  }

  return {
    source: sourceUrl,
    fetched_at: fetchedAt,
    provider_count: providers.length,
    model_count: modelCount,
    providers,
  };
}

export function createRuntimeModelCatalog(
  options: RuntimeModelCatalogOptions,
): RuntimeModelCatalog {
  const sourceUrl = options.sourceUrl ?? DEFAULT_SOURCE_URL;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const logger = options.logger ?? console;

  let current = options.seed;
  let source: RuntimeCatalogStatus['source'] = 'seed';
  let revision = 0;
  let lastError: string | undefined;
  let timer: ReturnType<typeof setInterval> | null = null;

  const status = (): RuntimeCatalogStatus => ({
    source,
    sourceUrl,
    revision,
    providerCount: current.provider_count,
    modelCount: current.model_count,
    fetchedAt: current.fetched_at,
    ...(lastError ? { lastError } : {}),
  });

  const refresh = async (): Promise<boolean> => {
    try {
      const response = await fetchImpl(sourceUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const fetchedAt = new Date().toISOString();
      const next = normalizeCatalog(
        (await response.json()) as ModelsDevResponse,
        sourceUrl,
        fetchedAt,
      );

      // Atomic reference swap: request readers see either the complete old
      // catalog or the complete new one, never a partially refreshed registry.
      current = next;
      source = 'api';
      revision += 1;
      lastError = undefined;
      logger.info(
        `[llm-gateway] loaded runtime catalog from ${sourceUrl} (${next.provider_count} providers, ${next.model_count} models)`,
      );
      return true;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      logger.warn(
        `[llm-gateway] runtime catalog refresh failed; keeping last known catalog: ${lastError}`,
      );
      return false;
    }
  };

  return {
    snapshot: () => current,
    status,
    refresh,
    async start(): Promise<void> {
      await refresh();
      if (timer || refreshIntervalMs <= 0) return;
      timer = setInterval(() => void refresh(), refreshIntervalMs);
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    },
    stop(): void {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}

export const runtimeModelCatalog = createRuntimeModelCatalog({
  seed: CATALOG,
  sourceUrl: process.env.LLM_GATEWAY_CATALOG_URL || DEFAULT_SOURCE_URL,
});
