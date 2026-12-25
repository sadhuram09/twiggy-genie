import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Browser speech input and output for the Genie composer (M7A).
 *
 * - Recognition uses the browser's Web Speech API. It starts only when the user presses the
 *   microphone button (the browser then asks for microphone permission) and never sends: the
 *   transcript goes into the editable message box and the user presses Send.
 * - Some browsers (Chrome, Edge, Safari) send the audio to their own speech service; Twiggy's
 *   server never receives audio, only the text the user chooses to send.
 * - Read-aloud uses speechSynthesis, off until the user turns it on.
 */

export type VoiceLang = 'en-IN' | 'hi-IN';
export const VOICE_LANGS: { id: VoiceLang; label: string }[] = [
  { id: 'en-IN', label: 'English (India)' },
  { id: 'hi-IN', label: 'हिन्दी / Hinglish' },
];
export type VoiceState = 'unsupported' | 'idle' | 'starting' | 'listening' | 'processing' | 'error';

interface RecognitionResultList {
  length: number;
  [i: number]: { isFinal: boolean; 0: { transcript: string } };
}
interface RecognitionEvent {
  resultIndex: number;
  results: RecognitionResultList;
}
interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onaudioend: (() => void) | null;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => RecognitionLike;

export function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function synthesisAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

const ERROR_TEXT: Record<string, string> = {
  'not-allowed':
    'Microphone permission was denied. You can allow it in the browser’s site settings, or type instead.',
  'service-not-allowed':
    'This browser does not allow speech recognition here. Please type instead.',
  'no-speech': 'No speech was heard. Press the microphone and try again.',
  'audio-capture': 'No microphone was found.',
  network: 'The browser’s speech service could not be reached. Please type instead.',
  'language-not-supported': 'This browser cannot recognise that language. Try English (India).',
};

/**
 * Speech-to-text. `onText(base + transcript)` is called with live (interim) and final text, so
 * the message box shows what was heard and stays editable. Nothing is ever sent from here.
 */
export function useSpeechInput(onText: (text: string) => void) {
  const [state, setState] = useState<VoiceState>(() =>
    recognitionCtor() ? 'idle' : 'unsupported',
  );
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<RecognitionLike | null>(null);

  const stop = useCallback(() => {
    rec.current?.stop();
  }, []);

  const start = useCallback(
    (lang: VoiceLang, base: string) => {
      const Ctor = recognitionCtor();
      if (!Ctor) {
        setState('unsupported');
        return;
      }
      rec.current?.abort();
      const r = new Ctor();
      r.lang = lang;
      r.interimResults = true;
      r.continuous = false;
      r.maxAlternatives = 1;
      const prefix = base.trim() ? `${base.trim()} ` : '';
      let finalText = '';
      r.onstart = () => setState('listening');
      r.onaudioend = () => setState('processing');
      r.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          if (!res) continue;
          if (res.isFinal) finalText += res[0].transcript;
          else interim += res[0].transcript;
        }
        onText((prefix + finalText + interim).slice(0, 2000));
      };
      r.onerror = (e) => {
        if (e.error === 'aborted') return;
        setError(ERROR_TEXT[e.error] ?? 'Speech recognition stopped. Please type instead.');
        setState('error');
      };
      r.onend = () => {
        rec.current = null;
        setState((s) => (s === 'error' ? 'error' : 'idle'));
      };
      rec.current = r;
      setError(null);
      setState('starting');
      try {
        r.start();
      } catch {
        setError('Speech recognition could not start. Please type instead.');
        setState('error');
      }
    },
    [onText],
  );

  useEffect(() => () => rec.current?.abort(), []);
  return { state, error, start, stop };
}

/** Plain text for speaking: no markdown symbols, ids or URLs. */
export function speakable(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\[(D|R)\d+\]|\((D|R)\d+\)/g, '')
    .replace(/[*_#`>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
}

/** Text-to-speech for assistant replies; `speak` is a no-op while muted. */
export function useSpeechOutput() {
  const supported = synthesisAvailable();
  const [enabled, setEnabled] = useState(false);
  const [speaking, setSpeaking] = useState(false);

  const cancel = useCallback(() => {
    if (!supported) return;
    window.speechSynthesis.cancel();
    setSpeaking(false);
  }, [supported]);

  const speak = useCallback(
    (text: string, lang: VoiceLang) => {
      if (!supported || !enabled) return;
      const clean = speakable(text);
      if (!clean) return;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(clean);
      u.lang = lang;
      u.onend = () => setSpeaking(false);
      u.onerror = () => setSpeaking(false);
      setSpeaking(true);
      window.speechSynthesis.speak(u);
    },
    [supported, enabled],
  );

  const toggle = useCallback(() => {
    setEnabled((on) => {
      if (on && supported) window.speechSynthesis.cancel();
      return !on;
    });
    setSpeaking(false);
  }, [supported]);

  useEffect(() => () => (supported ? window.speechSynthesis.cancel() : undefined), [supported]);
  return { supported, enabled, speaking, speak, cancel, toggle };
}
