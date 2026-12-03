import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { previousSceneEnding, chapterBoundaryInstructions } from '../../../src/modules/prompts/chapter-boundary';
import { activeStoryGenre, genreClimaxInstruction } from '../../../src/modules/prompts/niche-spine';
import { buildChapterDraftPrompt, buildChapterPlanPrompt, buildConceptPrompt, buildStoryBiblePrompt } from '../../../src/modules/prompts/story-prompts';
import { repeatsEnactedEnding, repeatsPreviousClosingPassage } from '../../../src/modules/core-pipeline/validators/explanatory-coda';
import { buildManuscriptDigest } from '../../../src/modules/postprocessors/manuscript-digest';
import { AddressRegisterSchema } from '../../../src/schemas/story';
import { normalizeOutlineRequest, summarizeChapter } from '../../../src/modules/validators/story-validator';
import { analyzeHookDensity } from '../../../src/modules/prompts/draft-controls-scaling';
import { createPhraseReuseIndex, indexChapter } from '../../../src/modules/core-pipeline/validators/phrase-reuse-tracker';
import { analyzeChapterQuality, hasOnlySoftChapterQualityFailures } from '../../../src/modules/validators/chapter-quality';
import { PresetLoader } from '../../../src/modules/presets/preset-loader';
import type { Chapter, ChapterPlanItem, StoryBible } from '../../../src/types/story';

process.env.DRAMA15_ASSET_ROOT ??= fileURLToPath(new URL('../../../', import.meta.url));

test('adjacent manuscript prose outranks a stale summary on resume and never borrows the last array element', () => {
  const chapters = [
    { chapterNumber: 16, text: 'Already drafted later.' },
    { chapterNumber: 14, text: 'A'.repeat(2200) + '\nCảnh sát đã đưa nghi phạm lên xe.', summary: 'Cảnh sát sắp đến.' },
  ] as Chapter[];
  assert.equal(previousSceneEnding(chapters, 1), undefined);
  assert.equal(previousSceneEnding(chapters, 14), undefined);
  assert.ok(previousSceneEnding(chapters, 15)!.endsWith('Cảnh sát đã đưa nghi phạm lên xe.'));
  assert.ok(previousSceneEnding(chapters, 15)!.length <= 2000);
  const next = { chapterNumber: 16, mainBeat: 'Nhận diện người làm giả sổ tàu.' } as ChapterPlanItem;
  const boundary = chapterBoundaryInstructions(previousSceneEnding(chapters, 15), next);
  assert.match(boundary, /đã đưa nghi phạm lên xe/);
  assert.match(boundary, /Nhận diện người làm giả/);
  assert.doesNotMatch(boundary, /sắp đến/);
});

test('ask for repair only when an outline ending also repeats enacted words', () => {
  const plan = 'Gia Lâm nói trước hội đồng rằng Khánh Vy đã cứu tất cả, nhưng cô không nhìn anh.';
  assert.ok(repeatsEnactedEnding('“Khánh Vy đã cứu tất cả!”\nCô cầm túi lên.\n' + plan, plan));
  assert.equal(repeatsEnactedEnding('Cô ngồi xuống.\n' + plan, plan), false);
  assert.equal(repeatsEnactedEnding('“Khánh Vy đã cứu tất cả!”\nCô cầm túi lên.', plan), false);
  assert.equal(repeatsEnactedEnding(plan, undefined), false);
});

test('a complete copy of another chapter cannot pass on the soft-failure allowance', () => {
  const index = createPhraseReuseIndex();
  const text = 'Mai bước xuống xe. Chiếc chìa khóa vẫn nằm trong túi áo.';
  indexChapter(index, 1, text);
  const metrics = analyzeChapterQuality(text.toUpperCase(), { hookDensity: 'low', dialogueRatio: 0.4 }, 'vietnamese', 2, undefined, undefined, index, { totalChapters: 15, endingBeat: 'Tìm người giữ chìa.' });
  assert.ok(metrics.failures.some(f => f.includes('duplicates chapter 1')));
  assert.equal(hasOnlySoftChapterQualityFailures(metrics), false);
});

test('replaying a previous closing passage blocks publication, a single returning image or quotation does not', () => {
  const image = 'Bàn tay cô run nhẹ.';
  const ending = image + ' Nhưng trong lòng, niềm tin thầm lặng đang lớn dần.\n\nCô biết: ngày mai, trận chiến thực sự mới bắt đầu.';
  const next = 'Trên cầu tàu, cô xé lá thư.\n\n' + ending + '\nTiếng còi vang lên.';
  assert.equal(repeatsPreviousClosingPassage(next, ending), true);
  assert.equal(repeatsPreviousClosingPassage(image, ending), false);
  assert.equal(repeatsPreviousClosingPassage(next, undefined), false);
  const quoted = '“Bàn tay cô vẫn còn run nhẹ khi cầm lấy phong thư.”\n“Chiếc thuyền đã đi qua hết mấy dãy nhà bên bờ sông rồi.”';
  assert.equal(repeatsPreviousClosingPassage(quoted, quoted), false);
  const metrics = analyzeChapterQuality(next, { hookDensity: 'low', dialogueRatio: 0.4 }, 'vietnamese', 14, undefined, undefined, undefined,
    { totalChapters: 15, endingBeat: 'Một lựa chọn mới.', previousEnding: ending });
  assert.ok(metrics.failures.some(f => f.includes('copies consecutive sentences')));
  assert.equal(hasOnlySoftChapterQualityFailures(metrics), false);
});

test('a capped manuscript review keeps the handoff and the final scene of every chapter', () => {
  const chapters = Array.from({ length: 17 }, (_, i) => ({ chapterNumber: i + 1, title: 'Trên tàu', summary: '',
    text: 'MỞ ' + (i + 1) + ' ' + 'mưa '.repeat(i === 0 ? 1 : 1000) + ' KẾT ' + (i + 1) }));
  const digest = buildManuscriptDigest(chapters.reverse(), 6000);
  assert.ok(digest.length <= 6000);
  for (const chapter of chapters) {
    assert.ok(digest.includes('MỞ ' + chapter.chapterNumber + ' '));
    assert.ok(digest.includes(' KẾT ' + chapter.chapterNumber + '\n') || digest.endsWith(' KẾT ' + chapter.chapterNumber));
  }
  assert.ok(digest.includes(chapters.at(-1)!.text));
});

test('model address shorthand preserves who uses each term and rejects empty terms', () => {
  const input = { selfReference: 'tôi', toOthers: { Mai: 'chị', Lan: { call: 'em', notes: 'khi ở nhà' } } };
  assert.deepEqual(AddressRegisterSchema.parse(input).toOthers, { Mai: { call: 'chị' }, Lan: input.toOthers.Lan });
  assert.equal(AddressRegisterSchema.safeParse({ ...input, toOthers: { Mai: ' ' } }).success, false);
});

test('a copied plan sentence with no evidence in the prose cannot enter chapter memory', () => {
  const ending = 'Gia Bảo quỳ xuống xin lỗi, nhưng Bảo Châu quay lưng bước đi.';
  const text = 'Gia Bảo đứng ở đầu hành lang. Áo khoác tuột khỏi tay anh.';
  const fact = 'Áo khoác của Bảo rơi xuống nền.';
  const chapter = { chapterNumber: 14, title: 'Hành lang', text, summary: fact + ' Lê ' + ending };
  assert.equal(summarizeChapter(chapter, ending), fact);
  assert.equal(summarizeChapter({ ...chapter, summary: ending }, ending), text);
  assert.equal(summarizeChapter({ ...chapter, text: text + ' Bảo Châu quay lưng đi.' }, ending), fact);
  assert.equal(summarizeChapter({ ...chapter, text: 'Gia Bảo quỳ xuống nói lời xin lỗi. Bảo Châu quay lưng đi.' }, ending), chapter.summary);
  assert.equal(summarizeChapter({ ...chapter, summary: fact }, ending), fact);
});

test('custom and mixed genres resolve their own promise regardless of the configured default', () => {
  const genre = activeStoryGenre({ linePreset: 'billionaire_rich_poor_romance', customCreativeInputs: { dramaBranch: 'Bí ẩn / sinh tồn' } });
  assert.match(genreClimaxInstruction(genre), /test an inference/);
  assert.match(genreClimaxInstruction(genre), /terrain/);
  assert.match(genreClimaxInstruction('thanh xuân vườn trường'), /between peers/);
  assert.match(genreClimaxInstruction('tâm linh'), /supernatural rule/);
  assert.match(genreClimaxInstruction('genre completely new'), /specific genre promise/);
});

test('a style example cannot plant props in the premise, character bible, or mystery solution', async () => {
  const presets = new PresetLoader();
  const request = normalizeOutlineRequest({ outputLanguage: 'vietnamese', customCreativeInputs: { dramaBranch: 'Bí ẩn' } });
  const style = await presets.loadStylePreset('dinh_mac_romantic_suspense_blueprint');
  const params = { request, linePreset: await presets.loadLinePreset(request.linePreset),
    stylePreset: { ...style, voiceExemplars: ['chiếc chuông bằng ngọc'], imageryPalette: ['chiếc chuông bằng ngọc'] },
    concept: { title: 'Bến sông', titleCandidates: [], logline: 'Một người mất tích.', promise: 'Giải vụ án.', conflictEngine: 'Lời khai mâu thuẫn.' },
    storyBible: { heroine: { name: 'Mai' }, rival: { name: 'Lan' }, betrayer: { name: 'An' } } as StoryBible };
  const plan = buildChapterPlanPrompt(params);
  for (const prompt of [buildConceptPrompt(params), buildStoryBiblePrompt(params), plan]) {
    assert.doesNotMatch(prompt.userPrompt, /chiếc chuông bằng ngọc/);
    assert.ok(prompt.userPrompt.includes(style.id));
  }
  assert.match(plan.userPrompt, /decisive act and its observable result into mainBeat/);
  assert.match(plan.userPrompt, /test an inference against a clue/);
});

test('chapter 16 of 17 is a climax and chapter 17 only carries its consequences', async () => {
  const stylePreset = await new PresetLoader().loadStylePreset('dinh_mac_romantic_suspense_blueprint');
  const bible = { heroine: { name: 'Mai' }, betrayer: { name: 'Tuấn' }, rival: { name: 'My' } } as StoryBible;
  const params = { storyGenre: 'Bí ẩn', totalChapters: 17, storyBible: bible, previousChapterSummaries: [],
    previousSceneEnding: 'Hai chiếc xe đã rời bến.', draftControls: { dialogueRatio: 0.56, hookDensity: 'medium' as const },
    outputLanguage: 'vietnamese' as const, stylePreset };
  const prompt = (n: number) => buildChapterDraftPrompt({ ...params, chapterPlanItem: { chapterNumber: n, endingBeat: 'Lộ danh tính.' } as ChapterPlanItem });
  assert.match(prompt(16).userPrompt, /genre_climax/);
  assert.match(prompt(16).userPrompt, /Hai chiếc xe đã rời bến/);
  assert.match(prompt(16).systemPrompt, /test an inference/);
  assert.match(prompt(17).userPrompt, /climax_aftershock_new_equilibrium/);
  assert.doesNotMatch(prompt(16).userPrompt, /withholds resolution|strong closing hook/);
  assert.doesNotMatch(prompt(16).userPrompt, /openingState/);
  assert.ok(prompt(16).userPrompt.indexOf('Hai chiếc xe đã rời bến') < prompt(16).userPrompt.indexOf('Target chapter plan item'));
  assert.doesNotMatch(prompt(16).userPrompt, /Camera góc đông|bảng trắng/);
  assert.match(prompt(16).userPrompt, /câu rõ cho suy luận/);
  const scene = 'Có tiếng gõ.\n\nAi đấy?\n\nTiếng gõ tắt.\n\nMai đặt chìa khóa lên tay mẹ rồi thong thả đi xuống hết hai nhịp cầu thang.';
  assert.equal(analyzeHookDensity(scene, 'high', 15, 17).meetsTarget, false);
  assert.equal(analyzeHookDensity(scene, 'high', 16, 17).meetsTarget, true);
  assert.equal(analyzeHookDensity(scene, 'high', 17, 17).meetsTarget, true);
});

test('continuity validator requires evidence in both adjacent chapters before reporting a reset', async () => {
  const { validateConsistency } = await import('../../../src/modules/core-pipeline/character-consistency');
  const { createEmptyMemoryStore } = await import('../../../src/modules/core-pipeline/character-memory-store');
  const { RouterClient } = await import('../../../src/modules/router/router-client');
  const before = 'Hai chiếc xe đã đưa nghi phạm về đồn.';
  const after = 'Ở bến tàu, nghi phạm lại bị còng lần đầu.';
  const router = new RouterClient();
  const violation = { type: 'scene_state_reset', severity: 'critical', characterName: 'An',
    excerpt: 'nghi phạm lại bị còng lần đầu', contradictedFact: 'đã đưa nghi phạm về đồn' };
  router.generateJson = async <T>(p: { userPrompt: string; model: string }) => {
    assert.equal(p.model, 'chosen-model');
    assert.ok(p.userPrompt.includes(before));
    return { modelUsed: 'test', data: { violations: [{ ...violation, type: 'SCENE_STATE_RESET', severity: 'CRITICAL', excerpt: ' ' + violation.excerpt }, { ...violation, contradictedFact: 'lời trích tự bịa' }] } as T };
  };
  const bible = { heroine: {}, betrayer: {}, rival: {} } as StoryBible;
  const result = await validateConsistency(after, 14, bible, createEmptyMemoryStore(), router, before, 'chosen-model');
  assert.deepEqual(result.violations, [violation]);
});

test('read a complete repair with padded JSON keys, prefer the canonical field, still reject an empty chapter', async () => {
  const { validateChapterDraft } = await import('../../../src/modules/validators/story-validator');
  const prose = 'Chiếc xe đi khỏi bến. '.repeat(15).trim();
  const chapter = { chapterNumber: 14, ' title': 'Lời khai', ' summary': 'Xe đã rời bến.', ' text': prose };
  assert.equal(validateChapterDraft(chapter, 14).text, prose);
  assert.equal(validateChapterDraft(chapter, 14).title, 'Lời khai');
  assert.equal(validateChapterDraft({ ...chapter, text: prose + ' Hết.' }, 14).text, prose + ' Hết.');
  assert.throws(() => validateChapterDraft({ ...chapter, text: 'Cô' }, 14), /too short/);
});
