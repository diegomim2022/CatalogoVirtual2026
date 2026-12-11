// ============================================
// SUBSISTEMA DE VOZ UNIVERSAL (STT + TTS FLUIDO)
// - STT universal: MediaRecorder + detección de silencio -> Worker (/stt)
//   con fallback automático a SpeechRecognition nativo.
// - TTS fluido: Audio neuronal MP3 (/tts) con caché en memoria y
//   fallback optimizado en navegador (sin cortes ni tartamudeo).
// ============================================

const VOICE_LANGS = ['es-CO', 'es-ES', 'es'];
const MAX_TTS_CACHE = 30;
const SILENCE_THRESHOLD_RMS = 0.018;
const SILENCE_HOLD_MS = 1400;
const MAX_RECORD_MS = 14000;

export function prepareTextForSpeech(rawText) {
  if (!rawText) return '';
  let text = String(rawText)
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\*\*/g, '')
    .replace(/\*/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')
    .replace(/\(s\)/gi, 's')
    .replace(/\(es\)/gi, 'es')
    .replace(/\$\s?(\d{1,3}(?:\.\d{3})+)\s*(?:COP)?/gi, (_, num) => {
      const cleanNum = Number(num.replace(/\./g, ''));
      if (!Number.isNaN(cleanNum) && cleanNum >= 1000 && cleanNum % 1000 === 0) {
        return `${cleanNum / 1000} mil pesos`;
      }
      return `${num.replace(/\./g, '')} pesos`;
    })
    .replace(/\bCOP\b/gi, 'pesos')
    .replace(/\n+/g, '. ')
    .replace(/[•·|]/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/,\s*\./g, '.')
    .trim();

  return text;
}

function splitIntoSpeechChunks(text, maxLen = 190) {
  if (text.length <= maxLen) return [text];
  const sentences = text.match(/[^.!?]+[.!?]*/g) || [text];
  const chunks = [];
  let current = '';

  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if ((current + ' ' + sentence).trim().length <= maxLen) {
      current = (current + ' ' + sentence).trim();
    } else {
      if (current) chunks.push(current);
      current = sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function scoreSpanishVoice(voice) {
  if (!voice || !/^es\b/i.test(voice.lang || '')) return -1;
  const name = (voice.name || '').toLowerCase();
  const lang = (voice.lang || '').toLowerCase();
  let score = 10;

  // Priorizar voces neuronales / online (Edge Natural, Google, Apple Siri/Enhanced)
  if (/natural|neural|online|wavenet|enhanced|premium/.test(name)) score += 60;
  if (/google español|google spanish/.test(name)) score += 45;
  if (/salome|dalia|paulina|monica|paloma|sofia|sabina|helena|elena|carmen|laura/.test(name)) score += 25;
  if (/male|jorge|pablo|diego|raul|alvaro|gonzalo|emilio|carlos/.test(name)) score -= 25;

  // Preferir español colombiano / latinoamericano
  if (lang === 'es-co') score += 30;
  else if (lang === 'es-mx' || lang === 'es-us' || lang === 'es-419') score += 20;
  else if (lang === 'es-es') score += 12;

  return score;
}

function pickBestSpanishVoice(voices) {
  if (!Array.isArray(voices) || voices.length === 0) return null;
  let best = null;
  let bestScore = -1;
  for (const v of voices) {
    const s = scoreSpanishVoice(v);
    if (s > bestScore) {
      bestScore = s;
      best = v;
    }
  }
  return best;
}

function pickRecorderMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus'
  ];
  return candidates.find(type => MediaRecorder.isTypeSupported?.(type)) || '';
}

export function createVoiceController(hooks) {
  const {
    getVoiceApiUrl,
    isMuted,
    hasRealVideoClips,
    onStateChange,
    onVoiceButtonSync,
    onBannerListening,
    onBannerError,
    onBannerClear,
    onTranscriptPreview,
    onTranscriptFinal,
    onUnmuteForVoice
  } = hooks;

  // Estado TTS
  let cachedVoices = [];
  let activeUtterance = null;
  let speechDelayTimer = null;
  let speechCancelled = false;
  let activeAudioEl = null;
  let ttsAbortController = null;
  const ttsBlobCache = new Map();

  // Estado STT
  let isListening = false;
  let isStartingVoice = false;
  let recognition = null;
  let voiceLangIndex = 0;
  let mediaRecorder = null;
  let mediaStream = null;
  let audioCtx = null;
  let silenceRaf = null;
  let maxRecordTimer = null;
  let recorderAbort = false;

  // Precargar voces del navegador
  if ('speechSynthesis' in window) {
    const refreshVoices = () => {
      cachedVoices = window.speechSynthesis.getVoices?.() || [];
    };
    refreshVoices();
    window.speechSynthesis.addEventListener?.('voiceschanged', refreshVoices);
  }

  function isSpeaking() {
    if (activeAudioEl && !activeAudioEl.paused && !activeAudioEl.ended) return true;
    if ('speechSynthesis' in window && window.speechSynthesis.speaking) return true;
    return false;
  }

  function stopSpeaking() {
    speechCancelled = true;
    clearTimeout(speechDelayTimer);
    activeUtterance = null;

    if (ttsAbortController) {
      try { ttsAbortController.abort(); } catch (_) { /* ignore */ }
      ttsAbortController = null;
    }
    if (activeAudioEl) {
      try {
        activeAudioEl.pause();
        activeAudioEl.currentTime = 0;
      } catch (_) { /* ignore */ }
    }
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    }
  }

  function playAudioUrl(objectUrl, { onEnd }) {
    if (!activeAudioEl) {
      activeAudioEl = new Audio();
      activeAudioEl.preload = 'auto';
    }
    activeAudioEl.pause();
    activeAudioEl.src = objectUrl;
    activeAudioEl.onended = () => onEnd?.();
    activeAudioEl.onerror = () => onEnd?.();
    return activeAudioEl.play();
  }

  function speakWithSmoothBrowserTts(cleanText, { onEnd }) {
    if (!('speechSynthesis' in window)) return false;

    const chunks = splitIntoSpeechChunks(cleanText, 190);
    if (chunks.length === 0) return false;

    speechCancelled = false;
    const voices = cachedVoices.length > 0 ? cachedVoices : (window.speechSynthesis.getVoices?.() || []);
    const selectedVoice = pickBestSpanishVoice(voices);

    const speakChunkAt = (index) => {
      if (speechCancelled || index >= chunks.length) {
        activeUtterance = null;
        if (!speechCancelled) onEnd?.();
        return;
      }

      const utter = new SpeechSynthesisUtterance(chunks[index]);
      activeUtterance = utter; // Evita que el GC de Chrome corte la voz a mitad de frase
      utter.lang = selectedVoice?.lang || 'es-CO';
      utter.rate = 0.98;
      utter.pitch = 1.0; // Pitch 1.0 evita distorsión metálica y cortes en Windows SAPI
      utter.volume = 1.0;
      if (selectedVoice) utter.voice = selectedVoice;

      utter.onend = () => {
        if (speechCancelled) return;
        speakChunkAt(index + 1);
      };
      utter.onerror = () => {
        activeUtterance = null;
        if (!speechCancelled) onEnd?.();
      };

      try {
        window.speechSynthesis.speak(utter);
      } catch (_) {
        activeUtterance = null;
        onEnd?.();
      }
    };

    // Pausa breve de 75ms tras cancel() para evitar el tartamudeo nativo de Chromium/Windows
    try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    clearTimeout(speechDelayTimer);
    speechDelayTimer = setTimeout(() => {
      if (!speechCancelled) speakChunkAt(0);
    }, 75);

    return true;
  }

  async function speak(rawText, { onEnd } = {}) {
    if (isMuted() || hasRealVideoClips()) return false;
    const cleanText = prepareTextForSpeech(rawText);
    if (!cleanText) return false;

    stopSpeaking();
    speechCancelled = false;

    const apiUrl = getVoiceApiUrl();
    if (apiUrl) {
      // 1. Revisar caché de audio neuronal en memoria
      if (ttsBlobCache.has(cleanText)) {
        try {
          await playAudioUrl(ttsBlobCache.get(cleanText), { onEnd });
          return true;
        } catch (_) {
          // Continuar a fallback
        }
      }

      // 2. Solicitar MP3 neuronal al Cloudflare Worker
      ttsAbortController = new AbortController();
      try {
        const res = await fetch(`${apiUrl}/tts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: cleanText }),
          signal: ttsAbortController.signal
        });

        if (res.ok && !speechCancelled) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          if (ttsBlobCache.size >= MAX_TTS_CACHE) {
            const oldestKey = ttsBlobCache.keys().next().value;
            URL.revokeObjectURL(ttsBlobCache.get(oldestKey));
            ttsBlobCache.delete(oldestKey);
          }
          ttsBlobCache.set(cleanText, url);
          await playAudioUrl(url, { onEnd });
          return true;
        }
      } catch (err) {
        if (err?.name === 'AbortError' || speechCancelled) return false;
        // Si el Worker no tiene TTS configurado (503) o falla, usar fallback fluido del navegador
      }
    }

    if (speechCancelled) return false;
    return speakWithSmoothBrowserTts(cleanText, { onEnd });
  }

  // ---- STT UNIVERSAL CON MEDIARECORDER + DETECCIÓN DE SILENCIO ----

  function cleanupMediaRecorderResources() {
    if (silenceRaf) {
      cancelAnimationFrame(silenceRaf);
      silenceRaf = null;
    }
    clearTimeout(maxRecordTimer);
    maxRecordTimer = null;

    if (mediaStream) {
      mediaStream.getTracks().forEach(t => {
        try { t.stop(); } catch (_) { /* ignore */ }
      });
      mediaStream = null;
    }
    if (audioCtx) {
      try { audioCtx.close(); } catch (_) { /* ignore */ }
      audioCtx = null;
    }
    mediaRecorder = null;
  }

  async function startUniversalRecorder(apiUrl) {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      onBannerError('Este navegador no permite grabar audio. Actualízalo o escribe tu consulta.');
      return;
    }

    isStartingVoice = true;
    recorderAbort = false;
    onBannerClear();
    onVoiceButtonSync(true);
    onBannerListening('Iniciando micrófono...', 'Enviar');

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch (err) {
      isStartingVoice = false;
      onVoiceButtonSync(false);
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        onBannerError('Permiso de micrófono denegado. Permite el micrófono en el candado de la barra de dirección y toca 🎤.');
      } else if (err?.name === 'NotFoundError') {
        onBannerError('No se encontró un micrófono conectado en este dispositivo.');
      } else {
        onBannerError('No se pudo acceder al micrófono. Verifica los permisos del navegador.');
      }
      return;
    }

    const mimeType = pickRecorderMimeType();
    const chunks = [];
    try {
      mediaRecorder = mimeType
        ? new MediaRecorder(mediaStream, { mimeType })
        : new MediaRecorder(mediaStream);
    } catch (_) {
      mediaRecorder = new MediaRecorder(mediaStream);
    }

    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    mediaRecorder.onstop = async () => {
      const usedMime = mediaRecorder?.mimeType || mimeType || 'audio/webm';
      cleanupMediaRecorderResources();
      isListening = false;
      isStartingVoice = false;

      if (recorderAbort || chunks.length === 0) {
        onVoiceButtonSync(false);
        onStateChange('idle');
        return;
      }

      const audioBlob = new Blob(chunks, { type: usedMime });
      if (audioBlob.size < 900) {
        onVoiceButtonSync(false);
        onStateChange('idle');
        onBannerError('Audio muy corto. Toca 🎤 y habla con claridad.');
        return;
      }

      onBannerListening('Transcribiendo tu voz...', 'Cerrar');

      try {
        const res = await fetch(`${apiUrl}/stt`, {
          method: 'POST',
          headers: { 'Content-Type': usedMime },
          body: audioBlob
        });

        const data = await res.json().catch(() => ({}));
        onVoiceButtonSync(false);

        if (!res.ok) {
          onStateChange('idle');
          onBannerError(data?.error || 'Error transcribiendo el audio. Intenta de nuevo.');
          return;
        }

        const transcript = String(data?.text || '').trim();
        if (!transcript) {
          onStateChange('idle');
          onBannerError('No se detectó voz clara. Toca 🎤 e intenta nuevamente.');
          return;
        }

        onBannerClear();
        onTranscriptFinal(transcript);
      } catch (_) {
        onVoiceButtonSync(false);
        onStateChange('idle');
        onBannerError('No se pudo conectar con el servicio de voz. Verifica tu conexión.');
      }
    };

    // Detección automática de silencio con Web Audio API (como waoo.pe)
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (AudioContextCtor) {
        audioCtx = new AudioContextCtor();
        const source = audioCtx.createMediaStreamSource(mediaStream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);

        const dataArray = new Uint8Array(analyser.fftSize);
        let heardSpeech = false;
        let silenceStart = 0;

        const monitorSilence = () => {
          if (!isListening || !mediaRecorder || mediaRecorder.state !== 'recording') return;
          analyser.getByteTimeDomainData(dataArray);
          let sumSquares = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const norm = (dataArray[i] - 128) / 128;
            sumSquares += norm * norm;
          }
          const rms = Math.sqrt(sumSquares / dataArray.length);
          const now = Date.now();

          if (rms > SILENCE_THRESHOLD_RMS) {
            heardSpeech = true;
            silenceStart = 0;
          } else if (heardSpeech) {
            if (!silenceStart) silenceStart = now;
            else if (now - silenceStart >= SILENCE_HOLD_MS) {
              stopListening({ cancelUpload: false });
              return;
            }
          }
          silenceRaf = requestAnimationFrame(monitorSilence);
        };
        silenceRaf = requestAnimationFrame(monitorSilence);
      }
    } catch (_) {
      // Si AudioContext falla, el usuario igualmente puede detener manualmente o por timeout
    }

    isStartingVoice = false;
    isListening = true;
    onStateChange('listening');
    onBannerListening('Escuchando... habla ahora (o toca Enviar)', 'Enviar');
    mediaRecorder.start(250);

    maxRecordTimer = setTimeout(() => {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        stopListening({ cancelUpload: false });
      }
    }, MAX_RECORD_MS);
  }

  // ---- FALLBACK STT NATIVO (cuando aún no se despliega el Worker) ----

  function startNativeSpeechRecognition(langIndex = 0) {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    let didSubmit = false;
    let lastInterim = '';
    let retryingLang = false;
    const startedAt = Date.now();
    const chosenLang = VOICE_LANGS[langIndex] || 'es';

    isStartingVoice = true;
    onBannerClear();
    onVoiceButtonSync(true);
    onBannerListening('Iniciando micrófono...', 'Detener');

    recognition = new SpeechRecognition();
    recognition.lang = chosenLang;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      isStartingVoice = false;
      isListening = true;
      onVoiceButtonSync(true);
      onBannerListening('Escuchando... habla ahora', 'Detener');
      onStateChange('listening');
    };

    recognition.onresult = (event) => {
      let interimText = '';
      let finalText = '';

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const piece = event.results[i]?.[0]?.transcript || '';
        if (event.results[i].isFinal) finalText += piece;
        else interimText += piece;
      }

      const preview = (finalText || interimText).trim();
      if (preview) {
        lastInterim = preview;
        onTranscriptPreview(preview);
      }

      if (finalText.trim()) {
        didSubmit = true;
        const query = finalText.trim();
        stopListening({ keepVisualState: true });
        onTranscriptFinal(query);
      }
    };

    recognition.onerror = (event) => {
      const code = event?.error || 'unknown';
      isStartingVoice = false;

      if (code === 'language-not-supported' && langIndex + 1 < VOICE_LANGS.length) {
        retryingLang = true;
        voiceLangIndex = langIndex + 1;
        stopListening({ keepVisualState: true });
        startNativeSpeechRecognition(voiceLangIndex);
        return;
      }

      stopListening();
      if (code === 'aborted') return;

      if (code === 'not-allowed' || code === 'service-not-allowed') {
        onBannerError('Permiso de micrófono bloqueado. Permite el Micrófono en el candado de la URL y vuelve a tocar 🎤.');
      } else if (code === 'no-speech') {
        onBannerError('No se escuchó voz. Habla cerca del micrófono apenas aparezca "Escuchando...".');
      } else if (code === 'audio-capture') {
        onBannerError('No se detectó ningún micrófono activo en este dispositivo.');
      } else if (code === 'network') {
        const fastFail = (Date.now() - startedAt) < 1800;
        const msg = fastFail
          ? 'Tu navegador bloquea la voz sin servidor (Brave/Opera). Despliega worker/ y configura voiceApiUrl en js/config.js para que funcione en TODOS los navegadores.'
          : 'Error de red en el reconocimiento de voz. Verifica tu conexión.';
        onBannerError(msg);
      } else {
        onBannerError(`No se pudo usar el micrófono (${code}).`);
      }
    };

    recognition.onend = () => {
      isStartingVoice = false;
      if (retryingLang) return;

      if (!didSubmit && lastInterim.trim()) {
        didSubmit = true;
        const query = lastInterim.trim();
        stopListening({ keepVisualState: true });
        onTranscriptFinal(query);
        return;
      }
      stopListening({ keepVisualState: didSubmit });
    };

    try {
      recognition.start();
    } catch (err) {
      isStartingVoice = false;
      stopListening();
      onBannerError(`No se pudo iniciar el micrófono (${err?.name || 'error'}). Toca 🎤 nuevamente.`);
    }
  }

  function startListening() {
    if (!window.isSecureContext) {
      onBannerError('El micrófono requiere HTTPS (GitHub Pages) o localhost para funcionar.');
      return;
    }

    if (isListening || isStartingVoice) {
      // Si está grabando con MediaRecorder, detener envía inmediatamente el audio
      stopListening({ cancelUpload: false });
      return;
    }

    stopSpeaking();
    onUnmuteForVoice?.();

    const apiUrl = getVoiceApiUrl();
    if (apiUrl) {
      startUniversalRecorder(apiUrl);
      return;
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      onBannerError('Tu navegador no soporta voz integrada. Configura voiceApiUrl en js/config.js (ver worker/README.md) para habilitar voz universal.');
      return;
    }

    startNativeSpeechRecognition(voiceLangIndex);
  }

  function stopListening({ keepVisualState = false, cancelUpload = true } = {}) {
    isStartingVoice = false;

    if (mediaRecorder && mediaRecorder.state === 'recording') {
      recorderAbort = Boolean(cancelUpload);
      try { mediaRecorder.stop(); } catch (_) { cleanupMediaRecorderResources(); }
      if (cancelUpload) {
        isListening = false;
        onVoiceButtonSync(false);
        if (!keepVisualState) onStateChange('idle');
      }
      return;
    }

    isListening = false;
    onVoiceButtonSync(false);
    if (!keepVisualState) onStateChange('idle');

    if (recognition) {
      const ref = recognition;
      recognition = null;
      try { ref.stop(); } catch (_) { /* ignore */ }
    }
  }

  return {
    speak,
    stopSpeaking,
    isSpeaking,
    startListening,
    stopListening,
    isListening: () => isListening || isStartingVoice
  };
}
