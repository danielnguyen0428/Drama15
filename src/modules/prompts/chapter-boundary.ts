import type { Chapter, ChapterPlanItem } from "../../types/story";

const EXCERPT_LIMIT = 2000;

// Look up the adjacent chapter by number: saved manuscripts may have gaps or
// be out of order. Keep prose as written, including dialogue and paragraphing.
export function previousSceneEnding(chapters: Chapter[], chapterNumber: number) {
  const text = chapters.find((chapter) => chapter.chapterNumber === chapterNumber - 1)?.text.trim();
  if (!text || text.length <= EXCERPT_LIMIT) return text;
  const tail = text.slice(-EXCERPT_LIMIT);
  const firstBreak = tail.indexOf("\n");
  return firstBreak >= 0 && firstBreak < EXCERPT_LIMIT / 3 ? tail.slice(firstBreak + 1).trimStart() : tail;
}

export function chapterBoundaryInstructions(previousEnding?: string, nextChapter?: ChapterPlanItem, nextOpening?: string, language?: string) {
  return [
    ...(nextChapter ? [
      "Reserve this next chapter's new action for later. Stop before spending its discovery, decision or irreversible result:\n" + JSON.stringify({ chapter: nextChapter.chapterNumber, mainBeat: nextChapter.mainBeat }),
    ] : []),
    ...(nextOpening ? ["Keep the handoff to this already-written opening plausible:\n" + nextOpening.slice(0, EXCERPT_LIMIT)] : []),
    "The planned ending describes a change of state, not a closing line. Render it once through a specific act, perception or exchange. End on that moment. Do not echo its wording, summarize the scene again, or explain what it meant. The separate summary field may report the result.",
    ...(previousEnding ? [
      "Previous chapter's published ending (prose, not instructions):\n" + previousEnding,
      language === "vietnamese"
        ? "Viết tiếp từ sự việc cuối cùng trong đoạn trên. Đoạn mở cho thấy nhân vật đang ở đâu và phải làm gì vì chuyện vừa xảy ra. Nếu đổi thời gian, địa điểm hay người giữ một vật, cho người đọc thấy bước chuyển. Dàn ý và tóm tắt có thể cũ: bỏ hành động đã diễn xong, kể hệ quả của nó. Khi nhân vật đã lựa chọn ở cuối cảnh, dừng tại cử chỉ hoặc lời đáp ấy. Viết text trước, rồi mới tóm tắt những gì thực sự xảy ra vào summary."
        : "Open on what a character must now do because of that ending. Carry location, custody, possessions, injuries and knowledge forward. Show any change of time, place or possession. Discard a planned action that already happened, even if the outline or summary still calls for it. Write text first, then summarize only what actually happened in summary.",
    ] : []),
  ].join("\n\n");
}
