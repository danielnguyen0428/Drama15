import { env } from "../../lib/env";
import { AppError, isAppError } from "../../lib/errors";
import { parseJsonText } from "../../lib/json";

export type RouterRuntimeConfig = {
  apiKey: string;
  baseUrl: string;
  source: "env" | "user";
  temperature?: number;
  maxTokens?: number;
};
type ChatMessage = {
  role: "system" | "user";
  content: string;
};

type GenerateJsonParams = {
  model: string;
  fallbackModel?: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  timeoutMs?: number;
};

// Flat shape (not a discriminated union) so it narrows correctly even under
// the API package's non-strict tsconfig (strict: false disables the
// strictNullChecks that discriminated-union narrowing relies on).
export type JsonValidationResult<T> = {
  ok: boolean;
  value?: T;
  errors: string[];
};

type HealthResult = {
  status: "healthy" | "degraded";
  baseUrl: string;
  details?: string;
};

type RouterRuntimeConfigProvider = () => Promise<RouterRuntimeConfig> | RouterRuntimeConfig;

export class RouterClient {
  private availableModelsCache: string[] | null = null;

  constructor(
    private readonly runtimeConfigProvider: RouterRuntimeConfigProvider = () => ({
      apiKey: env.routerApiKey,
      baseUrl: env.routerBaseUrl,
      source: "env",
    }),
  ) {}

  clearAvailableModelsCache() {
    this.availableModelsCache = null;
  }

  async checkHealth(): Promise<HealthResult> {
    const runtimeConfig = await this.getRuntimeConfig();
    try {
      const response = await this.fetchModelsPayload(runtimeConfig);

      if (response && typeof response === "object" && "data" in response) {
        return {
          status: "healthy",
          baseUrl: runtimeConfig.baseUrl,
        };
      }

      return {
        status: "degraded",
        baseUrl: runtimeConfig.baseUrl,
        details: "Router did not return the expected models payload.",
      };
    } catch (error) {
      return {
        status: "degraded",
        baseUrl: runtimeConfig.baseUrl,
        details: error instanceof Error ? error.message : "Router check failed.",
      };
    }
  }

  async generateJson<T>(params: GenerateJsonParams): Promise<{ data: T; modelUsed: string }> {
    const candidateModels = await this.resolveCandidateModels(params.model, params.fallbackModel);

    let lastError: unknown;
    for (const model of candidateModels) {
      let retryAfterTruncation = false;
      for (let attempt = 0; attempt <= env.routerMaxRetries; attempt += 1) {
        try {
          const raw = await this.createCompletion({
            model,
            messages: [
              {
                role: "system",
                content: params.systemPrompt,
              },
              {
                role: "user",
                content: retryAfterTruncation
                  ? params.userPrompt + "\n\nThe previous response reached the output limit. Start a fresh, shorter JSON object. Keep every required field, list item and story outcome. Cut repeated narration, explanations and padding. End the scene as soon as the planned change happens, then close the JSON."
                  : params.userPrompt,
              },
            ],
            temperature: params.temperature ?? 0.7,
            timeoutMs: params.timeoutMs ?? env.routerDefaultTimeoutMs,
          });

          return {
            data: parseJsonText<T>(raw),
            modelUsed: model,
          };
        } catch (error) {
          lastError = error;
          if (isModelUnavailableError(error)) {
            break;
          }
          if (error instanceof TruncatedCompletionError) {
            if (retryAfterTruncation) break;
            retryAfterTruncation = true;
          }

          if (attempt === env.routerMaxRetries) {
            break;
          }
        }
      }
    }

    throw normalizeRouterError(lastError);
  }

  /**
   * Generate JSON and validate it against a caller-supplied validator. When the
   * first result fails validation, run one schema-aware repair round: feed the
   * model back its own malformed JSON plus the validation errors and ask for a
   * corrected object. This makes structured-output stages robust across models
   * (Deepseek, Claude, OpenAI) instead of hard-failing on the first shape miss.
   *
   * `validate` returns `{ ok: true, value }` or `{ ok: false, errors }`.
   * On repeated failure the caller decides how to surface the error via
   * `onExhausted` (which receives the last raw data and error list).
   */
  async generateJsonWithRepair<T>(params: GenerateJsonParams & {
    validate: (data: unknown) => JsonValidationResult<T>;
    repairInstruction?: (rawData: unknown, errors: string[]) => string;
  }): Promise<{ data: T; modelUsed: string }> {
    const first = await this.generateJson<unknown>(params);
    const firstCheck = params.validate(first.data);
    if (firstCheck.ok) {
      return { data: firstCheck.value as T, modelUsed: first.modelUsed };
    }

    const repairInstruction = params.repairInstruction
      ? params.repairInstruction(first.data, firstCheck.errors)
      : buildJsonRepairInstruction(first.data, firstCheck.errors);

    const repaired = await this.generateJson<unknown>({
      ...params,
      userPrompt: `${params.userPrompt}\n\n${repairInstruction}`,
      // Lower temperature for the correction pass so the model focuses on
      // matching the required shape rather than re-inventing content.
      temperature: 0.2,
    });
    const repairedCheck = params.validate(repaired.data);
    if (repairedCheck.ok) {
      return { data: repairedCheck.value as T, modelUsed: repaired.modelUsed };
    }

    throw new AppError(
      "MODEL_OUTPUT_INVALID",
      `Model ${repaired.modelUsed} returned JSON that failed validation after one repair attempt: ${repairedCheck.errors.join("; ")}.`,
      502,
      { errors: repairedCheck.errors, raw: repaired.data },
    );
  }

  private async resolveCandidateModels(model: string, fallbackModel?: string) {
    const candidates = [model];
    if (env.routerFallbackEnabled && fallbackModel && fallbackModel !== model) {
      candidates.push(fallbackModel);
    }

    const availableModels = await this.getAvailableModels().catch(() => []);
    if (availableModels.length > 0) {
      const availableSet = new Set(availableModels);
      const hasKnownModel = candidates.some((candidate) => availableSet.has(candidate));
      if (!hasKnownModel) {
        const compatibleModel = pickCompatibleRouterModel(availableModels);
        if (compatibleModel) {
          candidates.push(compatibleModel);
        }
      }
    }

    return [...new Set(candidates.filter(Boolean))];
  }

  private async createCompletion(params: {
    model: string;
    messages: ChatMessage[];
    temperature?: number;
    timeoutMs: number;
    // Whether to request OpenAI-style JSON mode. Structured-output stages want
    // it; the connectivity probe (testConnection) does not — forcing
    // response_format there makes strict providers reject the probe with a 400
    // because the probe prompt never mentions "json".
    jsonResponseFormat?: boolean;
  }) {
    const runtimeConfig = await this.getRuntimeConfig();
    const wantsJsonResponseFormat =
      (params.jsonResponseFormat ?? true) && supportsJsonResponseFormat(params.model);

    const buildPayload = (withResponseFormat: boolean): Record<string, unknown> => ({
      model: params.model,
      messages: params.messages,
      // Non-streaming on purpose. `fetchText` already buffers the whole body via
      // response.text(), so we never consumed the stream incrementally anyway —
      // we just reassembled hundreds of SSE delta frames with regex after the
      // fact. That reassembly is an extra surface where a single delta frame
      // dropped upstream (model/proxy under load) silently deletes one
      // leading-space token, producing rare word-boundary corruption like
      // "khô kèm" -> "khôèm". Asking for a single buffered JSON completion
      // removes the multi-frame path entirely with no functional loss; the
      // provider returns one message.content object that extractCompletionContent
      // reads directly.
      stream: false,
      ...(withResponseFormat ? { response_format: { type: "json_object" } } : {}),
      ...(runtimeConfig.source === "env"
        ? { temperature: params.temperature ?? runtimeConfig.temperature ?? 0.7 }
        : {}),
      ...(runtimeConfig.source === "env" && runtimeConfig.maxTokens
        ? { max_tokens: runtimeConfig.maxTokens }
        : {}),
    });

    const call = (withResponseFormat: boolean) =>
      this.fetchText("/chat/completions", {
        method: "POST",
        timeoutMs: params.timeoutMs,
        body: buildPayload(withResponseFormat),
      }, runtimeConfig);

    let response: string;
    try {
      response = await call(wantsJsonResponseFormat);
    } catch (error) {
      // Some OpenAI-compatible providers reject `response_format: json_object`
      // with a 400 "invalid payload / unsupported parameter" (either the model
      // does not support JSON mode, or the provider requires the word "json" in
      // the messages). Retry once without response_format so every configured
      // provider stays usable; the downstream JSON parser already tolerates
      // prose-wrapped JSON.
      if (wantsJsonResponseFormat && isUnsupportedParameterError(error)) {
        response = await call(false);
      } else {
        throw error;
      }
    }

    const choice = extractCompletionContent(response, params.jsonResponseFormat !== false);
    if (!choice) {
      throw new AppError("MODEL_OUTPUT_INVALID", "Router response was missing message content.", 502, {
        response,
      });
    }

    return choice;
  }

  async testConnection(model: string): Promise<{ ok: boolean; detail: string }> {
    try {
      const text = await this.createCompletion({
        model,
        messages: [
          { role: "system", content: "You are a connectivity probe." },
          { role: "user", content: "Reply with the single word: OK" },
        ],
        temperature: 0,
        timeoutMs: 15_000,
        // Connectivity probe only. Forcing JSON mode here makes strict providers
        // reject the probe with a 400 because this prompt never mentions "json".
        jsonResponseFormat: false,
      });
      return { ok: true, detail: text.trim().slice(0, 80) || "OK" };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : "Connection test failed.",
      };
    }
  }

  private async fetchJson(
    endpoint: string,
    params: {
      method: "GET" | "POST";
      timeoutMs: number;
      body?: unknown;
    },
    runtimeConfig: RouterRuntimeConfig,
  ) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), params.timeoutMs);

    try {
      const response = await fetch(`${runtimeConfig.baseUrl}${endpoint}`, {
        method: params.method,
        headers: {
          Authorization: `Bearer ${runtimeConfig.apiKey}`,
          "Content-Type": "application/json",
        },
        body: params.body ? JSON.stringify(params.body) : undefined,
        signal: controller.signal,
      });

      const text = await response.text();
      if (!response.ok) {
        throw new AppError("ROUTER_UNAVAILABLE", buildRouterErrorMessage(response.status, text), 502, {
          endpoint,
          status: response.status,
          body: text,
        });
      }

      return text ? (JSON.parse(text) as unknown) : {};
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      if (error instanceof Error && error.name === "AbortError") {
        throw new AppError("ROUTER_TIMEOUT", "Router request timed out.", 504, {
          endpoint,
          timeoutMs: params.timeoutMs,
        });
      }

      throw new AppError("ROUTER_UNAVAILABLE", "Router request failed.", 502, {
        endpoint,
        cause: error,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fetchText(
    endpoint: string,
    params: {
      method: "GET" | "POST";
      timeoutMs: number;
      body?: unknown;
    },
    runtimeConfig: RouterRuntimeConfig,
  ) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), params.timeoutMs);

    try {
      const response = await fetch(`${runtimeConfig.baseUrl}${endpoint}`, {
        method: params.method,
        headers: {
          Authorization: `Bearer ${runtimeConfig.apiKey}`,
          "Content-Type": "application/json",
        },
        body: params.body ? JSON.stringify(params.body) : undefined,
        signal: controller.signal,
      });

      const text = await response.text();
      if (!response.ok) {
        throw new AppError("ROUTER_UNAVAILABLE", buildRouterErrorMessage(response.status, text), 502, {
          endpoint,
          status: response.status,
          body: text,
        });
      }

      return text;
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      if (error instanceof Error && error.name === "AbortError") {
        throw new AppError("ROUTER_TIMEOUT", "Router request timed out.", 504, {
          endpoint,
          timeoutMs: params.timeoutMs,
        });
      }

      throw new AppError("ROUTER_UNAVAILABLE", "Router request failed.", 502, {
        endpoint,
        cause: error,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async getRuntimeConfig() {
    return this.runtimeConfigProvider();
  }

  private async fetchModelsPayload(runtimeConfig?: RouterRuntimeConfig) {
    const resolvedRuntimeConfig = runtimeConfig ?? (await this.getRuntimeConfig());
    return this.fetchJson("/models", {
      method: "GET",
      timeoutMs: 5_000,
    }, resolvedRuntimeConfig);
  }

  private async getAvailableModels() {
    if (this.availableModelsCache) {
      return this.availableModelsCache;
    }

    const response = await this.fetchModelsPayload();
    const modelIds = extractModelIds(response);
    this.availableModelsCache = modelIds;
    return modelIds;
  }
}

class TruncatedCompletionError extends AppError {}

function assertCompletionWasNotTruncated(response: unknown) {
  const choice = (response as { choices?: { finish_reason?: string }[] } | null)?.choices?.[0];
  if (choice?.finish_reason === "length") {
    throw new TruncatedCompletionError("MODEL_OUTPUT_INVALID", "Provider stopped at the output token limit; the incomplete response cannot be used.", 502);
  }
}

function extractChoiceContent(response: unknown) {
  if (!response || typeof response !== "object" || !("choices" in response) || !Array.isArray(response.choices)) {
    return null;
  }

  const firstChoice = response.choices[0];
  if (!firstChoice || typeof firstChoice !== "object" || !("message" in firstChoice)) {
    return null;
  }

  const message = firstChoice.message;
  if (!message || typeof message !== "object" || !("content" in message)) {
    return null;
  }

  const content = message.content;
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") {
          return item;
        }

        if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
          return item.text;
        }

        return "";
      })
      .join("\n");
  }

  return null;
}

function extractCompletionContent(rawResponse: string, requireComplete: boolean) {
  if (!rawResponse.trim()) {
    return null;
  }

  if (!isServerSentEventPayload(rawResponse)) {
    const parsed = JSON.parse(rawResponse);
    if (requireComplete) assertCompletionWasNotTruncated(parsed);
    return extractChoiceContent(parsed);
  }

  let content = "";
  for (const eventData of readServerSentEventData(rawResponse)) {
    if (eventData === "[DONE]") {
      break;
    }

    const parsed = JSON.parse(eventData) as unknown;
    if (requireComplete) assertCompletionWasNotTruncated(parsed);
    const chunkContent = extractChoiceContent(parsed) ?? extractChoiceDeltaContent(parsed);
    if (chunkContent) {
      content += chunkContent;
    }
  }

  return content || null;
}

function isServerSentEventPayload(value: string) {
  return /^\s*data:/m.test(value);
}

function readServerSentEventData(value: string) {
  return value
    .split(/\r?\n\r?\n/)
    .flatMap((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim()),
    )
    .filter(Boolean);
}

function extractChoiceDeltaContent(response: unknown) {
  if (!response || typeof response !== "object" || !("choices" in response) || !Array.isArray(response.choices)) {
    return null;
  }

  const firstChoice = response.choices[0];
  if (!firstChoice || typeof firstChoice !== "object" || !("delta" in firstChoice)) {
    return null;
  }

  const delta = firstChoice.delta;
  if (!delta || typeof delta !== "object" || !("content" in delta)) {
    return null;
  }

  return typeof delta.content === "string" ? delta.content : null;
}

function buildJsonRepairInstruction(rawData: unknown, errors: string[]): string {
  let previous: string;
  try {
    previous = JSON.stringify(rawData, null, 2).slice(0, 4000);
  } catch {
    previous = String(rawData).slice(0, 4000);
  }
  return [
    "Your previous JSON did not match the required shape and was rejected.",
    "Validation errors:",
    ...errors.map((error, index) => `${index + 1}. ${error}`),
    "Your previous JSON was:",
    previous,
    "Return ONLY a corrected JSON object that fixes every error above.",
    "Keep every required field, use the exact key names and value types requested, and do not add commentary or markdown fences.",
  ].join("\n");
}

function supportsJsonResponseFormat(model: string) {
  const normalized = model.toLowerCase();
  // Some providers (Anthropic Claude, certain Korean models) do not support the
  // OpenAI-style response_format json_object. Match anywhere in the model id, not
  // just the namespace prefix, so bare ids like "claude-opus-4.8" are covered.
  const unsupportedMarkers = ["anthropic", "claude"];
  if (unsupportedMarkers.some((marker) => normalized.includes(marker))) {
    return false;
  }
  const prefix = normalized.split("/")[0] || "";
  return prefix !== "kr";
}

function extractModelIds(response: unknown) {
  if (!response || typeof response !== "object" || !("data" in response) || !Array.isArray(response.data)) {
    return [];
  }

  return response.data
    .map((entry) => {
      if (entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string") {
        return entry.id;
      }

      return null;
    })
    .filter((value): value is string => Boolean(value));
}

function pickCompatibleRouterModel(models: string[]) {
  const priorityPatterns = [/gpt-5\.5/i, /gpt-5\.4/i, /gpt-5\.2/i, /gpt-5/i, /codex/i];
  for (const pattern of priorityPatterns) {
    const match = models.find((model) => pattern.test(model));
    if (match) {
      return match;
    }
  }

  return models[0] ?? null;
}

function buildRouterErrorMessage(status: number, rawBody: string) {
  const generic = `Router returned HTTP ${status}.`;
  if (!rawBody?.trim()) {
    return generic;
  }

  try {
    const parsed = JSON.parse(rawBody) as {
      error?: {
        message?: string;
        code?: string;
      };
    };

    const message = parsed.error?.message?.trim();
    const code = parsed.error?.code?.trim();
    if (message && code) {
      return `${generic} ${message} (${code})`;
    }

    if (message) {
      return `${generic} ${message}`;
    }
  } catch {
    return `${generic} ${rawBody.trim()}`;
  }

  return generic;
}

function normalizeRouterError(error: unknown) {
  if (isAppError(error)) {
    return error;
  }

  if (error instanceof Error) {
    return new AppError("UNKNOWN_ERROR", error.message, 500);
  }

  return new AppError("UNKNOWN_ERROR", "Unknown router error.", 500);
}

// Detect a 400 that means "this provider rejected the payload / an unsupported
// parameter" (most commonly `response_format: json_object`). Used to retry the
// completion once without response_format so strict OpenAI-compatible providers
// stay usable. Deliberately narrow: only a 400 on /chat/completions counts, so
// genuine auth/quota/model errors still surface unchanged.
function isUnsupportedParameterError(error: unknown) {
  if (!isAppError(error) || error.code !== "ROUTER_UNAVAILABLE") {
    return false;
  }

  const details = error.details as { endpoint?: unknown; status?: unknown } | undefined;
  return details?.endpoint === "/chat/completions" && details?.status === 400;
}

function isModelUnavailableError(error: unknown) {
  if (!isAppError(error) || error.code !== "ROUTER_UNAVAILABLE") {
    return false;
  }

  const details = error.details as { endpoint?: unknown; status?: unknown; body?: unknown } | undefined;
  if (details?.endpoint !== "/chat/completions" || typeof details.body !== "string") {
    return false;
  }

  const status = details.status as number | undefined;

  // Classic 404 model-not-found
  if (status === 404 && /model\b.*\b(not available|not found|does not exist)/i.test(details.body)) {
    return true;
  }

  // Upstream errors from ckey.vn proxy: 401 (auth rejected), 403 (permission), 502 (upstream down)
  if (status === 401 || status === 403 || status === 502) {
    return true;
  }

  return false;
}
