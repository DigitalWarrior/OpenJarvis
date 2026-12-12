import { create } from 'zustand';
import { synthesizeSpeech, fetchTtsHealth } from './api';
import { toSpeakableText, streamingSpeechChunks } from './message-text';

export type TtsState = 'idle' | 'loading' | 'speaking';

/**
 * Voice output is a single shared resource: one utterance at a time, for the
 * whole app. The state lives in one store rather than per component, because a
 * per-component hook would give every message its own audio element -- two
 * replies would then talk over each other, and autoplay would make that the
 * normal case rather than the exception.
 */
interface TtsStore {
  state: TtsState;
  /** id of the message currently loading or speaking, if any. */
  speakingId: string | null;
  error: string | null;
  /** Message whose read-aloud attempt failed, if any. */
  errorId: string | null;
  /** null until the health probe has answered. */
  available: boolean | null;
  /** Last message spoken by autoplay, so a re-render never repeats it. */
  autoSpokenId: string | null;
  speak: (id: string, text: string) => Promise<void>;
  stop: () => void;
  beginStream: (id: string, timing?: VoiceTiming) => void;
  appendStream: (id: string, chunks: string[], finished?: boolean) => void;
  warmUp: () => void;
  ensureHealth: () => Promise<void>;
  markAutoSpoken: (id: string) => void;
}

// Playback handles are not render state -- keeping them out of the store avoids
// re-rendering every subscriber when an audio element is swapped.
let audio: HTMLAudioElement | null = null;
let objectUrl: string | null = null;
let controller: AbortController | null = null;
let token = 0;
let healthProbe: Promise<void> | null = null;
let warmup: Promise<void> | null = null;
let warmed = false;
export type VoiceTiming = (event: string) => void;
type SpeechStream = { id: string; mine: number; queue: string[]; finished: boolean; pumping: boolean; pending: Promise<Blob | null> | null; timing?: VoiceTiming; submitted: number; played: number };

/** Request-local text feeder; never depends on React rendering or effects. */
export function createSpeechFeeder(id: string, timing?: VoiceTiming) {
  let offset = 0;
  let finished = false;
  let started = false;
  useTtsStore.getState().beginStream(id, timing);
  return {
    push(text: string, final = false) {
      if (finished) return;
      const next = streamingSpeechChunks(text, offset, final, !started);
      offset = next.offset;
      if (next.chunks.length && !started) {
        started = true;
        timing?.(`First speech segment ready (${next.chunks[0].length} chars)`);
      }
      if (final) {
        finished = true;
        useTtsStore.getState().markAutoSpoken(id);
      }
      if (next.chunks.length || final) useTtsStore.getState().appendStream(id, next.chunks, final);
    },
  };
}
let stream: SpeechStream | null = null;

/** Only a stream ending in the active conversation may trigger autoplay. */
export function shouldAutoplayFinishedReply(
  previousStreamingConversationId: string | null,
  activeId: string | null,
  streamIsActive: boolean,
  lastMessage: { id: string; role: string } | undefined,
  autoSpokenId: string | null,
): boolean {
  return previousStreamingConversationId !== null
    && previousStreamingConversationId === activeId
    && !streamIsActive
    && lastMessage !== undefined
    && lastMessage.role === 'assistant'
    && lastMessage.id !== autoSpokenId;
}

function teardown(): void {
  stream = null;
  releaseAudio();
  if (controller) {
    controller.abort();
    controller = null;
  }
}

function releaseAudio(): void {
  if (audio) {
    // Detach first: clearing src re-runs the media load algorithm, which fails
    // on an empty source and dispatches an `error` event. With the handler
    // still attached that surfaces as a bogus "Playback failed" after every
    // successful utterance.
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.src = '';
    audio = null;
  }
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
}

export const useTtsStore = create<TtsStore>((set, get) => ({
  state: 'idle',
  speakingId: null,
  error: null,
  errorId: null,
  available: null,
  autoSpokenId: null,

  ensureHealth: () => {
    if (healthProbe) return healthProbe;
    healthProbe = fetchTtsHealth()
      .then((health) => {
        set({ available: health.available });
        if (!health.available) healthProbe = null;
      })
      .catch(() => {
        set({ available: false });
        healthProbe = null;
      });
    return healthProbe;
  },

  markAutoSpoken: (id: string) => set({ autoSpokenId: id }),

  warmUp: () => {
    if (warmed || warmup || stream || get().state !== 'idle') return;
    warmup = (async () => {
      await get().ensureHealth();
      if (get().available !== true || stream || get().state !== 'idle') return;
      // Discard this audio: only prime the backend's cached voice/model.
      await synthesizeSpeech('Ready, sir.');
      warmed = true;
    })().catch(() => {}).finally(() => { warmup = null; });
  },

  beginStream: (id: string, timing?: VoiceTiming) => {
    token += 1;
    teardown();
    controller = new AbortController();
    stream = { id, mine: token, queue: [], finished: false, pumping: false, pending: null, timing, submitted: 0, played: 0 };
    set({ state: 'idle', speakingId: null, error: null, errorId: null });
  },

  appendStream: (id: string, chunks: string[], finished = false) => {
    const session = stream;
    if (!session || session.id !== id || session.finished) return;
    session.queue.push(...chunks.filter((chunk) => chunk.trim()));
    session.finished = finished;
    // If already playing, prefetch one next chunk, not the entire queue.
    if (session.pumping && audio && !session.pending && session.queue.length) {
      session.pending = prefetch(session);
    }
    void pumpStream(session);
  },

  speak: async (id: string, text: string) => {
    const trimmed = toSpeakableText(text);
    if (!trimmed) return;

    // Bump before teardown so a synthesis still in flight is both aborted and
    // fenced off by the token, even if the abort loses the race.
    token += 1;
    const mine = token;
    teardown();
    set({ state: 'loading', speakingId: id, error: null, errorId: null });

    const ac = new AbortController();
    controller = ac;

    try {
      const blob = await synthesizeSpeech(trimmed, { signal: ac.signal });
      if (mine !== token) return;

      const url = URL.createObjectURL(blob);
      objectUrl = url;
      const el = new Audio(url);
      audio = el;

      el.onended = () => {
        if (mine !== token) return;
        teardown();
        set({ state: 'idle', speakingId: null });
      };
      el.onerror = () => {
        if (mine !== token) return;
        teardown();
        set({ state: 'idle', speakingId: null, error: 'Playback failed', errorId: id });
      };

      await el.play();
      if (mine === token) set({ state: 'speaking', speakingId: id });
    } catch (err) {
      if (mine !== token) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      teardown();
      set({
        state: 'idle',
        speakingId: null,
        error: err instanceof Error ? err.message : 'Speech synthesis failed',
        errorId: id,
      });
    }
  },

  stop: () => {
    token += 1;
    teardown();
    set({ state: 'idle', speakingId: null, error: null, errorId: null });
  },
}));

/** Test seam: reset module-level playback handles between cases. */
export function __resetTtsForTests(): void {
  teardown();
  token = 0;
  healthProbe = null;
  warmup = null;
  warmed = false;
  useTtsStore.setState({
    state: 'idle',
    speakingId: null,
    error: null,
    errorId: null,
    available: null,
    autoSpokenId: null,
  });
}


function isCurrent(session: SpeechStream): boolean {
  return stream === session && token === session.mine;
}

// Resolve errors to null immediately so an ahead-of-playback request cannot
// cause an unhandled rejection. The pump reports errors for the active reply.
function prefetch(session: SpeechStream): Promise<Blob | null> {
  const text = session.queue.shift();
  if (!text || !controller) return Promise.resolve(null);
  const signal = controller.signal;
  const number = ++session.submitted;
  if (number === 1) session.timing?.('First TTS request submitted');
  return synthesizeSpeech(text, { signal }).then((blob) => {
    if (isCurrent(session) && number === 1) session.timing?.('First audio received');
    return blob;
  }).catch((err: unknown) => {
    if (isCurrent(session)) session.timing?.(`TTS failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
}

async function pumpStream(session: SpeechStream): Promise<void> {
  if (session.pumping || !isCurrent(session)) return;
  session.pumping = true;
  const set = useTtsStore.setState;
  try {
    // Synthesis itself resolves the backend. Do not put a separate health
    // request on the critical path (it can be queued behind model loading).
    while (isCurrent(session)) {
      if (!session.pending && !session.queue.length) {
        if (session.finished) teardown();
        set({ state: 'idle', speakingId: null });
        return;
      }
      set({ state: 'loading', speakingId: session.id });
      const pending = session.pending ?? prefetch(session);
      session.pending = pending;
      const blob = await pending;
      if (!isCurrent(session)) return;
      session.pending = null;
      if (!blob) throw new Error('Speech synthesis failed');
      set({ available: true });
      releaseAudio();
      const url = URL.createObjectURL(blob);
      objectUrl = url;
      const el = new Audio(url);
      audio = el;
      // A cancellation resolves the playback wait even if the media element
      // never emits ended after being paused.
      const signal = controller!.signal;
      const ended = new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          signal.removeEventListener('abort', abort);
          resolve(ok);
        };
        const abort = () => finish(false);
        signal.addEventListener('abort', abort, { once: true });
        el.onended = () => finish(true);
        el.onerror = () => finish(false);
      });
      // Start the next synthesis while this sentence is being played.
      if (session.queue.length) session.pending = prefetch(session);
      const number = ++session.played;
      if (number === 1) session.timing?.('First audio play requested');
      await el.play();
      if (!isCurrent(session)) return;
      if (number === 1) session.timing?.('First audio playback started');
      set({ state: 'speaking', speakingId: session.id });
      const ok = await ended;
      if (!isCurrent(session)) return;
      if (!ok) throw new Error('Playback failed');
      releaseAudio();
    }
  } catch (err) {
    if (!isCurrent(session)) return;
    teardown();
    set({ state: 'idle', speakingId: null,
      error: err instanceof Error ? err.message : 'Speech synthesis failed',
      errorId: session.id });
  } finally {
    session.pumping = false;
    if (isCurrent(session) && (session.pending || session.queue.length || session.finished)) {
      void pumpStream(session);
    }
  }
}
