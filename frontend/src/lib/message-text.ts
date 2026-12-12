/** Text helpers shared between the message renderer and voice output. */

/** Remove <think> reasoning blocks so they are neither shown nor spoken. */
export function stripThinkTags(text: string): string {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, '');
  cleaned = cleaned.replace(/^[\s\S]*?<\/think>\s*/i, '');
  return cleaned.trim();
}

/**
 * Turn a (usually markdown) answer into text that sounds right when read aloud: no emphasis
 * markers, heading hashes, list bullets, link syntax, bare URLs or emoji, code blocks replaced
 * by a short note, and a pause after lines that lack final punctuation.
 */
export function toSpeakableText(text: string): string {
  let t = stripThinkTags(text);
  t = t.replace(/```[\s\S]*?```/g, ' (code block omitted). ');
  t = t.replace(/`([^`]*)`/g, '$1');
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  t = t.replace(/https?:\/\/\S+/g, '');
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');
  t = t.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '');
  t = t.replace(/\*{1,3}|~~/g, '');
  t = t.replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '');
  t = t.replace(/[\p{Extended_Pictographic}️‍]/gu, '');
  const lines = t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // Only separate multiple lines; a single line is spoken as written.
  const sentences =
    lines.length > 1 ? lines.map((l) => (/[.!?:;]$/.test(l) ? l : `${l}.`)) : lines;
  return sentences.join(' ').replace(/\s{2,}/g, ' ').trim();
}


/**
 * Split cumulative streamed text into stable, complete speech segments.
 * Keep offsets in the raw reply so rerenders cannot speak the same text twice.
 * Mask reasoning and code before finding sentence boundaries; never pronounce
 * an unfinished reasoning block, code fence, inline code or Markdown link.
 */
export function streamingSpeechChunks(
  text: string, offset: number, final = false, earlyFirst = false,
): { chunks: string[]; offset: number } {
  const rest = text.slice(offset);
  const orphanClose = rest.search(/<\/think>/i);
  if (orphanClose >= 0 && !/<think>/i.test(rest.slice(0, orphanClose))) {
    const afterClose = orphanClose + '</think>'.length;
    return streamingSpeechChunks(text, offset + afterClose, final, earlyFirst);
  }
  let masked = rest;
  let limit = rest.length;
  // Preserve UTF-16 offsets when masking protected spans.
  const hide = (pattern: RegExp) => {
    masked = masked.replace(pattern, (m) => ' '.repeat(m.length));
  };
  hide(/<think>[\s\S]*?<\/think>/gi);
  hide(/```[\s\S]*?```/g);
  hide(/`[^`\n]*`/g);
  hide(/\[[^\]\n]*\]\([^)\n]*\)/g);
  hide(/https?:\/\/[^\s]+/g);
  const incomplete = /<think(?:>|$)|<\/?(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$|```|`|\[/i.exec(masked);
  if (incomplete) limit = incomplete.index;
  const chunks: string[] = [];
  let start = 0;
  const boundary = /[.!?]+["'”’)\]]*(?=\s|$)/g;
  for (const m of masked.slice(0, limit).matchAll(boundary)) {
    const end = m.index! + m[0].length;
    if (!final && end === rest.length) break;
    if (end < rest.length && !/\s/.test(rest[end])) continue;
    const before = masked.slice(start, end);
    if (/\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\.$/i.test(before)
        || /(?:^|\s)\d+\.$/.test(before)
        || /(?:^|\s)[A-Za-z]\.$/.test(before)) continue;
    const spoken = toSpeakableText(rest.slice(start, end));
    if (spoken) chunks.push(spoken);
    start = end;
  }
  // For the first utterance only, prefer a natural clause break before a
  // long sentence completes. Never cut inside a word or protected span.
  if (earlyFirst && offset === 0 && start === 0 && !final) {
    const safe = masked.slice(0, limit);
    for (const m of safe.matchAll(/[,;:]\s+/g)) {
      const end = m.index! + 1;
      if (end < 45 || end > 120 || !/\s/.test(rest[end])) continue;
      const spoken = toSpeakableText(rest.slice(0, end));
      if (spoken.length >= 40) {
        chunks.push(spoken);
        start = end;
        break;
      }
    }
  }
  if (final) {
    // A malformed unfinished protected block is omitted, not spoken.
    const spoken = toSpeakableText(rest.slice(start, limit));
    if (spoken) chunks.push(spoken);
    start = rest.length;
  }
  return { chunks, offset: offset + start };
}
