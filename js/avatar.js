// ============================================
// ASISTENTE AVATAR INTERACTIVO (NIVEL 1)
// Reproductor alfa doble capa + Chat conectado al catálogo
// ============================================

import { CONFIG, IMG_PLACEHOLDER } from './config.js';
import { state, PRODUCTS, CATEGORIES } from './state.js';
import {
  escapeHtml,
  formatCurrency,
  getProductPrice,
  getDriveId,
  showToast
} from './utils.js';
import { resolveAvatarQuery } from './avatar-engine.js';

const FALLBACK_MANIFEST = {
  name: 'Sofía',
  brandTitle: 'Sofía · Más Accesorios',
  role: 'Asesora Virtual',
  greeting: '¡Hola! Soy Sofía ✨ Pregúntame por cualquier accesorio, precios mayoristas o cómo hacer tu pedido.',
  media: {
    baseUrl: 'avatar/clips/',
    poster: '',
    crossfadeMs: 140,
    idleIntervalMs: 9000,
    clips: {}
  },
  quickReplies: [
    { label: '💰 Mayoristas', query: 'precios mayoristas' },
    { label: '🔥 Ofertas', query: 'ver ofertas' },
    { label: '📦 Categorías', query: 'que categorias tienen' },
    { label: '🛒 Mi carrito', query: 'como va mi carrito' }
  ],
  intents: []
};

const STORAGE_KEYS = {
  minimized: 'mas_avatar_minimized_v1',
  bubbleDismissed: 'mas_avatar_bubble_seen_v1',
  scale: 'mas_avatar_scale_v1'
};

let manifest = FALLBACK_MANIFEST;
let isInitialized = false;
let isDrawerOpen = false;
let isMinimized = false;
let isMuted = true;
let scaleLevel = 1; // 0 = compacto, 1 = normal, 2 = grande (desktop)
let activeLayerIndex = 0;
let activePoseLayerIndex = 0;
let idleTimer = null;
let speakFallbackTimer = null;
let bubbleTimer = null;
let recognition = null;
let isListening = false;
let isStartingVoice = false;
let didSubmitVoice = false;
let voiceLangIndex = 0;
let cachedVoices = [];
let hasRealVideoClips = false;
let hasCutoutPoses = false;

const VOICE_LANGS = ['es-CO', 'es-ES', 'es'];

// Referencias DOM
const dom = {};

function prefersHevcAlpha() {
  const ua = navigator.userAgent || '';
  const isApple = /iPad|iPhone|iPod/.test(ua) ||
    (ua.includes('Safari') && !ua.includes('Chrome') && !ua.includes('Chromium') && !ua.includes('Android'));
  if (!isApple) return false;
  const probe = document.createElement('video');
  return probe.canPlayType('video/mp4; codecs="hvc1"') !== '' || probe.canPlayType('video/quicktime') !== '';
}

function resolveAssetUrl(path) {
  if (typeof path !== 'string' || path.trim() === '') return '';
  if (/^https?:\/\//i.test(path) || path.startsWith('/') || path.startsWith('./')) {
    return path;
  }
  return (manifest?.media?.baseUrl || '') + path;
}

function resolveClipUrl(clipEntry) {
  if (!clipEntry) return '';
  const useMovFirst = prefersHevcAlpha();
  const candidates = useMovFirst
    ? [clipEntry.mov, clipEntry.webm]
    : [clipEntry.webm, clipEntry.mov];

  const chosen = candidates.find(src => typeof src === 'string' && src.trim() !== '');
  return resolveAssetUrl(chosen || '');
}

function resolvePoseUrl(poseKey) {
  const poses = manifest?.media?.poses || {};
  const mappedKey = poseKey === 'saludo'
    ? 'saludo'
    : poseKey === 'reposo'
      ? 'reposo'
      : 'hablando';
  const raw = poses[mappedKey] || poses.reposo || manifest?.media?.poster || '';
  return resolveAssetUrl(raw);
}

function detectConfiguredPoses(m) {
  const poses = m?.media?.poses || {};
  return Object.values(poses).some(p => typeof p === 'string' && p.trim() !== '');
}

function detectConfiguredClips(m) {
  const clips = m?.media?.clips || {};
  for (const value of Object.values(clips)) {
    if (Array.isArray(value)) {
      if (value.some(entry => resolveClipUrl(entry))) return true;
    } else if (resolveClipUrl(value)) {
      return true;
    }
  }
  return false;
}

function formatSafeRichText(text) {
  const safe = escapeHtml(text || '');
  return safe
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br>');
}

// ---- REPRODUCTOR DOBLE CAPA CON CROSS-FADE ----

function setAvatarVisualState(visualState) {
  // visualState: 'idle' | 'speaking' | 'listening'
  if (dom.stage) {
    dom.stage.dataset.state = visualState;
  }
  if (dom.drawerOrb) {
    dom.drawerOrb.dataset.state = visualState;
  }
  if (dom.statusLabel) {
    const mode = state.currentUser?.type === 'Mayorista' ? 'Mayorista' : 'Visitante';
    const activity = visualState === 'listening'
      ? 'Escuchando...'
      : visualState === 'speaking'
        ? 'Respondiendo...'
        : `En línea · ${mode}`;
    dom.statusLabel.textContent = activity;
  }
}

function scheduleIdleLoop() {
  clearTimeout(idleTimer);
  const idleList = manifest?.media?.clips?.reposo;
  if (!Array.isArray(idleList) || idleList.length === 0) return;

  const interval = manifest?.media?.idleIntervalMs || 9000;
  idleTimer = setTimeout(() => {
    const validClips = idleList.filter(c => resolveClipUrl(c));
    if (validClips.length === 0) return;
    const pick = validClips[Math.floor(Math.random() * validClips.length)];
    playVideoEntry(pick, { loop: false, isIdle: true });
  }, interval);
}

function playVideoEntry(clipEntry, { loop = false, isIdle = false } = {}) {
  const url = resolveClipUrl(clipEntry);
  if (!url || !dom.video0 || !dom.video1) {
    // Modo cutout / placeholder animado cuando aún no se cargan clips de video reales
    triggerPoseOrPlaceholderAnimation(isIdle ? 'reposo' : 'hablando');
    return;
  }

  clearTimeout(idleTimer);
  const nextIndex = activeLayerIndex === 0 ? 1 : 0;
  const currentVideo = activeLayerIndex === 0 ? dom.video0 : dom.video1;
  const nextVideo = nextIndex === 0 ? dom.video0 : dom.video1;

  nextVideo.pause();
  nextVideo.loop = Boolean(loop);
  nextVideo.muted = isIdle ? true : isMuted;
  nextVideo.src = url;
  nextVideo.load();

  let swapped = false;
  const performSwap = () => {
    if (swapped) return;
    swapped = true;

    nextVideo.play().catch(() => {
      // Fallback silencioso si el navegador bloquea autoplay con audio
      nextVideo.muted = true;
      nextVideo.play().catch(() => {});
    });

    nextVideo.classList.add('is-active');
    currentVideo.classList.remove('is-active');
    activeLayerIndex = nextIndex;
    dom.stage?.classList.add('has-video');
    setAvatarVisualState(isIdle ? 'idle' : 'speaking');

    const fadeMs = manifest?.media?.crossfadeMs || 140;
    setTimeout(() => {
      currentVideo.pause();
    }, fadeMs + 40);
  };

  nextVideo.oncanplay = performSwap;
  nextVideo.onerror = () => {
    triggerPoseOrPlaceholderAnimation(isIdle ? 'reposo' : 'hablando');
  };
  nextVideo.onended = () => {
    if (!loop) {
      setAvatarVisualState('idle');
      scheduleIdleLoop();
    }
  };

  setTimeout(performSwap, 500);
}

function crossfadePose(poseKey) {
  if (!hasCutoutPoses || !dom.pose0 || !dom.pose1) return;
  const url = resolvePoseUrl(poseKey);
  if (!url) return;

  const currentImg = activePoseLayerIndex === 0 ? dom.pose0 : dom.pose1;
  const nextIndex = activePoseLayerIndex === 0 ? 1 : 0;
  const nextImg = nextIndex === 0 ? dom.pose0 : dom.pose1;

  if (currentImg.dataset.poseUrl === url && currentImg.classList.contains('is-active')) {
    return;
  }

  const swap = () => {
    nextImg.dataset.poseUrl = url;
    nextImg.classList.add('is-active');
    currentImg.classList.remove('is-active');
    activePoseLayerIndex = nextIndex;
    dom.stage?.classList.add('has-cutout');
  };

  if (nextImg.dataset.poseUrl === url && nextImg.complete) {
    swap();
    return;
  }

  nextImg.onload = swap;
  nextImg.src = url;
}

function stopBrowserSpeech() {
  if ('speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
  }
}

function speakWithBrowserTts(text) {
  if (isMuted || hasRealVideoClips || !('speechSynthesis' in window)) return false;
  const clean = String(text || '')
    .replace(/\*\*/g, '')
    .replace(/\*/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .trim();
  if (!clean) return false;

  stopBrowserSpeech();
  const utter = new SpeechSynthesisUtterance(clean);
  utter.lang = 'es-CO';
  utter.rate = 1.04;
  utter.pitch = 1.06;

  const voices = cachedVoices.length > 0 ? cachedVoices : (window.speechSynthesis.getVoices?.() || []);
  const preferred = voices.find(v => /es-(CO|MX|US|ES)/i.test(v.lang) && /female|paulina|monica|salome|dalia|sabina|sofia|helena|paloma|google español/i.test(v.name))
    || voices.find(v => /^es/i.test(v.lang));
  if (preferred) utter.voice = preferred;

  utter.onend = () => {
    setAvatarVisualState('idle');
    crossfadePose('reposo');
  };
  utter.onerror = () => {
    setAvatarVisualState('idle');
    crossfadePose('reposo');
  };

  try {
    window.speechSynthesis.speak(utter);
    return true;
  } catch (_) {
    return false;
  }
}

function triggerPoseOrPlaceholderAnimation(clipKey, { holdDurationMs = 2800 } = {}) {
  clearTimeout(speakFallbackTimer);
  const isIdle = clipKey === 'reposo';
  const targetState = isIdle ? 'idle' : 'speaking';
  setAvatarVisualState(targetState);
  crossfadePose(clipKey);

  if (!isIdle) {
    speakFallbackTimer = setTimeout(() => {
      if (!('speechSynthesis' in window) || !window.speechSynthesis.speaking) {
        setAvatarVisualState('idle');
        crossfadePose('reposo');
      }
    }, holdDurationMs);
  }
}

export function playAvatarClip(clipKey, { speechText = '' } = {}) {
  const clips = manifest?.media?.clips || {};
  const entry = clips[clipKey];

  if (Array.isArray(entry)) {
    const valid = entry.filter(c => resolveClipUrl(c));
    if (valid.length > 0) {
      playVideoEntry(valid[0], { loop: false, isIdle: clipKey === 'reposo' });
      return;
    }
  } else if (entry && resolveClipUrl(entry)) {
    playVideoEntry(entry, { loop: Boolean(entry.loop), isIdle: false });
    return;
  }

  // Fallback a clip genérico 'hablando' si existe
  if (clipKey !== 'hablando' && clips.hablando && resolveClipUrl(clips.hablando)) {
    playVideoEntry(clips.hablando, { loop: false, isIdle: false });
    return;
  }

  const spoke = speechText ? speakWithBrowserTts(speechText) : false;
  triggerPoseOrPlaceholderAnimation(clipKey, { holdDurationMs: spoke ? 12000 : 2800 });
}

// ---- CONSTRUCCIÓN DEL DOM ----

function buildAvatarMarkup() {
  const name = escapeHtml(manifest.name || 'Sofía');
  const brandTitle = escapeHtml(manifest.brandTitle || 'Sofía · Más Accesorios');
  const greeting = escapeHtml(manifest.greeting || FALLBACK_MANIFEST.greeting);
  const poster = resolvePoseUrl('reposo');
  const headshot = resolveAssetUrl(manifest?.media?.headshot || '');

  const root = document.createElement('div');
  root.id = 'mas-avatar-root';
  root.className = 'mas-avatar-root';
  root.innerHTML = `
    <!-- Burbuja de saludo inicial -->
    <div id="mas-avatar-bubble" class="mas-avatar-bubble" role="status" aria-live="polite">
      <button type="button" class="mas-avatar-bubble-close" data-avatar-action="dismiss-bubble" aria-label="Cerrar saludo">&times;</button>
      <div class="mas-avatar-bubble-text">${greeting}</div>
      <button type="button" class="mas-avatar-bubble-cta" data-avatar-action="open-chat">Preguntarle a ${name} →</button>
    </div>

    <!-- Escenario flotante del avatar -->
    <div id="mas-avatar-stage" class="mas-avatar-stage${hasCutoutPoses ? ' has-cutout' : ''}" data-state="idle">
      <button type="button" class="mas-avatar-hitarea" data-avatar-action="open-chat" aria-label="Abrir asistente virtual ${name}">
        <div class="mas-avatar-media-frame">
          <video class="mas-avatar-video mas-avatar-video-0" playsinline muted preload="metadata"></video>
          <video class="mas-avatar-video mas-avatar-video-1" playsinline muted preload="metadata"></video>
          <img class="mas-avatar-pose mas-avatar-pose-0${poster ? ' is-active' : ''}" ${poster ? `src="${escapeHtml(poster)}" data-pose-url="${escapeHtml(poster)}"` : ''} alt="${name}">
          <img class="mas-avatar-pose mas-avatar-pose-1" alt="" aria-hidden="true">
          <div class="mas-avatar-placeholder" aria-hidden="true">
            <div class="mas-avatar-halo"></div>
            <div class="mas-avatar-figure">
              <svg viewBox="0 0 120 140" class="mas-avatar-svg" fill="none" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <linearGradient id="masAvGrad" x1="15" y1="10" x2="105" y2="135" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stop-color="#3B82F6"/>
                    <stop offset="55%" stop-color="#6366F1"/>
                    <stop offset="100%" stop-color="#F43F5E"/>
                  </linearGradient>
                  <linearGradient id="masAvSkin" x1="40" y1="22" x2="80" y2="70" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stop-color="#FFE4D6"/>
                    <stop offset="100%" stop-color="#F8C8B4"/>
                  </linearGradient>
                </defs>
                <!-- Cabello fondo -->
                <path d="M31 54C31 32 43 18 60 18C77 18 89 32 89 54V74C89 80 83 84 78 84H42C37 84 31 80 31 74V54Z" fill="#1E293B"/>
                <!-- Torso / blazer marca -->
                <path d="M22 132C24 103 39 90 60 90C81 90 96 103 98 132H22Z" fill="url(#masAvGrad)"/>
                <path d="M51 90L60 107L69 90H51Z" fill="#FFFFFF" fill-opacity="0.92"/>
                <!-- Cuello -->
                <rect x="53" y="75" width="14" height="17" rx="6" fill="#F2BEA7"/>
                <!-- Rostro -->
                <ellipse cx="60" cy="54" rx="20" ry="23" fill="url(#masAvSkin)"/>
                <!-- Flequillo -->
                <path d="M39 48C42 33 52 26 64 27C74 28 80 36 81 47C75 41 69 38 60 38C51 38 44 42 39 48Z" fill="#0F172A"/>
                <!-- Ojos -->
                <g class="mas-avatar-eyes">
                  <circle cx="52" cy="54" r="2.6" fill="#0F172A"/>
                  <circle cx="68" cy="54" r="2.6" fill="#0F172A"/>
                  <circle cx="53" cy="53" r="0.9" fill="#FFFFFF"/>
                  <circle cx="69" cy="53" r="0.9" fill="#FFFFFF"/>
                </g>
                <!-- Sonrisa -->
                <path class="mas-avatar-mouth" d="M53 64C56 68 64 68 67 64" stroke="#BE123C" stroke-width="2.4" stroke-linecap="round"/>
                <!-- Diadema / headset sutil -->
                <path d="M38 52C38 36 47 26 60 26C73 26 82 36 82 52" stroke="#60A5FA" stroke-width="2.5" stroke-linecap="round" opacity="0.85"/>
                <circle cx="82" cy="55" r="4" fill="#3B82F6"/>
                <path d="M81 58C79 64 74 66 68 66" stroke="#3B82F6" stroke-width="2" stroke-linecap="round"/>
              </svg>
            </div>
            <div class="mas-avatar-wave" aria-hidden="true">
              <span></span><span></span><span></span><span></span>
            </div>
            <span class="mas-avatar-nameplate">${name}</span>
          </div>
          <span class="mas-avatar-online-dot" aria-hidden="true"></span>
        </div>
      </button>

      <!-- Barra de controles flotantes estilo waoo.pe -->
      <div class="mas-avatar-toolbar" role="toolbar" aria-label="Controles del avatar">
        <button type="button" class="mas-avatar-ctrl" data-avatar-action="voice" data-role="voice-btn" title="Preguntar por voz a ${name}" aria-label="Preguntar por voz">🎤</button>
        <button type="button" class="mas-avatar-ctrl" data-avatar-action="open-chat" title="Escribirle a ${name}" aria-label="Abrir chat">💬</button>
        <button type="button" class="mas-avatar-ctrl" data-avatar-action="toggle-mute" data-role="mute-btn" title="Activar o silenciar voz" aria-label="Silenciar audio">🔇</button>
        <button type="button" class="mas-avatar-ctrl mas-avatar-ctrl-desktop" data-avatar-action="resize-down" title="Reducir tamaño" aria-label="Reducir tamaño">－</button>
        <button type="button" class="mas-avatar-ctrl mas-avatar-ctrl-desktop" data-avatar-action="resize-up" title="Aumentar tamaño" aria-label="Aumentar tamaño">＋</button>
        <button type="button" class="mas-avatar-ctrl" data-avatar-action="minimize" title="Minimizar a orbe" aria-label="Minimizar avatar">⦿</button>
      </div>
    </div>

    <!-- Orbe compacto (estado minimizado) -->
    <button type="button" id="mas-avatar-orb" class="mas-avatar-orb" data-avatar-action="restore" aria-label="Mostrar asistente ${name}" title="Abrir asistente ${name}">
      <span class="mas-avatar-orb-ring"></span>
      <span class="mas-avatar-orb-core">${headshot ? `<img class="mas-avatar-orb-photo" src="${escapeHtml(headshot)}" alt="${name}">` : '✨'}</span>
      <span class="mas-avatar-orb-label">${name}</span>
    </button>

    <!-- Backdrop y Drawer de Chat -->
    <div id="mas-avatar-backdrop" class="mas-avatar-backdrop" data-avatar-action="close-chat"></div>
    <aside id="mas-avatar-drawer" class="mas-avatar-drawer" role="dialog" aria-modal="true" aria-label="Chat con ${brandTitle}">
      <header class="mas-drawer-header">
        <div class="mas-drawer-identity">
          <div id="mas-drawer-orb" class="mas-drawer-orb" data-state="idle" aria-hidden="true">${headshot ? `<img class="mas-drawer-orb-photo" src="${escapeHtml(headshot)}" alt="">` : '✨'}</div>
          <div>
            <h3 class="mas-drawer-title">${brandTitle}</h3>
            <p id="mas-drawer-status" class="mas-drawer-status">En línea</p>
          </div>
        </div>
        <div class="mas-drawer-header-actions">
          <button type="button" class="mas-drawer-icon-btn" data-avatar-action="toggle-mute" data-role="drawer-mute-btn" title="Sonido" aria-label="Alternar sonido">🔇</button>
          <button type="button" class="mas-drawer-icon-btn" data-avatar-action="close-chat" title="Cerrar" aria-label="Cerrar chat">&times;</button>
        </div>
      </header>

      <div id="mas-drawer-messages" class="mas-drawer-messages"></div>

      <div id="mas-drawer-quick" class="mas-drawer-quick"></div>

      <div id="mas-voice-banner" class="mas-voice-banner" role="status" aria-live="polite">
        <div class="mas-voice-banner-left">
          <span class="mas-voice-dot" aria-hidden="true"></span>
          <span id="mas-voice-transcript" class="mas-voice-transcript">Escuchando... habla ahora</span>
        </div>
        <button type="button" id="mas-voice-action-btn" class="mas-voice-stop" data-avatar-action="stop-voice">Detener</button>
      </div>

      <form id="mas-drawer-form" class="mas-drawer-form">
        <input
          type="text"
          id="mas-drawer-input"
          class="mas-drawer-input"
          placeholder="Escribe o toca 🎤 para preguntar..."
          autocomplete="off"
          maxlength="160"
        >
        <button type="button" id="mas-drawer-mic" class="mas-drawer-mic" data-avatar-action="voice" data-role="voice-btn" title="Preguntar con tu voz" aria-label="Preguntar por micrófono">🎤</button>
        <button type="submit" class="mas-drawer-send" aria-label="Enviar mensaje">➤</button>
      </form>
    </aside>
  `;

  document.body.appendChild(root);

  dom.root = root;
  dom.bubble = root.querySelector('#mas-avatar-bubble');
  dom.stage = root.querySelector('#mas-avatar-stage');
  dom.orb = root.querySelector('#mas-avatar-orb');
  dom.video0 = root.querySelector('.mas-avatar-video-0');
  dom.video1 = root.querySelector('.mas-avatar-video-1');
  dom.pose0 = root.querySelector('.mas-avatar-pose-0');
  dom.pose1 = root.querySelector('.mas-avatar-pose-1');
  dom.backdrop = root.querySelector('#mas-avatar-backdrop');
  dom.drawer = root.querySelector('#mas-avatar-drawer');
  dom.drawerOrb = root.querySelector('#mas-drawer-orb');
  dom.statusLabel = root.querySelector('#mas-drawer-status');
  dom.messages = root.querySelector('#mas-drawer-messages');
  dom.quickBar = root.querySelector('#mas-drawer-quick');
  dom.voiceBanner = root.querySelector('#mas-voice-banner');
  dom.voiceTranscript = root.querySelector('#mas-voice-transcript');
  dom.voiceActionBtn = root.querySelector('#mas-voice-action-btn');
  dom.form = root.querySelector('#mas-drawer-form');
  dom.input = root.querySelector('#mas-drawer-input');
  dom.micBtn = root.querySelector('#mas-drawer-mic');
}

function renderQuickReplies() {
  if (!dom.quickBar) return;
  const list = Array.isArray(manifest.quickReplies) ? manifest.quickReplies : [];
  dom.quickBar.innerHTML = list.map((item, idx) => `
    <button type="button" class="mas-quick-chip" data-quick-idx="${idx}">
      ${escapeHtml(item.label)}
    </button>
  `).join('');
}

function appendUserMessage(text) {
  if (!dom.messages) return;
  const el = document.createElement('div');
  el.className = 'mas-msg mas-msg-user';
  el.innerHTML = `<div class="mas-msg-bubble">${escapeHtml(text)}</div>`;
  dom.messages.appendChild(el);
  scrollMessagesToBottom();
}

function appendAssistantResponse(res) {
  if (!dom.messages) return;
  const wrapper = document.createElement('div');
  wrapper.className = 'mas-msg mas-msg-bot';

  let productsHtml = '';
  if (Array.isArray(res.products) && res.products.length > 0) {
    const cards = res.products.map(p => {
      const price = getProductPrice(p);
      const stockOk = (p.stock || 0) > 0;
      const driveId = getDriveId(p.photo || '');
      const photoUrl = p.photo || IMG_PLACEHOLDER;

      return `
        <div class="mas-chat-product" data-product-id="${escapeHtml(p.id)}">
          <img
            src="${escapeHtml(photoUrl)}"
            alt="${escapeHtml(p.name)}"
            class="mas-chat-product-img"
            loading="lazy"
            ${driveId ? `data-drive-id="${escapeHtml(driveId)}"` : ''}
            onerror="handleImgError(this)"
          >
          <div class="mas-chat-product-info">
            <div class="mas-chat-product-name">${escapeHtml(p.name)}</div>
            <div class="mas-chat-product-meta">
              <span class="mas-chat-product-price">${escapeHtml(formatCurrency(price))}</span>
              <span class="mas-chat-stock ${stockOk ? 'in' : 'out'}">${stockOk ? `Stock: ${p.stock}` : 'Agotado'}</span>
            </div>
            <div class="mas-chat-product-actions">
              <button type="button" class="mas-chat-btn-secondary" data-chat-action="view-product" data-value="${escapeHtml(p.id)}">Ver</button>
              ${stockOk ? `<button type="button" class="mas-chat-btn-primary" data-chat-action="add-cart" data-value="${escapeHtml(p.id)}">+ Carrito</button>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');
    productsHtml = `<div class="mas-chat-products">${cards}</div>`;
  }

  let categoriesHtml = '';
  if (Array.isArray(res.categories) && res.categories.length > 0) {
    const chips = res.categories.map(c => `
      <button type="button" class="mas-chat-cat-chip" data-chat-action="filter-category" data-value="${escapeHtml(c.id)}">
        ${escapeHtml(c.icon || '📦')} ${escapeHtml(c.label)}
      </button>
    `).join('');
    categoriesHtml = `<div class="mas-chat-categories">${chips}</div>`;
  }

  let actionsHtml = '';
  if (Array.isArray(res.actions) && res.actions.length > 0) {
    const btns = res.actions.map(act => `
      <button
        type="button"
        class="mas-chat-action-btn ${act.type === 'whatsapp' ? 'is-wa' : ''}"
        data-chat-action="${escapeHtml(act.type)}"
        data-value="${escapeHtml(act.value || '')}"
      >
        ${escapeHtml(act.label)}
      </button>
    `).join('');
    actionsHtml = `<div class="mas-chat-actions">${btns}</div>`;
  }

  wrapper.innerHTML = `
    <div class="mas-msg-bubble">
      <div class="mas-msg-text">${formatSafeRichText(res.text)}</div>
      ${productsHtml}
      ${categoriesHtml}
      ${actionsHtml}
    </div>
  `;

  dom.messages.appendChild(wrapper);
  scrollMessagesToBottom();
}

function scrollMessagesToBottom() {
  if (!dom.messages) return;
  requestAnimationFrame(() => {
    dom.messages.scrollTop = dom.messages.scrollHeight;
  });
}

// ---- FLUJO DE CONVERSACIÓN Y ACCIONES ----

function handleUserQuery(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) return;

  appendUserMessage(query);

  const response = resolveAvatarQuery(query, {
    manifest,
    products: PRODUCTS,
    categories: CATEGORIES,
    cart: state.cart,
    user: state.currentUser,
    wholesaleMinOrder: CONFIG.wholesaleMinOrder,
    formatCurrency
  });

  playAvatarClip(response.clip || 'hablando', { speechText: response.text });
  appendAssistantResponse(response);
}

function executeChatAction(actionType, value, sourceButton) {
  switch (actionType) {
    case 'view-product':
      closeDrawer();
      if (typeof window.openProduct === 'function') {
        window.openProduct(value);
      }
      break;

    case 'add-cart':
      if (typeof window.quickAddToCart === 'function') {
        window.quickAddToCart(value);
        if (sourceButton) {
          sourceButton.textContent = '✓ Agregado';
          sourceButton.classList.add('is-added');
          setTimeout(() => {
            sourceButton.textContent = '+ Carrito';
            sourceButton.classList.remove('is-added');
          }, 1400);
        }
      }
      break;

    case 'filter-category':
    case 'filter_category':
      closeDrawer();
      if (typeof window.navigateTo === 'function') window.navigateTo('home');
      if (typeof window.selectCategory === 'function') window.selectCategory(value);
      break;

    case 'apply_search': {
      closeDrawer();
      if (typeof window.navigateTo === 'function') window.navigateTo('home');
      const searchInput = document.getElementById('search-input');
      if (searchInput) {
        searchInput.value = value;
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      break;
    }

    case 'open_wholesale':
      closeDrawer();
      if (typeof window.openWholesaleModal === 'function') {
        window.openWholesaleModal('new');
      }
      break;

    case 'open_nano':
      closeDrawer();
      if (typeof window.navigateTo === 'function') {
        window.navigateTo('nano');
      }
      break;

    case 'navigate':
      closeDrawer();
      if (typeof window.navigateTo === 'function') {
        window.navigateTo(value);
      }
      break;

    case 'quick_query':
      handleUserQuery(value);
      break;

    case 'whatsapp': {
      const msg = value || 'Hola, vengo del catálogo virtual de Más Accesorios.';
      const url = `https://wa.me/${CONFIG.vendorPhone}?text=${encodeURIComponent(msg)}`;
      window.open(url, '_blank', 'noopener,noreferrer');
      break;
    }

    default:
      break;
  }
}

// ---- ESTADOS VISUALES (ABRIR, CERRAR, MINIMIZAR, ESCALAR, VOZ) ----

function syncMuteButtons() {
  const icon = isMuted ? '🔇' : '🔊';
  dom.root?.querySelectorAll('[data-role="mute-btn"], [data-role="drawer-mute-btn"]').forEach(btn => {
    btn.textContent = icon;
    btn.setAttribute('aria-pressed', String(!isMuted));
  });
  const activeVideo = activeLayerIndex === 0 ? dom.video0 : dom.video1;
  if (activeVideo) activeVideo.muted = isMuted;
}

function toggleMute() {
  isMuted = !isMuted;
  syncMuteButtons();
  if (isMuted) {
    stopBrowserSpeech();
  } else if (!hasRealVideoClips) {
    showToast('Voz activada: Sofía leerá sus respuestas en voz alta', 'success');
  }
}

function applyMinimizedState(minimized, persist = true) {
  isMinimized = Boolean(minimized);
  dom.root?.classList.toggle('is-minimized', isMinimized);
  if (isMinimized) dismissBubble(false);
  if (persist) {
    try {
      sessionStorage.setItem(STORAGE_KEYS.minimized, isMinimized ? '1' : '0');
    } catch (_) { /* ignore */ }
  }
}

function applyScaleState() {
  if (!dom.stage) return;
  dom.stage.dataset.scale = String(scaleLevel);
  try {
    sessionStorage.setItem(STORAGE_KEYS.scale, String(scaleLevel));
  } catch (_) { /* ignore */ }
}

function dismissBubble(persist = true) {
  clearTimeout(bubbleTimer);
  dom.bubble?.classList.remove('is-visible');
  if (persist) {
    try {
      sessionStorage.setItem(STORAGE_KEYS.bubbleDismissed, '1');
    } catch (_) { /* ignore */ }
  }
}

function showInitialBubble() {
  if (isMinimized || isDrawerOpen) return;
  try {
    if (sessionStorage.getItem(STORAGE_KEYS.bubbleDismissed) === '1') return;
  } catch (_) { /* ignore */ }

  if (!dom.bubble) return;
  dom.bubble.style.display = 'block';
  void dom.bubble.offsetWidth;
  dom.bubble.classList.add('is-visible');

  bubbleTimer = setTimeout(() => {
    dismissBubble(true);
  }, 9500);
}

export function openDrawer({ silentGreeting = false } = {}) {
  if (!dom.drawer || !dom.backdrop) return;
  dismissBubble(true);
  isDrawerOpen = true;
  dom.root.classList.add('is-drawer-open');

  // Forzar reflow antes de animar visibilidad
  dom.backdrop.style.display = 'block';
  dom.drawer.style.display = 'flex';
  void dom.drawer.offsetWidth;
  dom.backdrop.classList.add('is-open');
  dom.drawer.classList.add('is-open');

  setAvatarVisualState('idle');

  if (dom.messages && dom.messages.children.length === 0) {
    appendAssistantResponse({
      text: manifest.greeting || FALLBACK_MANIFEST.greeting,
      products: [],
      categories: [],
      actions: []
    });
    if (!silentGreeting) {
      playAvatarClip('saludo', { speechText: manifest.greeting || FALLBACK_MANIFEST.greeting });
    }
  }

  setTimeout(() => {
    if (window.innerWidth >= 768) dom.input?.focus();
  }, 220);
}

export function closeDrawer() {
  if (!dom.drawer || !dom.backdrop) return;
  isDrawerOpen = false;
  dom.root?.classList.remove('is-drawer-open');
  dom.backdrop.classList.remove('is-open');
  dom.drawer.classList.remove('is-open');
  stopVoiceInput();
  stopBrowserSpeech();

  setTimeout(() => {
    if (!isDrawerOpen) {
      dom.backdrop.style.display = 'none';
      dom.drawer.style.display = 'none';
    }
  }, 260);
}

function syncVoiceButtons(active) {
  dom.root?.querySelectorAll('[data-role="voice-btn"]').forEach(btn => {
    btn.classList.toggle('is-listening', Boolean(active));
    btn.setAttribute('aria-pressed', String(Boolean(active)));
  });
  if (active) {
    dom.voiceBanner?.classList.remove('is-error');
    dom.voiceBanner?.classList.add('is-active');
    if (dom.voiceActionBtn) dom.voiceActionBtn.textContent = 'Detener';
  } else {
    dom.voiceBanner?.classList.remove('is-active');
  }
}

function showVoiceErrorBanner(message) {
  if (!dom.voiceBanner || !dom.voiceTranscript) {
    showToast(message, 'warning');
    return;
  }
  dom.voiceBanner.classList.remove('is-active');
  dom.voiceBanner.classList.add('is-error');
  dom.voiceTranscript.textContent = message;
  if (dom.voiceActionBtn) dom.voiceActionBtn.textContent = 'Cerrar';
}

function clearVoiceBanner() {
  dom.voiceBanner?.classList.remove('is-active', 'is-error');
}

function launchSpeechRecognition(langIndex = 0) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  didSubmitVoice = false;
  let lastInterim = '';
  let retryingLang = false;
  const startedAt = Date.now();
  const chosenLang = VOICE_LANGS[langIndex] || 'es';

  isStartingVoice = true;
  clearVoiceBanner();
  syncVoiceButtons(true);
  if (dom.voiceTranscript) dom.voiceTranscript.textContent = 'Iniciando micrófono...';

  recognition = new SpeechRecognition();
  recognition.lang = chosenLang;
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    isStartingVoice = false;
    isListening = true;
    syncVoiceButtons(true);
    if (dom.voiceTranscript) dom.voiceTranscript.textContent = 'Escuchando... habla ahora';
    setAvatarVisualState('listening');
  };

  recognition.onresult = (event) => {
    let interimText = '';
    let finalText = '';

    for (let i = event.resultIndex; i < event.results.length; i++) {
      const piece = event.results[i]?.[0]?.transcript || '';
      if (event.results[i].isFinal) {
        finalText += piece;
      } else {
        interimText += piece;
      }
    }

    const preview = (finalText || interimText).trim();
    if (preview) {
      lastInterim = preview;
      if (dom.voiceTranscript) dom.voiceTranscript.textContent = `"${preview}"`;
      if (dom.input) dom.input.value = preview;
    }

    if (finalText.trim()) {
      didSubmitVoice = true;
      const query = finalText.trim();
      if (dom.input) dom.input.value = '';
      stopVoiceInput({ keepVisualState: true });
      handleUserQuery(query);
    }
  };

  recognition.onerror = (event) => {
    const code = event?.error || 'unknown';
    isStartingVoice = false;

    // Si el idioma es-CO no está soportado, reintentar automáticamente con es-ES / es
    if (code === 'language-not-supported' && langIndex + 1 < VOICE_LANGS.length) {
      retryingLang = true;
      voiceLangIndex = langIndex + 1;
      stopVoiceInput({ keepVisualState: true });
      launchSpeechRecognition(voiceLangIndex);
      return;
    }

    stopVoiceInput();

    if (code === 'aborted') return;

    if (code === 'not-allowed' || code === 'service-not-allowed') {
      showVoiceErrorBanner('Permiso de micrófono bloqueado. Toca el ícono del candado junto a la URL, permite el Micrófono y vuelve a tocar 🎤.');
    } else if (code === 'no-speech') {
      showVoiceErrorBanner('No se escuchó voz. Habla cerca del micrófono apenas aparezca "Escuchando..."');
    } else if (code === 'audio-capture') {
      showVoiceErrorBanner('No se detectó ningún micrófono activo en este dispositivo.');
    } else if (code === 'network') {
      const fastFail = (Date.now() - startedAt) < 1800;
      const msg = fastFail
        ? 'Este navegador bloqueó el servicio de voz (error: network). Si usas Brave, Opera o un bloqueador, prueba en Chrome, Edge o Safari.'
        : 'Error de red en el reconocimiento de voz (network). Verifica tu conexión e intenta de nuevo.';
      showVoiceErrorBanner(msg);
    } else {
      showVoiceErrorBanner(`No se pudo usar el micrófono (${code}). Verifica permisos o intenta en Chrome/Edge/Safari.`);
    }
  };

  recognition.onend = () => {
    isStartingVoice = false;
    if (retryingLang) return;

    if (!didSubmitVoice && lastInterim.trim()) {
      didSubmitVoice = true;
      const query = lastInterim.trim();
      if (dom.input) dom.input.value = '';
      stopVoiceInput({ keepVisualState: true });
      handleUserQuery(query);
      return;
    }
    stopVoiceInput({ keepVisualState: didSubmitVoice });
  };

  try {
    recognition.start();
  } catch (err) {
    isStartingVoice = false;
    stopVoiceInput();
    showVoiceErrorBanner(`No se pudo iniciar el micrófono (${err?.name || 'error'}). Toca 🎤 nuevamente.`);
  }
}

function startVoiceInput() {
  if (!isDrawerOpen) openDrawer({ silentGreeting: true });

  if (!window.isSecureContext) {
    showVoiceErrorBanner('El micrófono requiere HTTPS (GitHub Pages) o localhost para funcionar.');
    return;
  }

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showVoiceErrorBanner('Tu navegador no soporta reconocimiento de voz integrado. Ábrelo en Chrome, Edge o Safari.');
    return;
  }

  if (isListening || isStartingVoice) {
    stopVoiceInput();
    clearVoiceBanner();
    return;
  }

  // Al preguntar por voz, activamos automáticamente la voz de respuesta de Sofía
  stopBrowserSpeech();
  if (isMuted) {
    isMuted = false;
    syncMuteButtons();
  }

  launchSpeechRecognition(voiceLangIndex);
}

function stopVoiceInput({ keepVisualState = false } = {}) {
  isListening = false;
  isStartingVoice = false;
  syncVoiceButtons(false);
  if (!keepVisualState) {
    setAvatarVisualState('idle');
  }
  if (recognition) {
    const ref = recognition;
    recognition = null;
    try { ref.stop(); } catch (_) { /* ignore */ }
  }
}

// ---- EVENTOS ----

function bindEvents() {
  dom.root.addEventListener('click', (e) => {
    const quickBtn = e.target.closest('[data-quick-idx]');
    if (quickBtn) {
      const idx = Number(quickBtn.dataset.quickIdx);
      const item = manifest.quickReplies?.[idx];
      if (item?.query) handleUserQuery(item.query);
      return;
    }

    const chatBtn = e.target.closest('[data-chat-action]');
    if (chatBtn) {
      executeChatAction(chatBtn.dataset.chatAction, chatBtn.dataset.value || '', chatBtn);
      return;
    }

    const actionBtn = e.target.closest('[data-avatar-action]');
    if (!actionBtn) return;

    const action = actionBtn.dataset.avatarAction;
    if (action === 'open-chat') openDrawer();
    else if (action === 'close-chat') closeDrawer();
    else if (action === 'dismiss-bubble') dismissBubble(true);
    else if (action === 'minimize') applyMinimizedState(true, true);
    else if (action === 'restore') {
      applyMinimizedState(false, true);
      if (window.innerWidth < 768) {
        openDrawer();
      } else {
        playAvatarClip('saludo', { speechText: manifest.greeting || FALLBACK_MANIFEST.greeting });
      }
    }
    else if (action === 'toggle-mute') toggleMute();
    else if (action === 'voice') startVoiceInput();
    else if (action === 'stop-voice') {
      stopVoiceInput();
      clearVoiceBanner();
    }
    else if (action === 'resize-down') {
      scaleLevel = Math.max(0, scaleLevel - 1);
      applyScaleState();
    } else if (action === 'resize-up') {
      scaleLevel = Math.min(2, scaleLevel + 1);
      applyScaleState();
    }
  });

  dom.form.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = dom.input.value.trim();
    if (!val) return;
    dom.input.value = '';
    handleUserQuery(val);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isDrawerOpen) {
      closeDrawer();
    }
  });
}

// ---- CICLO DE VIDA PÚBLICO ----

export function notifyAvatarScreenChange(screenId) {
  if (!dom.root) return;

  const hiddenScreens = new Set(['login', 'analytics']);
  const compactScreens = new Set(['detail', 'confirm', 'cart']);

  if (hiddenScreens.has(screenId)) {
    dom.root.classList.add('is-hidden');
    if (isDrawerOpen) closeDrawer();
    return;
  }

  dom.root.classList.remove('is-hidden');

  if (compactScreens.has(screenId)) {
    dom.root.classList.add('is-screen-compact');
    dismissBubble(false);
  } else {
    dom.root.classList.remove('is-screen-compact');
  }
}

export async function initAvatar() {
  if (isInitialized) return;
  isInitialized = true;

  try {
    const res = await fetch('avatar/manifest.json?v=1.1', { cache: 'no-cache' });
    if (res.ok) {
      const loaded = await res.json();
      if (loaded && typeof loaded === 'object') {
        manifest = { ...FALLBACK_MANIFEST, ...loaded };
      }
    }
  } catch (_) {
    // Usar fallback integrado sin romper el catálogo
  }

  hasRealVideoClips = detectConfiguredClips(manifest);
  hasCutoutPoses = detectConfiguredPoses(manifest);

  // Precargar voces del navegador para TTS en español
  if ('speechSynthesis' in window) {
    const loadVoices = () => {
      cachedVoices = window.speechSynthesis.getVoices?.() || [];
    };
    loadVoices();
    window.speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
  }

  // Precargar poses transparentes en segundo plano para transiciones instantáneas
  if (hasCutoutPoses) {
    Object.values(manifest.media.poses).forEach(src => {
      const url = resolveAssetUrl(src);
      if (url) {
        const pre = new Image();
        pre.src = url;
      }
    });
  }

  buildAvatarMarkup();
  renderQuickReplies();
  bindEvents();

  // Restaurar preferencias de sesión; en móvil iniciar compacto si el usuario ya lo minimizó
  try {
    const savedMin = sessionStorage.getItem(STORAGE_KEYS.minimized);
    const savedScale = sessionStorage.getItem(STORAGE_KEYS.scale);
    if (savedScale !== null) scaleLevel = Math.min(2, Math.max(0, Number(savedScale) || 1));
    applyScaleState();
    if (savedMin === '1') {
      applyMinimizedState(true, false);
    } else {
      applyMinimizedState(false, false);
    }
  } catch (_) {
    applyScaleState();
  }

  syncMuteButtons();
  notifyAvatarScreenChange(state.currentScreen);

  // Saludo suave tras cargar pantalla principal
  setTimeout(() => {
    if (!dom.root.classList.contains('is-hidden') && !dom.root.classList.contains('is-screen-compact')) {
      showInitialBubble();
      playAvatarClip('saludo', { speechText: manifest.greeting || FALLBACK_MANIFEST.greeting });
    }
  }, 1600);
}
