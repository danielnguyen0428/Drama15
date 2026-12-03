import type { Chapter } from "../../types/story";

// Both reviewers need the opening and closing of every chapter to judge a handoff.
export function buildManuscriptDigest(chapters: Chapter[], maxChars: number): string {
  const ordered = [...chapters].sort((a, b) => a.chapterNumber - b.chapterNumber);
  const headers = ordered.map(c => `\n=== Chương ${c.chapterNumber}: ${c.title} ===\n`);
  let available = Math.max(0, Math.floor(maxChars) - headers.join("").length);
  let cap = 0;
  const lengths = ordered.map(c => c.text.length).sort((a, b) => a - b);
  for (let i = 0; i < lengths.length; i++) {
    cap = Math.floor(available / (lengths.length - i));
    if (lengths[i] > cap) break;
    available -= lengths[i];
  }
  const omission = "\n…[lược]…\n";
  return ordered.map((c, i) => {
    if (c.text.length <= cap) return headers[i] + c.text;
    if (cap <= omission.length) return headers[i] + c.text.slice(0, cap);
    const bodyBudget = cap - omission.length;
    const head = Math.floor(bodyBudget / 2);
    return headers[i] + c.text.slice(0, head) + omission + c.text.slice(-(bodyBudget - head));
  }).join("").slice(0, Math.max(0, maxChars));
}
