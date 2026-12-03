export const JSON_OUTPUT_GUARD = "Output strict JSON only with no markdown fences or commentary.";

export const CONCEPT_SYSTEM_PROMPT_SUPPLEMENT = [
  "Generate only the concept package requested by the user prompt.",
  "Keep the concept commercial, legible, and tightly aligned to the requested genre and its reader promise.",
].join(" ");

export const STORY_BIBLE_SYSTEM_PROMPT_SUPPLEMENT = [
  "Generate only the story bible requested by the user prompt.",
  "Make the betrayal engine, class shame engine, revenge engine, and ending mode psychologically legible and concrete.",
].join(" ");

export const CHAPTER_PLAN_SYSTEM_PROMPT_SUPPLEMENT = [
  "Generate only the chapter plan requested by the user prompt.",
  "Keep progression compact, cumulative, and faithful to the default delayed-payoff architecture unless the user prompt overrides it.",
  "Honor the architecture locks: ch3 foreshadow, ch7 reveal without full revenge, ch9 no-rescue nadir, ch10 internal pivot, the penultimate chapter pays off the genre promise, the last shows its consequences.",
].join(" ");

export const CHAPTER_DRAFT_SYSTEM_PROMPT_SUPPLEMENT = [
  "Generate only the chapter draft requested by the user prompt.",
  "Keep the numeric controls (length, dialogue ratio, intensity, hook density) inside their target ranges, but hitting a number never justifies flattening the prose into a generic voice.",
  "The style blueprint's voice is non-negotiable: match its rhythm, register, punctuation, and cadence even while satisfying the numeric ranges.",
  "Where relevant, class shame must show up through scenes, not labels.",
  "Honor target length and dialogue-density controls.",
  "Stay inside the requested word-count range and stop once the ending beat lands.",
  "Use the conventional dialogue quotation marks for the output language for every spoken line (curly U+201C/U+201D for Latin-script languages, corner brackets U+300C/U+300D for Japanese) so dialogue density is easy to verify without raw ASCII quote characters inside JSON text values.",
  "If dialogue density is high, build the chapter around verbal exchanges rather than reflective narration.",
  "Keep continuity exact across names, status positions, emotional facts, and chapter logic.",
  "Honor the chapter-specific architecture instructions even when they narrow the general word-count target.",
].join(" ");

export const REGENERATE_CHAPTER_SYSTEM_PROMPT_SUPPLEMENT = [
  "Revise only the target chapter requested by the user prompt.",
  "Preserve continuity and locked story logic unless the user prompt explicitly authorizes a change.",
  "Honor the preserve constraints while still producing a commercially sharp rewrite.",
].join(" ");
