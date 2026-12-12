import { describe, expect, it } from 'vitest';
import { toSpeakableText, streamingSpeechChunks } from './message-text';

describe('toSpeakableText', () => {
  it('removes emphasis markers so they are not read aloud', () => {
    expect(toSpeakableText('This is **very important** and *useful*.')).toBe(
      'This is very important and useful.',
    );
  });

  it('drops headings, bullets and numbering and pauses between lines', () => {
    const out = toSpeakableText('## Steps\n- first\n- second\n1. third');
    expect(out).toBe('Steps. first. second. third.');
  });

  it('keeps link text, drops URLs and inline code ticks', () => {
    expect(toSpeakableText('See [the docs](https://x.dev/a) and run `ls` now. https://x.dev')).toBe(
      'See the docs and run ls now.',
    );
  });

  it('replaces code blocks and removes emoji and think tags', () => {
    const out = toSpeakableText('<think>hmm</think>Done 😀\n```py\nprint(1)\n```');
    expect(out).toContain('code block omitted');
    expect(out).not.toMatch(/print|😀|think|hmm/);
  });

  it('keeps snake_case words intact', () => {
    expect(toSpeakableText('use file_read now')).toBe('use file_read now');
  });
});


describe('streamingSpeechChunks', () => {
  it('emits complete sentences only once and flushes the last fragment', () => {
    const first = streamingSpeechChunks('Hello, sir. How can I', 0);
    expect(first.chunks).toEqual(['Hello, sir.']);
    const next = streamingSpeechChunks('Hello, sir. How can I help?', first.offset);
    expect(next.chunks).toEqual([]);
    const end = streamingSpeechChunks('Hello, sir. How can I help?', next.offset, true);
    expect(end.chunks).toEqual(['How can I help?']);
  });
  it('does not read unfinished thinking blocks', () => {
    expect(streamingSpeechChunks('<think>Private reasoning. More', 0).chunks).toEqual([]);
    expect(streamingSpeechChunks('<think>Private reasoning.</think> Ready, sir. Next', 0).chunks).toEqual(['Ready, sir.']);
  });
  it('does not split abbreviations and keeps decimal numbers intact', () => {
    expect(streamingSpeechChunks('Dr. Smith measured 3.5 volts. Next', 0).chunks).toEqual(['Dr. Smith measured 3.5 volts.']);
  });
});
