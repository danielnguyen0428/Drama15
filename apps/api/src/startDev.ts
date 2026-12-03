import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { buildCorsHeaders, buildStreamHeaders } from './streamHeaders.js';
import type { EffectiveLlmSettings, LlmSettingsSpec } from './llm-settings/spec.js';
import {
  getSupabaseAdmin,
  isAdminRequest,
  requireUser,
} from './supabaseServer.js';
import { StoryStore } from './storyStore.js';
import {
  buildStatusReport,
  sendStatusReport,
  startTelegramBot,
  stopTelegramBot,
} from './telegramBot.js';
import type {
  Chapter,
  NormalizedFullGenerateRequest,
  NormalizedOutlineRequest,
  RegenerateMode,
  StoryPayload,
} from '../../../src/types/story.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(dirname, '..', '..', '..');

process.env.DRAMA15_APP_ROOT ??= projectRoot;
process.env.DRAMA15_ASSET_ROOT ??= projectRoot;

const { env } = await import('../../../src/lib/env.js');
const { AppError, isAppError } = await import('../../../src/lib/errors.js');
const { StoryOrchestrator } = await import('../../../src/modules/orchestrator/story-orchestrator.js');
const { PresetLoader } = await import('../../../src/modules/presets/preset-loader.js');
const { RouterClient } = await import('../../../src/modules/router/router-client.js');
const { SeedHistoryStore } = await import('../../../src/modules/session/seed-history-store.js');
const { createAesGcmCipher } = await import('./llm-settings/crypto.js');
const { LlmSettingsHandler } = await import('./llm-settings/handler.js');
const { SupabaseLlmSettingsRepository } = await import('./llm-settings/repository.js');
const { registerLlmSettingsRoutes } = await import('./llm-settings/routes.js');
const {
  NormalizedFullGenerateRequestSchema,
  NormalizedOutlineRequestSchema,
  StoryControlsSchema,
  StoryPayloadSchema,
} = await import('../../../src/schemas/story.js');

type ClientChapter = {
  index: number;
  title?: string;
  content: string;
};

type StreamPayload = Record<string, unknown> & {
  stage: 'progress' | 'overview' | 'bible' | 'plan' | 'relationshipGraph' | 'chapter' | 'done' | 'error';
};

type StoryJob = {
  id: string;
  userId: string;
  tier: 'free' | 'pro' | 'premium';
  createdAt: string;
  request?: NormalizedFullGenerateRequest;
  resumePayload?: StoryPayload;
  llmSettings: EffectiveLlmSettings;
  events: StreamPayload[];
  clients: Set<(payload: StreamPayload) => void>;
  promise?: Promise<StoryPayload>;
  saveChain?: Promise<void>;
  storyPayload?: StoryPayload;
  status: 'queued' | 'running' | 'completed' | 'failed';
  error?: string;
};

const RenameStorySchema = z.object({
  title: z.string().trim().min(1).max(120),
});

const UpdateTierSchema = z.object({
  tier: z.enum(['free', 'pro', 'premium']),
});

const StoryConfigSchema = z.object({
  niche: z.string().trim().min(1).default(env.defaultLinePreset),
  customNiche: z.string().trim().default(''),
  title: z.string().trim().default(''),
  seed: z.string().trim().default(''),
  outputLanguage: z
    .enum(['english', 'vietnamese', 'japanese', 'korean', 'portuguese', 'spanish'])
    .default('vietnamese'),
  intensity: z.coerce.number().min(0).max(1).catch(0.7).default(0.7),
  dialogueRatio: z.coerce.number().min(0.2).max(0.85).catch(0.56).default(0.56),
  hookDensity: z.coerce.number().min(0).max(1).catch(0.67).default(0.67),
  stylePreset: z.string().trim().min(1).default(env.defaultStylePreset),
  storyControls: StoryControlsSchema.optional(),
});

const RewriteBodySchema = z.object({
  chapterIndex: z.coerce.number().int().min(1).max(17),
  mode: z.string().trim().min(1).default('full_chapter'),
  instruction: z.string().trim().min(1),
});

const modeMap: Record<string, RegenerateMode> = {
  full_chapter: 'rewrite_chapter',
  opening_hook: 'rewrite_hook',
  closing_beat: 'rewrite_ending_beat',
  dialogue_tone: 'rewrite_dialogue_tone',
  class_humiliation: 'rewrite_class_shame',
  retaliation_sharpness: 'rewrite_revenge_sharpness',
};

const jobs = new Map<string, StoryJob>();

type UserTier = 'free' | 'pro' | 'premium';
const sharedPresetLoader = new PresetLoader();
const sharedSeedHistoryStore = new SeedHistoryStore();
let cachedLlmSettingsHandler: LlmSettingsSpec | null = null;

function getLlmSettingsHandler() {
  if (cachedLlmSettingsHandler) return cachedLlmSettingsHandler;
  if (!env.llmSettingsEncryptionKey) {
    throw new AppError(
      'UNKNOWN_ERROR',
      'LLM_SETTINGS_ENCRYPTION_KEY chưa được cấu hình trên API server.',
      500,
    );
  }
  cachedLlmSettingsHandler = new LlmSettingsHandler(
    new SupabaseLlmSettingsRepository(getSupabaseAdmin()),
    createAesGcmCipher(env.llmSettingsEncryptionKey),
    {
      additionalAllowedHosts: env.llmAllowedHosts,
      allowInsecureLocalhost: env.llmAllowInsecureLocalhost,
      managedProviders: {
        c: {
          baseUrl: env.routerBaseUrl,
          apiKey: env.routerApiKey,
          model: env.managedCProviderModel,
        },
      },
    },
  );
  return cachedLlmSettingsHandler;
}

const llmSettingsRouteHandler: LlmSettingsSpec = {
  getPublic: (userId) => getLlmSettingsHandler().getPublic(userId),
  save: (userId, input) => getLlmSettingsHandler().save(userId, input),
  resolveDraft: (userId, input) => getLlmSettingsHandler().resolveDraft(userId, input),
  resolve: (userId) => getLlmSettingsHandler().resolve(userId),
};

async function requireLlmSettings(userId: string) {
  const result = await getLlmSettingsHandler().resolve(userId);
  if (result.success === true) return result.data;
  const statusCode = result.error.code === 'NOT_CONFIGURED' ? 400 : 500;
  throw new AppError('VALIDATION_ERROR', result.error.message, statusCode, {
    code: result.error.code,
  });
}

function createUserRouterClient(settings: EffectiveLlmSettings) {
  return new RouterClient(() => ({
    apiKey: settings.apiKey,
    baseUrl: settings.baseUrl,
    source: 'user',
  }));
}

function createUserOrchestrator(tier: UserTier, settings: EffectiveLlmSettings) {
  const presetName = env.modelPresetByTier[tier] ?? env.modelPreset;
  const instance = new StoryOrchestrator(
    sharedPresetLoader,
    createUserRouterClient(settings),
    presetName,
    sharedSeedHistoryStore,
  );
  instance.setModelAliasOverride(settings.model);
  return instance;
}

function normalizeTier(tier: string | undefined): UserTier {
  return tier === 'pro' || tier === 'premium' ? tier : 'free';
}

function getStoryStore() {
  return new StoryStore(getSupabaseAdmin());
}

// Gate for the partner-facing public API. Two independent checks:
//   1. A shared secret in the `x-api-key` header must match PUBLIC_API_KEY.
//   2. If the caller is a browser (sends an Origin), that Origin must be in the
//      PUBLIC_API_ORIGINS allow-list. Server-to-server callers send no Origin
//      and are allowed once the key matches.
// Returns true when access is granted; otherwise it writes the 401/403 response
// and returns false so the route can bail out.
function requirePublicApiAccess(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!env.publicApiKey) {
    void reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy tài nguyên.' } });
    return false;
  }

  const providedKey = request.headers['x-api-key'];
  if (typeof providedKey !== 'string' || providedKey !== env.publicApiKey) {
    void reply.code(401).send({ error: { code: 'unauthorized', message: 'API key không hợp lệ.' } });
    return false;
  }

  const origin = request.headers.origin;
  if (origin && !env.publicApiOrigins.includes(origin)) {
    void reply.code(403).send({ error: { code: 'forbidden', message: 'Origin không được phép sử dụng API này.' } });
    return false;
  }

  return true;
}

const app = fastify({
  bodyLimit: 1024 * 1024,
  logger: { level: env.logLevel },
});

// Partner sites calling the public API live on different origins than the main
// web app, so they must also receive a matching Access-Control-Allow-Origin.
const allCorsOrigins = [...new Set([...env.corsOrigins, ...env.publicApiOrigins])];

app.addHook('onRequest', (request, reply, done) => {
  for (const [key, value] of Object.entries(buildCorsHeaders(request.headers.origin, allCorsOrigins))) {
    reply.header(key, value);
  }

  if (request.method === 'OPTIONS') {
    void reply.code(204).send();
    return;
  }

  done();
});

registerLlmSettingsRoutes(app, {
  handler: llmSettingsRouteHandler,
  authenticate: async (request, reply) => {
    const user = await requireUser(request, reply);
    return user?.id ?? null;
  },
  testConnection: async (settings) => createUserRouterClient(settings).testConnection(settings.model),
});

app.get('/healthz', async () => ({
  ok: true,
  service: 'drama15-local-api',
}));

app.get('/status', async (request, reply) => {
  if (!isAdminRequest(request)) {
    return reply.code(401).send({ error: { code: 'unauthorized', message: 'Admin API key không hợp lệ.' } });
  }
  try {
    return reply.send(await buildStatusReport());
  } catch (error) {
    return sendError(reply, error);
  }
});

app.post('/admin/telegram/status', async (request, reply) => {
  if (!isAdminRequest(request)) {
    return reply.code(401).send({ error: { code: 'unauthorized', message: 'Admin API key không hợp lệ.' } });
  }
  try {
    const report = await sendStatusReport(request.log);
    return reply.send({ sent: true, report });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.get('/story/style-presets', async (_request, reply) => {
  try {
    return reply.send({ presets: await listStylePresets() });
  } catch (error) {
    return sendError(reply, error);
  }
});

// ─── Public partner API (guarded by x-api-key + Origin allow-list) ──────────
// Lists completed stories across all users for embedding on partner sites like
// studio.novelkit.cc. Read-only; never exposes user_id, config, or LLM settings.

const PublicListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).catch(20).default(20),
  offset: z.coerce.number().int().min(0).catch(0).default(0),
});

app.get('/public/stories', async (request, reply) => {
  if (!requirePublicApiAccess(request, reply)) return reply;

  try {
    const { limit, offset } = PublicListQuerySchema.parse(request.query);
    const { stories, total } = await getStoryStore().listPublicStories({ limit, offset });
    return reply.send({ stories, total, limit, offset });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.get('/public/stories/:id', async (request, reply) => {
  if (!requirePublicApiAccess(request, reply)) return reply;

  try {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const story = await getStoryStore().getPublicStory(id);
    if (!story) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy truyện.' } });
    }
    return reply.send({ story });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.get('/auth/me', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    return reply.send({ user, quota: null, setupSuggestionQuota: null });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.post('/story/setup-suggest', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const config = StoryConfigSchema.parse(request.body);
    const llmSettings = await requireLlmSettings(user.id);

    const suggestionRequest = normalizeOutlineRequest(config);

    // Feed recent story titles so the seed prompt's "titles to avoid" block is
    // populated — the extra diversity layer that de-dupes suggested titles.
    // Fail-open: a listing error must never break the suggest button.
    let recentStoryTitles: string[] | undefined;
    try {
      const stories = await getStoryStore().listStories(user);
      recentStoryTitles = stories
        .map((story) => story.title)
        .filter((title): title is string => Boolean(title && title.trim()))
        .slice(0, 20);
    } catch {
      recentStoryTitles = undefined;
    }

    // Anchor the model's suggested draftControls to the user's current pacing
    // sliders so a Suggest respects the chosen dialogue ratio + hook density
    // instead of inventing free values.
    const result = await createUserOrchestrator(
      normalizeTier(user.tier),
      llmSettings,
    ).generateSettingSeed(suggestionRequest, {
      recentStoryTitles,
      draftControlsHint: {
        dialogueRatio: config.dialogueRatio,
        hookDensity: toHookDensity(config.hookDensity),
      },
    });

    return reply.send({
      title: result.seedPackage.titleHint,
      seed: result.seedPackage.settingSeed,
      linePreset: result.seedPackage.linePreset,
      storyControls: result.seedPackage.storyControls,
      draftControls: result.seedPackage.draftControls,
    });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.get('/stories', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const stories = await getStoryStore().listStories(user);
    return reply.send({ stories });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.post('/stories', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const config = StoryConfigSchema.parse(request.body);
    const storyRequest = normalizeFullRequest(config);
    const llmSettings = await requireLlmSettings(user.id);

    const id = randomUUID();
    const job: StoryJob = {
      id,
      userId: user.id,
      tier: normalizeTier(user.tier),
      createdAt: new Date().toISOString(),
      request: storyRequest,
      llmSettings,
      events: [],
      clients: new Set(),
      status: 'queued',
    };

    await getStoryStore().createQueuedStory({
      id,
      user,
      title: config.title || 'Truyện chưa đặt tên',
      config,
      request: storyRequest,
    });
    jobs.set(id, job);
    startStoryJob(job);
    return reply.code(201).send({ storyId: id, status: 'queued' });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.get('/stories/:id', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const story = await getStoryStore().getStory(user, id);
    if (!story) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy truyện.' } });
    }
    return reply.send({ story });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.post('/stories/:id/resume', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const currentJob = jobs.get(id);
    if (currentJob && currentJob.userId !== user.id) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy truyện.' } });
    }
    if (currentJob?.status === 'running' || currentJob?.status === 'queued') {
      return reply.send({ storyId: id, status: currentJob.status });
    }

    const story = await getStoryStore().getStory(user, id);
    if (!story) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy truyện.' } });
    }
    if (story.status === 'completed') {
      return reply.code(409).send({ error: { code: 'story_completed', message: 'Truyện này đã hoàn tất.' } });
    }
    const originalRequest = !story.storyPayload
      ? NormalizedFullGenerateRequestSchema.safeParse(await getStoryStore().getGenerationRequest(user.id, id))
      : undefined;
    if (!story.storyPayload && !originalRequest?.success) {
      return reply.code(409).send({
        error: {
          code: 'story_not_resumable',
          message: 'Truyện này chưa có bản thảo từng phần để viết tiếp.',
        },
      });
    }

    const llmSettings = await requireLlmSettings(user.id);
    const active = jobs.get(id);
    if (active && (active.status === 'running' || active.status === 'queued')) {
      return reply.send({ storyId: id, status: active.status });
    }
    const job: StoryJob = {
      id,
      userId: user.id,
      tier: normalizeTier(user.tier),
      createdAt: new Date().toISOString(),
      resumePayload: story.storyPayload,
      request: originalRequest?.success ? originalRequest.data : undefined,
      llmSettings,
      events: [],
      clients: new Set(),
      status: 'queued',
    };
    if (story.storyPayload) emitStoryPayload(job, story.storyPayload, { outline: false, chapters: new Map() });
    jobs.set(id, job);
    startStoryJob(job);
    return reply.send({ storyId: id, status: 'queued' });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.get('/stories/:id/stream', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
  const job = jobs.get(id);

  if (!job || job.userId !== user.id) {
    return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy phiên viết truyện.' } });
  }

  reply.raw.writeHead(200, buildStreamHeaders(request.headers.origin, env.corsOrigins));

  const write = (payload: StreamPayload) => {
    reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  for (const payload of job.events) {
    write(payload);
  }

  // SSE heartbeat: chapter drafting can take minutes with no events, and idle
  // connections get dropped by Cloudflare/Render proxies (seen as "stream
  // disconnected"). A periodic comment line keeps the socket warm. EventSource
  // ignores comment lines (those starting with ":"), so this is invisible to
  // the client's onmessage handler.
  const heartbeat = setInterval(() => {
    reply.raw.write(`: ping ${Date.now()}\n\n`);
  }, 15_000);

  job.clients.add(write);
  request.raw.on('close', () => {
    clearInterval(heartbeat);
    job.clients.delete(write);
  });

  return reply;
});

app.post('/stories/:id/rewrite', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const job = jobs.get(id);
    if (job && job.userId !== user.id) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy truyện.' } });
    }
    const store = getStoryStore();
    const storedStory = await store.getStory(user, id);
    const storyPayload = storedStory?.storyPayload;

    if (!storyPayload || storedStory.status !== 'completed') {
      return reply.code(409).send({
        error: { code: 'story_not_ready', message: 'Cần tạo xong bản thảo trước khi viết lại chương.' },
      });
    }

    const body = RewriteBodySchema.parse(request.body);
    const mode = modeMap[body.mode] ?? 'rewrite_chapter';
    const llmSettings = await requireLlmSettings(user.id);
    const result = await createUserOrchestrator(
      normalizeTier(user.tier),
      llmSettings,
    ).regenerateChapter({
      storyPayload,
      targetChapter: body.chapterIndex,
      mode,
      instruction: body.instruction,
      preserveConstraints: {
        preserveNames: true,
        preserveMainReveal: true,
        preserveEndingMode: true,
      },
    });

    const merged = await store.saveRewrittenChapter(user, storedStory, result.chapter);
    if (!merged) {
      return reply.code(409).send({ error: { code: 'rewrite_conflict', message: 'Bản thảo đã thay đổi trong khi viết lại. Mở lại truyện để đọc bản mới nhất.' } });
    }
    if (job) job.storyPayload = merged;

    return reply.send({
      chapter: toClientChapter(result.chapter),
      storyPayload: merged,
      relationshipGraph: merged.relationshipGraph,
    });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.patch('/stories/:id', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = RenameStorySchema.parse(request.body);
    const story = await getStoryStore().renameStory(user, id, body.title);
    if (!story) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy truyện.' } });
    }
    return reply.send({ story });
  } catch (error) {
    return sendError(reply, error);
  }
});

app.delete('/stories/:id', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return reply;

  try {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const story = await getStoryStore().getStory(user, id);
    if (!story) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy truyện.' } });
    }
    await getStoryStore().deleteStory(user, id);
    jobs.delete(id);
    return reply.code(204).send();
  } catch (error) {
    return sendError(reply, error);
  }
});

app.patch('/admin/users/:id/tier', async (request, reply) => {
  if (!isAdminRequest(request)) {
    return reply.code(401).send({ error: { code: 'unauthorized', message: 'Admin API key không hợp lệ.' } });
  }

  try {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = UpdateTierSchema.parse(request.body);
    const user = await getStoryStore().updateUserTier(id, body.tier);
    if (!user) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Không tìm thấy người dùng.' } });
    }
    return reply.send({ user });
  } catch (error) {
    return sendError(reply, error);
  }
});

function startStoryJob(job: StoryJob) {
  job.promise = runStoryJob(job);
  job.promise.catch((err) => app.log.error({ err, storyId: job.id }, 'Story generation failed'));
}

async function runStoryJob(job: StoryJob) {
  job.status = 'running';
  const sent = {
    outline: job.events.some((event) => event.stage === 'overview'),
    chapters: new Map<number, ClientChapter>(job.events
      .filter((event) => event.stage === 'chapter' && event.chapter && typeof event.chapter === 'object')
      .map((event) => [(event.chapter as ClientChapter).index, event.chapter as ClientChapter])),
  };

  try {
    await getStoryStore().updateStatus(job.userId, job.id, 'running');
    const storyPayload = await runJobGeneration(job, {
      onProgress: (event) => {
        broadcast(job, {
          stage: 'progress',
          label: event.label,
          detail: event.detail,
          current: event.current,
          total: event.total,
          status: event.status,
        });

        if (event.storyPayload) {
          emitStoryPayload(job, event.storyPayload, sent);
          job.storyPayload = event.storyPayload;
          job.saveChain = (job.saveChain ?? Promise.resolve())
            .then(() => getStoryStore().saveStoryPayload(job.userId, job.id, event.storyPayload!, 'running'))
            .catch((error) => {
              app.log.error({ error, storyId: job.id }, 'failed to save partial story payload');
            });
        }

        if (event.chapter) emitChapter(job, event.chapter, sent.chapters);
      },
    });

    job.storyPayload = storyPayload;
    await job.saveChain;
    await getStoryStore().saveStoryPayload(job.userId, job.id, storyPayload, 'completed');
    emitStoryPayload(job, storyPayload, sent);
    job.status = 'completed';
    broadcast(job, { stage: 'done', title: storyPayload.title });
    return storyPayload;
  } catch (error) {
    job.error = error instanceof Error ? error.message : 'Story generation failed.';
    await job.saveChain;
    await getStoryStore().updateStatus(job.userId, job.id, 'failed', job.error).catch((storeError) => {
      app.log.error({ error: storeError, storyId: job.id }, 'failed to save failed story status');
    });
    job.status = 'failed';
    broadcast(job, { stage: 'error', error: job.error });
    throw error;
  }
}

function runJobGeneration(job: StoryJob, progressOptions: Parameters<InstanceType<typeof StoryOrchestrator>['generateFull']>[1]) {
  const orchestrator = createUserOrchestrator(job.tier, job.llmSettings);
  if (job.resumePayload) {
    return orchestrator.resumeFull(job.resumePayload, progressOptions);
  }

  if (!job.request) {
    throw new Error('Story job is missing a generation request.');
  }

  return orchestrator.generateFull(job.request, progressOptions);
}

function emitStoryPayload(
  job: StoryJob,
  storyPayload: StoryPayload,
  sent: { outline: boolean; chapters: Map<number, ClientChapter> },
) {
  if (!sent.outline) {
    sent.outline = true;
    broadcast(job, {
      stage: 'overview',
      title: storyPayload.title,
      concept: formatConcept(storyPayload),
    });
    broadcast(job, { stage: 'plan', plan: formatPlan(storyPayload) });
    broadcast(job, { stage: 'bible', bible: storyPayload.storyBible });
    broadcast(job, { stage: 'relationshipGraph', relationshipGraph: storyPayload.relationshipGraph });
  }

  for (const chapter of storyPayload.chapters) emitChapter(job, chapter, sent.chapters);
}

function emitChapter(job: StoryJob, chapter: Chapter, sent: Map<number, ClientChapter>) {
  const current = toClientChapter(chapter);
  const previous = sent.get(current.index);
  if (previous?.content === current.content && previous.title === current.title) return;
  sent.set(current.index, current);
  broadcast(job, { stage: 'chapter', chapter: current });
}

function broadcast(job: StoryJob, payload: StreamPayload) {
  job.events.push(payload);
  for (const client of job.clients) {
    client(payload);
  }
}

function normalizeOutlineRequest(config: z.infer<typeof StoryConfigSchema>): NormalizedOutlineRequest {
  const dramaBranch = config.niche === 'custom' ? config.customNiche.trim() : '';
  const linePreset = config.niche === 'custom' ? env.defaultLinePreset : config.niche;

  return NormalizedOutlineRequestSchema.parse({
    titleHint: config.title || undefined,
    linePreset,
    stylePreset: config.stylePreset || env.defaultStylePreset,
    outputLanguage: config.outputLanguage,
    audience: {
      genderFocus: 'female',
      ageBand: '18_34',
      market: 'global',
    },
    // Always apply the user's intensity slider, even when storyControls already
    // exists (e.g. after a prior Suggest populated it). Previously intensity was
    // only set inside the fallback branch, so a returning storyControls object
    // silently dropped the slider value.
    storyControls: {
      ...(config.storyControls ?? {
        betrayalType: 'hidden_relationship_replaced_by_fiancee',
        shameType: 'polite_class_exclusion',
        revengeMode: 'strategic_withdrawal_status_reversal',
        endingMode: 'bittersweet_dignity_first',
      }),
      intensity: config.intensity,
    },
    customCreativeInputs: dramaBranch
      ? { dramaBranch, stylePreset: config.stylePreset }
      : { stylePreset: config.stylePreset },
    settingSeed: config.seed || undefined,
    chapterCount: 15,
  });
}

function normalizeFullRequest(config: z.infer<typeof StoryConfigSchema>): NormalizedFullGenerateRequest {
  return NormalizedFullGenerateRequestSchema.parse({
    ...normalizeOutlineRequest(config),
    draftControls: {
      dialogueRatio: config.dialogueRatio,
      hookDensity: toHookDensity(config.hookDensity),
    },
  });
}

function toHookDensity(value: number): 'low' | 'medium' | 'high' {
  if (value < 0.34) {
    return 'low';
  }

  if (value < 0.67) {
    return 'medium';
  }

  return 'high';
}

async function listStylePresets() {
  const stylesRoot = path.join(projectRoot, 'presets', 'styles');
  const files = (await fs.readdir(stylesRoot)).filter((file) => file.endsWith('.json'));
  const presets = [];

  for (const file of files) {
    const raw = await fs.readFile(path.join(stylesRoot, file), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    presets.push({
      id: String(parsed.id ?? path.basename(file, '.json')),
      displayName: String(parsed.displayName ?? parsed.id ?? path.basename(file, '.json')),
      description: String(parsed.description ?? ''),
    });
  }

  return presets.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

function toClientChapter(chapter: Chapter): ClientChapter {
  return {
    index: chapter.chapterNumber,
    title: chapter.title,
    content: chapter.text,
  };
}

function formatConcept(storyPayload: StoryPayload) {
  return [
    `Nhan đề: ${storyPayload.title}`,
    `Tóm tắt một câu: ${storyPayload.concept.logline}`,
    `Lời hứa thể loại: ${storyPayload.concept.promise}`,
    `Xung đột: ${storyPayload.concept.conflictEngine}`,
  ].join('\n');
}

function formatPlan(storyPayload: StoryPayload) {
  return storyPayload.chapterPlan
    .map((chapter) => [
      `${chapter.chapterNumber}. ${chapter.title}`,
      `Nhịp chính: ${chapter.mainBeat}`,
      `Móc câu: ${chapter.hook}`,
      `Kết chương: ${chapter.endingBeat}`,
    ].join('\n'))
    .join('\n\n');
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof z.ZodError) {
    return reply.code(400).send({
      error: {
        code: 'validation_error',
        message: 'Dữ liệu gửi lên không hợp lệ.',
        issues: error.issues,
      },
    });
  }

  if (isAppError(error)) {
    return reply.code(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        details: error.details,
      },
    });
  }

  return reply.code(500).send({
    error: {
      code: 'unknown_error',
      message: error instanceof Error ? error.message : 'API gặp lỗi ngoài dự kiến.',
    },
  });
}

async function start() {
  if (env.supabaseUrl && env.supabaseServiceRoleKey) {
    await getStoryStore().markStaleRunningStoriesFailed();
  }

  await app.listen({ port: env.port, host: env.host });
  app.log.info(`Drama15 API listening on http://${env.host}:${env.port}`);

  startTelegramBot(app.log);
  // Announce that the API just came online (no-op if Telegram is unconfigured).
  void sendStatusReport(app.log);
}

process.on('SIGINT', () => {
  stopTelegramBot();
  void app.close().finally(() => process.exit(0));
});

process.on('SIGTERM', () => {
  stopTelegramBot();
  void app.close().finally(() => process.exit(0));
});

process.on('SIGTERM', () => {
  void app.close().finally(() => process.exit(0));
});

await start();
