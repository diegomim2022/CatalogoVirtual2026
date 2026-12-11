// ============================================
// CLOUDFLARE WORKER — VOZ UNIVERSAL (STT + TTS)
// Más Accesorios · Catálogo Virtual
//
// Endpoints:
//   POST /stt -> Transcribe audio (MediaRecorder) con Groq Whisper
//   POST /tts -> Sintetiza voz fluida neuronal (Azure es-CO-SalomeNeural / ElevenLabs / OpenAI)
//   GET  /health -> Verifica estado y proveedores activos
// ============================================

const ALLOWED_ORIGINS = [
  'https://diegomim2022.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

const MAX_AUDIO_BYTES = 4 * 1024 * 1024; // 4 MB máx (~45 s de voz)
const MAX_TTS_CHARS = 450;

function getCorsOrigin(request, env) {
  const origin = request.headers.get('Origin') || '';
  const extraOrigin = env.ALLOWED_ORIGIN || '';
  if (extraOrigin && origin === extraOrigin) return origin;
  if (ALLOWED_ORIGINS.some(prefix => origin === prefix || origin.startsWith(prefix + ':'))) {
    return origin;
  }
  return '';
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin'
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(origin)
    }
  });
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---- STT: GROQ WHISPER (whisper-large-v3-turbo) ----
async function handleStt(request, env, origin) {
  if (!env.GROQ_API_KEY) {
    return jsonResponse({ error: 'GROQ_API_KEY no configurada en el Worker.' }, 503, origin);
  }

  const contentType = request.headers.get('Content-Type') || '';
  let audioBlob;
  let filename = 'voz.webm';

  if (contentType.includes('multipart/form-data')) {
    const formData = await request.formData();
    const file = formData.get('file');
    if (!file || typeof file === 'string') {
      return jsonResponse({ error: 'Archivo de audio requerido (campo file).' }, 400, origin);
    }
    if (file.size > MAX_AUDIO_BYTES) {
      return jsonResponse({ error: 'El audio supera el límite de 4 MB.' }, 413, origin);
    }
    audioBlob = file;
    filename = file.name || 'voz.webm';
  } else {
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) {
      return jsonResponse({ error: 'Audio vacío.' }, 400, origin);
    }
    if (buf.byteLength > MAX_AUDIO_BYTES) {
      return jsonResponse({ error: 'El audio supera el límite de 4 MB.' }, 413, origin);
    }
    const mime = contentType.split(';')[0].trim() || 'audio/webm';
    const ext = mime.includes('mp4') || mime.includes('m4a')
      ? 'm4a'
      : mime.includes('ogg')
        ? 'ogg'
        : mime.includes('wav')
          ? 'wav'
          : 'webm';
    filename = `voz.${ext}`;
    audioBlob = new Blob([buf], { type: mime });
  }

  const groqForm = new FormData();
  groqForm.append('file', audioBlob, filename);
  groqForm.append('model', env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo');
  groqForm.append('language', 'es');
  groqForm.append('response_format', 'json');
  groqForm.append(
    'prompt',
    'Catálogo Más Accesorios Colombia: cargadores tipo C, audífonos bluetooth, cables lightning, protectores Nanocarbon, vidrio templado, precios mayoristas, carrito, pedidos, ofertas, envíos.'
  );

  const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: groqForm
  });

  if (!groqRes.ok) {
    const detail = await groqRes.text().catch(() => '');
    return jsonResponse({ error: 'Error transcribiendo audio', status: groqRes.status, detail: detail.slice(0, 200) }, 502, origin);
  }

  const data = await groqRes.json();
  return jsonResponse({ text: (data.text || '').trim() }, 200, origin);
}

// ---- TTS NEURONAL FLUIDO (Azure es-CO-SalomeNeural / ElevenLabs / OpenAI) ----
async function synthesizeWithAzure(text, env) {
  const region = env.AZURE_SPEECH_REGION || 'eastus';
  const voice = env.AZURE_SPEECH_VOICE || 'es-CO-SalomeNeural';
  const ssml = `<speak version='1.0' xml:lang='es-CO'><voice name='${escapeXml(voice)}'><prosody rate='+4%'>${escapeXml(text)}</prosody></voice></speak>`;

  const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
      'User-Agent': 'MasAccesoriosCatalogo'
    },
    body: ssml
  });

  if (!res.ok) throw new Error(`Azure TTS HTTP ${res.status}`);
  return res.arrayBuffer();
}

async function synthesizeWithElevenLabs(text, env) {
  const voiceId = env.ELEVENLABS_VOICE_ID || 'EXAVITQu4vr4xnSDxMaL'; // Sarah / voz femenina cálida
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
    method: 'POST',
    headers: {
      'xi-api-key': env.ELEVENLABS_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'audio/mpeg'
    },
    body: JSON.stringify({
      text,
      model_id: env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2',
      voice_settings: { stability: 0.55, similarity_boost: 0.78, style: 0.25 }
    })
  });

  if (!res.ok) throw new Error(`ElevenLabs TTS HTTP ${res.status}`);
  return res.arrayBuffer();
}

async function synthesizeWithOpenAI(text, env) {
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: env.OPENAI_TTS_MODEL || 'tts-1',
      voice: env.OPENAI_TTS_VOICE || 'nova',
      input: text,
      response_format: 'mp3'
    })
  });

  if (!res.ok) throw new Error(`OpenAI TTS HTTP ${res.status}`);
  return res.arrayBuffer();
}

async function handleTts(request, env, origin) {
  let body;
  try {
    body = await request.json();
  } catch (_) {
    return jsonResponse({ error: 'JSON inválido.' }, 400, origin);
  }

  const text = String(body?.text || '').trim().slice(0, MAX_TTS_CHARS);
  if (!text) {
    return jsonResponse({ error: 'Texto vacío.' }, 400, origin);
  }

  try {
    let audioBuffer;
    if (env.AZURE_SPEECH_KEY) {
      audioBuffer = await synthesizeWithAzure(text, env);
    } else if (env.ELEVENLABS_API_KEY) {
      audioBuffer = await synthesizeWithElevenLabs(text, env);
    } else if (env.OPENAI_API_KEY) {
      audioBuffer = await synthesizeWithOpenAI(text, env);
    } else {
      return jsonResponse({ error: 'No hay proveedor TTS configurado.' }, 503, origin);
    }

    return new Response(audioBuffer, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=86400',
        ...corsHeaders(origin)
      }
    });
  } catch (err) {
    return jsonResponse({ error: err?.message || 'Error generando audio TTS' }, 502, origin);
  }
}

export default {
  async fetch(request, env) {
    const origin = getCorsOrigin(request, env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // Bloquear peticiones cross-origin no autorizadas en POST
    if (request.method === 'POST' && request.headers.get('Origin') && !origin) {
      return jsonResponse({ error: 'Origen no autorizado.' }, 403, '');
    }

    if (url.pathname === '/health' || url.pathname === '/') {
      const ttsProvider = env.AZURE_SPEECH_KEY
        ? 'azure'
        : env.ELEVENLABS_API_KEY
          ? 'elevenlabs'
          : env.OPENAI_API_KEY
            ? 'openai'
            : 'none';
      return jsonResponse({
        ok: true,
        stt: Boolean(env.GROQ_API_KEY),
        tts: ttsProvider
      }, 200, origin);
    }

    if (request.method === 'POST' && url.pathname === '/stt') {
      return handleStt(request, env, origin);
    }

    if (request.method === 'POST' && url.pathname === '/tts') {
      return handleTts(request, env, origin);
    }

    return jsonResponse({ error: 'Ruta no encontrada.' }, 404, origin);
  }
};
