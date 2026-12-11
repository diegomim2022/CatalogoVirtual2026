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
import { createVoiceController } from './avatar-voice.js';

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
  minimized: 'mas_avatar_minimized_v2',
  bubbleDismissed: 'mas_avatar_bubble_seen_v2',
  scale: 'mas_avatar_scale_v1'
};

let manifest = FALLBACK_MANIFEST;
let isInitialized = false;
let isDrawerOpen = false;
let isMinimized = true; // Siempre inicia recogida para no tapar productos del catálogo
let isMuted = false; // Voz lista al interactuar (nunca suena en carga automática sin toque)
let scaleLevel = 1; // 0 = compacto, 1 = normal, 2 = grande (desktop)
let activeLayerIndex = 0;
let activePoseLayerIndex = 0;
let idleTimer = null;
let speakFallbackTimer = null;
let bubbleTimer = null;
let scrollHideTimer = null;
let lastScrollY = 0;
let voiceController = null;
let hasRealVideoClips = false;
let hasCutoutPoses = false;
const speechHistory = [];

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
  // En Safari/iOS WebM VP9 NO soporta transparencia (muestra fondo negro):
  // exigir .mov (HEVC alfa) o caer limpiamente a las poses .webp transparentes.
  if (prefersHevcAlpha()) {
    return resolveAssetUrl(clipEntry.mov || '');
  }
  const chosen = [clipEntry.webm, clipEntry.mov].find(src => typeof src === 'string' && src.trim() !== '');
  return resolveAssetUrl(chosen || '');
}

function videoClipsHaveAudio() {
  return Boolean(hasRealVideoClips && manifest?.media?.videoHasAudio);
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
  if (dom.drawerHero) {
    dom.drawerHero.dataset.state = visualState;
  }
  if (dom.statusLabel) {
    const mode = state.currentUser?.type === 'Mayorista' ? 'Mayorista' : 'Visitante';
    const activity = visualState === 'listening'
      ? 'Escuchando...'
      : visualState === 'speaking'
        ? 'Hablando...'
        : `En línea · ${mode}`;
    dom.statusLabel.textContent = activity;
  }
}

function scheduleIdleLoop(delayMs = 0) {
  clearTimeout(idleTimer);
  const idleList = manifest?.media?.clips?.reposo;
  if (!Array.isArray(idleList) || idleList.length === 0) return;

  const validClips = idleList.filter(c => resolveClipUrl(c));
  if (validClips.length === 0) return;

  const startIdle = () => {
    const pick = validClips[Math.floor(Math.random() * validClips.length)];
    playVideoEntry(pick, { loop: pick.loop !== false, isIdle: true });
  };

  if (delayMs <= 0) {
    startIdle();
  } else {
    idleTimer = setTimeout(startIdle, delayMs);
  }
}

function playVideoEntry(clipEntry, { loop = false, isIdle = false } = {}) {
  const url = resolveClipUrl(clipEntry);
  if (!url || !dom.video0 || !dom.video1) {
    triggerPoseOrPlaceholderAnimation(isIdle ? 'reposo' : 'hablando');
    return false;
  }

  clearTimeout(idleTimer);
  const currentVideo = activeLayerIndex === 0 ? dom.video0 : dom.video1;

  // Evitar recarga/parpadeo si el mismo clip ya está activo y reproduciéndose
  if (currentVideo.dataset.clipUrl === url && currentVideo.classList.contains('is-active')) {
    currentVideo.loop = Boolean(loop);
    if (currentVideo.paused) currentVideo.play().catch(() => {});
    setAvatarVisualState(isIdle ? 'idle' : 'speaking');
    return true;
  }

  const nextIndex = activeLayerIndex === 0 ? 1 : 0;
  const nextVideo = nextIndex === 0 ? dom.video0 : dom.video1;

  nextVideo.pause();
  nextVideo.loop = Boolean(loop);
  nextVideo.muted = (isIdle || !videoClipsHaveAudio()) ? true : isMuted;
  nextVideo.dataset.clipUrl = url;
  nextVideo.src = url;
  nextVideo.load();

  let swapped = false;
  const performSwap = () => {
    if (swapped) return;
    swapped = true;

    nextVideo.play().catch(() => {
      nextVideo.muted = true;
      nextVideo.play().catch(() => {});
    });

    nextVideo.classList.add('is-active');
    currentVideo.classList.remove('is-active');
    activeLayerIndex = nextIndex;
    dom.stage?.classList.add('has-video');
    setAvatarVisualState(isIdle ? 'idle' : 'speaking');

    const fadeMs = manifest?.media?.crossfadeMs || 180;
    setTimeout(() => {
      if (currentVideo !== nextVideo) currentVideo.pause();
    }, fadeMs + 40);
  };

  nextVideo.oncanplay = performSwap;
  nextVideo.onerror = () => {
    dom.stage?.classList.remove('has-video');
    triggerPoseOrPlaceholderAnimation(isIdle ? 'reposo' : 'hablando');
  };
  nextVideo.onended = () => {
    if (!loop) {
      setAvatarVisualState('idle');
      scheduleIdleLoop(0);
    }
  };

  setTimeout(performSwap, 550);
  return true;
}

function crossfadePose(poseKey) {
  if (!hasCutoutPoses || !dom.pose0 || !dom.pose1) return;
  const url = resolvePoseUrl(poseKey);
  if (!url) return;

  // Sincronizar también el escenario integrado dentro del panel móvil
  if (dom.drawerPose && dom.drawerPose.dataset.poseUrl !== url) {
    dom.drawerPose.dataset.poseUrl = url;
    dom.drawerPose.src = url;
  }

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

function getVoiceApiUrl() {
  const raw = (CONFIG.voiceApiUrl || manifest?.voice?.apiUrl || '').trim();
  return raw ? raw.replace(/\/+$/, '') : '';
}

function triggerPoseOrPlaceholderAnimation(clipKey, { holdDurationMs = 2800 } = {}) {
  clearTimeout(speakFallbackTimer);
  const isIdle = clipKey === 'reposo';
  const targetState = isIdle ? 'idle' : 'speaking';
  setAvatarVisualState(targetState);
  crossfadePose(clipKey);

  if (!isIdle) {
    speakFallbackTimer = setTimeout(() => {
      if (!voiceController?.isSpeaking()) {
        setAvatarVisualState('idle');
        crossfadePose('reposo');
      }
    }, holdDurationMs);
  }
}

export function playAvatarClip(clipKey, { speechText = '' } = {}) {
  clearTimeout(speakFallbackTimer);
  const clips = manifest?.media?.clips || {};
  const entry = clips[clipKey];
  const isIdle = clipKey === 'reposo';

  let startedVideo = false;
  let videoLoops = false;

  if (Array.isArray(entry)) {
    const valid = entry.filter(c => resolveClipUrl(c));
    if (valid.length > 0) {
      videoLoops = valid[0].loop !== false && isIdle;
      startedVideo = playVideoEntry(valid[0], { loop: videoLoops, isIdle });
    }
  } else if (entry && resolveClipUrl(entry)) {
    videoLoops = Boolean(entry.loop);
    startedVideo = playVideoEntry(entry, { loop: videoLoops, isIdle });
  } else if (!isIdle && clips.hablando && resolveClipUrl(clips.hablando)) {
    videoLoops = Boolean(clips.hablando.loop);
    startedVideo = playVideoEntry(clips.hablando, { loop: videoLoops, isIdle: false });
  }

  // Si los clips son de video sin audio propio (Veo silencioso) o estamos en modo poses,
  // sincronizamos la voz hablada (TTS) y volvemos a 'reposo' al terminar.
  if (speechText && !isMuted && !videoClipsHaveAudio() && voiceController) {
    if (!startedVideo) {
      triggerPoseOrPlaceholderAnimation(clipKey, { holdDurationMs: 14000 });
    } else if (hasCutoutPoses) {
      // Mantener sincronizada la pose dentro del panel móvil aunque desktop use video WebM
      crossfadePose(clipKey);
    }
    voiceController.speak(speechText, {
      onEnd: () => {
        playAvatarClip('reposo');
      }
    });
    return;
  }

  if (startedVideo) {
    // Si estamos en silencio y el clip 'hablando' es en bucle, volver suavemente a 'reposo' tras 5.5 s
    if (!isIdle && videoLoops) {
      speakFallbackTimer = setTimeout(() => {
        if (!voiceController?.isSpeaking()) {
          playAvatarClip('reposo');
        }
      }, 5500);
    }
    return;
  }

  triggerPoseOrPlaceholderAnimation(clipKey, { holdDurationMs: 2800 });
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
  root.className = 'mas-avatar-root is-minimized';
  root.innerHTML = `
    <!-- Micro-invitación sutil (una sola vez, sin tapar productos) -->
    <div id="mas-avatar-bubble" class="mas-avatar-bubble" role="status" aria-live="polite">
      <button type="button" class="mas-avatar-bubble-cta" data-avatar-action="open-chat">
        <span class="mas-avatar-bubble-spark">✨</span> ¿Buscas algo? Pregúntame
      </button>
      <button type="button" class="mas-avatar-bubble-close" data-avatar-action="dismiss-bubble" aria-label="Cerrar aviso">&times;</button>
    </div>

    <!-- Escenario flotante de cuerpo completo (solo desktop junto al chat abierto) -->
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

      <!-- Barra de controles flotantes solo en desktop con el chat abierto -->
      <div class="mas-avatar-toolbar" role="toolbar" aria-label="Controles del avatar">
        <button type="button" class="mas-avatar-ctrl" data-avatar-action="voice" data-role="voice-btn" title="Preguntar por voz a ${name}" aria-label="Preguntar por voz">🎤</button>
        <button type="button" class="mas-avatar-ctrl" data-avatar-action="toggle-mute" data-role="mute-btn" title="Activar o silenciar voz" aria-label="Silenciar audio">🔊</button>
        <button type="button" class="mas-avatar-ctrl mas-avatar-ctrl-desktop" data-avatar-action="resize-down" title="Reducir tamaño" aria-label="Reducir tamaño">－</button>
        <button type="button" class="mas-avatar-ctrl mas-avatar-ctrl-desktop" data-avatar-action="resize-up" title="Aumentar tamaño" aria-label="Aumentar tamaño">＋</button>
      </div>
    </div>

    <!-- Botón recogido y discreto (estado por defecto, nunca tapa productos) -->
    <button type="button" id="mas-avatar-orb" class="mas-avatar-orb" data-avatar-action="restore" aria-label="Preguntarle a ${name}" title="Preguntarle a ${name}">
      <span class="mas-avatar-orb-core">${headshot ? `<img class="mas-avatar-orb-photo" src="${escapeHtml(headshot)}" alt="${name}">` : '✨'}</span>
      <span class="mas-avatar-orb-dot" aria-hidden="true"></span>
      <span class="mas-avatar-orb-label">${name}</span>
    </button>

    <!-- Backdrop y Drawer Interactivo -->
    <div id="mas-avatar-backdrop" class="mas-avatar-backdrop" data-avatar-action="close-chat"></div>
    <aside id="mas-avatar-drawer" class="mas-avatar-drawer" role="dialog" aria-modal="true" aria-label="Chat con ${brandTitle}">
      <header id="mas-drawer-hero" class="mas-drawer-header" data-state="idle">
        <div class="mas-drawer-identity">
          <div id="mas-drawer-orb" class="mas-drawer-orb" data-state="idle" aria-hidden="true">
            ${poster
              ? `<img id="mas-drawer-pose" class="mas-drawer-pose-img" src="${escapeHtml(poster)}" data-pose-url="${escapeHtml(poster)}" alt="${name}">`
              : (headshot ? `<img class="mas-drawer-orb-photo" src="${escapeHtml(headshot)}" alt="">` : '✨')}
          </div>
          <div class="mas-drawer-meta">
            <h3 class="mas-drawer-title">${brandTitle}</h3>
            <div class="mas-drawer-status-row">
              <span class="mas-drawer-live-dot" aria-hidden="true"></span>
              <p id="mas-drawer-status" class="mas-drawer-status">En línea</p>
              <span class="mas-drawer-wave" aria-hidden="true"><i></i><i></i><i></i></span>
            </div>
          </div>
        </div>
        <div class="mas-drawer-header-actions">
          <button type="button" class="mas-drawer-voice-pill" data-avatar-action="toggle-mute" data-role="drawer-mute-btn" title="Activar o silenciar voz" aria-label="Alternar sonido">🔊 Voz</button>
          <button type="button" class="mas-drawer-icon-btn" data-avatar-action="close-chat" title="Recoger asistente" aria-label="Cerrar chat">&times;</button>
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
          placeholder="Escribe o toca 🎤 para hablar..."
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
  dom.drawerHero = root.querySelector('#mas-drawer-hero');
  dom.drawerPose = root.querySelector('#mas-drawer-pose');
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

  const speechIdx = speechHistory.length;
  speechHistory.push(String(res.text || ''));

  wrapper.innerHTML = `
    <div class="mas-msg-bubble">
      <div class="mas-msg-text">${formatSafeRichText(res.text)}</div>
      ${productsHtml}
      ${categoriesHtml}
      ${actionsHtml}
      <div class="mas-msg-footer">
        <button type="button" class="mas-msg-speak-btn" data-chat-action="speak-message" data-value="${speechIdx}" aria-label="Escuchar mensaje">🔊 Escuchar</button>
      </div>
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
      voiceController?.unlockAudio({ primeSpeech: false });
      handleUserQuery(value);
      break;

    case 'start_voice':
      startVoiceInput();
      break;

    case 'speak-message': {
      const textToRead = speechHistory[Number(value)] || '';
      if (!textToRead) break;
      if (isMuted) {
        isMuted = false;
        syncMuteButtons();
      }
      voiceController?.unlockAudio({ primeSpeech: false });
      playAvatarClip('hablando', { speechText: textToRead });
      break;
    }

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
  dom.root?.querySelectorAll('[data-role="mute-btn"]').forEach(btn => {
    btn.textContent = icon;
    btn.setAttribute('aria-pressed', String(!isMuted));
  });
  dom.root?.querySelectorAll('[data-role="drawer-mute-btn"]').forEach(btn => {
    btn.textContent = isMuted ? '🔇 Silencio' : '🔊 Voz';
    btn.classList.toggle('is-muted', isMuted);
    btn.setAttribute('aria-pressed', String(!isMuted));
  });
  const activeVideo = activeLayerIndex === 0 ? dom.video0 : dom.video1;
  if (activeVideo) activeVideo.muted = videoClipsHaveAudio() ? isMuted : true;
}

function toggleMute() {
  isMuted = !isMuted;
  syncMuteButtons();
  if (isMuted) {
    voiceController?.stopSpeaking();
    playAvatarClip('reposo');
  } else {
    // Desbloquear audio síncronamente dentro del toque del usuario (clave en iPhone)
    voiceController?.unlockAudio({ primeSpeech: false });
    if (!videoClipsHaveAudio()) {
      const lastText = speechHistory.length > 0 ? speechHistory[speechHistory.length - 1] : '';
      if (isDrawerOpen && lastText) {
        playAvatarClip('hablando', { speechText: lastText });
      } else {
        voiceController?.speak('Voz activada');
      }
    }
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
  if (isDrawerOpen) return;
  try {
    if (sessionStorage.getItem(STORAGE_KEYS.bubbleDismissed) === '1') return;
  } catch (_) { /* ignore */ }

  if (!dom.bubble) return;
  dom.bubble.style.display = 'flex';
  void dom.bubble.offsetWidth;
  dom.bubble.classList.add('is-visible');

  bubbleTimer = setTimeout(() => {
    dismissBubble(true);
  }, 4800);
}

export function openDrawer({ silentGreeting = false } = {}) {
  if (!dom.drawer || !dom.backdrop) return;
  dismissBubble(true);
  isDrawerOpen = true;
  dom.root.classList.remove('is-scrolling');
  dom.root.classList.add('is-drawer-open');
  document.body.classList.remove('is-catalog-scrolling');
  document.body.classList.add('mas-avatar-drawer-open');

  // En desktop mostrar a Sofía junto al chat; en móvil vive integrada en la cabecera del panel
  if (window.innerWidth >= 768) {
    applyMinimizedState(false, false);
  }

  // Forzar reflow antes de animar visibilidad
  dom.backdrop.style.display = 'block';
  dom.drawer.style.display = 'flex';
  void dom.drawer.offsetWidth;
  dom.backdrop.classList.add('is-open');
  dom.drawer.classList.add('is-open');

  setAvatarVisualState('idle');

  if (dom.messages && dom.messages.children.length === 0) {
    const greetingText = manifest.greeting || FALLBACK_MANIFEST.greeting;
    appendAssistantResponse({
      text: greetingText,
      products: [],
      categories: [],
      actions: [
        { type: 'start_voice', label: '🎤 Hablar con Sofía' },
        { type: 'quick_query', label: '🔥 Ver ofertas', value: 'ver ofertas' },
        { type: 'quick_query', label: '💰 Precios mayoristas', value: 'precios mayoristas' },
        { type: 'quick_query', label: '📦 Categorías', value: 'que categorias tienen' }
      ]
    });
    if (!silentGreeting) {
      voiceController?.unlockAudio({ primeSpeech: false });
      playAvatarClip('saludo', { speechText: greetingText });
    }
  } else if (!silentGreeting) {
    voiceController?.unlockAudio({ primeSpeech: true });
    playAvatarClip('reposo');
  }

  setTimeout(() => {
    if (window.innerWidth >= 768) dom.input?.focus();
  }, 220);
}

export function closeDrawer() {
  if (!dom.drawer || !dom.backdrop) return;
  isDrawerOpen = false;
  dom.root?.classList.remove('is-drawer-open');
  document.body.classList.remove('mas-avatar-drawer-open');
  dom.backdrop.classList.remove('is-open');
  dom.drawer.classList.remove('is-open');
  voiceController?.stopListening({ cancelUpload: true });
  voiceController?.stopSpeaking();
  clearVoiceBanner();

  // Al cerrar el chat, recoger siempre el avatar para dejar el catálogo 100% libre
  applyMinimizedState(true, false);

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
  if (!active) {
    dom.voiceBanner?.classList.remove('is-active');
  }
}

function showVoiceListeningBanner(text, btnLabel = 'Detener') {
  if (!dom.voiceBanner || !dom.voiceTranscript) return;
  dom.voiceBanner.classList.remove('is-error');
  dom.voiceBanner.classList.add('is-active');
  dom.voiceTranscript.textContent = text;
  if (dom.voiceActionBtn) dom.voiceActionBtn.textContent = btnLabel;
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

function startVoiceInput() {
  if (!isDrawerOpen) openDrawer({ silentGreeting: true });
  voiceController?.startListening();
}

function handleVoiceBannerAction() {
  if (voiceController?.isListening()) {
    // Si estamos grabando con Worker universal, pulsar "Enviar" finaliza y transcribe
    const usingWorker = Boolean(getVoiceApiUrl());
    voiceController.stopListening({ cancelUpload: !usingWorker });
    if (!usingWorker) clearVoiceBanner();
  } else {
    clearVoiceBanner();
  }
}

// ---- EVENTOS ----

function bindEvents() {
  dom.root.addEventListener('click', (e) => {
    const quickBtn = e.target.closest('[data-quick-idx]');
    if (quickBtn) {
      const idx = Number(quickBtn.dataset.quickIdx);
      const item = manifest.quickReplies?.[idx];
      if (item?.query) {
        voiceController?.unlockAudio({ primeSpeech: false });
        handleUserQuery(item.query);
      }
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
      openDrawer();
    }
    else if (action === 'toggle-mute') toggleMute();
    else if (action === 'voice') startVoiceInput();
    else if (action === 'stop-voice') handleVoiceBannerAction();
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
    voiceController?.unlockAudio({ primeSpeech: false });
    handleUserQuery(val);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isDrawerOpen) {
      closeDrawer();
    }
  });

  // Auto-replegar los botones flotantes al hacer scroll para no tapar fotos ni botones "+"
  window.addEventListener('scroll', () => {
    if (isDrawerOpen || !dom.root) return;
    const currentY = window.scrollY || window.pageYOffset || 0;
    const scrollingDown = currentY > lastScrollY + 4;
    lastScrollY = currentY;

    if (currentY > 24) {
      dismissBubble(false);
    }

    if (scrollingDown && currentY > 40) {
      dom.root.classList.add('is-scrolling');
      document.body.classList.add('is-catalog-scrolling');
    } else if (currentY <= 30) {
      dom.root.classList.remove('is-scrolling');
      document.body.classList.remove('is-catalog-scrolling');
    }

    clearTimeout(scrollHideTimer);
    scrollHideTimer = setTimeout(() => {
      dom.root?.classList.remove('is-scrolling');
      document.body.classList.remove('is-catalog-scrolling');
    }, 750);
  }, { passive: true });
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
    const res = await fetch('avatar/manifest.json?v=1.2', { cache: 'no-cache' });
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

  voiceController = createVoiceController({
    getVoiceApiUrl,
    isMuted: () => isMuted,
    hasRealVideoClips: () => videoClipsHaveAudio(),
    onStateChange: (st) => {
      setAvatarVisualState(st);
      if (st === 'idle') {
        if (hasRealVideoClips) scheduleIdleLoop(0);
        else crossfadePose('reposo');
      }
    },
    onVoiceButtonSync: syncVoiceButtons,
    onBannerListening: showVoiceListeningBanner,
    onBannerError: showVoiceErrorBanner,
    onBannerClear: clearVoiceBanner,
    onTranscriptPreview: (text) => {
      showVoiceListeningBanner(`"${text}"`, 'Detener');
      if (dom.input) dom.input.value = text;
    },
    onTranscriptFinal: (text) => {
      if (dom.input) dom.input.value = '';
      handleUserQuery(text);
    },
    onUnmuteForVoice: () => {
      if (isMuted) {
        isMuted = false;
        syncMuteButtons();
      }
    }
  });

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

  // Iniciar siempre recogida para mantener el catálogo 100% limpio
  try {
    const savedScale = sessionStorage.getItem(STORAGE_KEYS.scale);
    if (savedScale !== null) scaleLevel = Math.min(2, Math.max(0, Number(savedScale) || 1));
  } catch (_) { /* ignore */ }
  applyScaleState();
  applyMinimizedState(true, false);

  syncMuteButtons();
  notifyAvatarScreenChange(state.currentScreen);

  // Micro-invitación sutil una sola vez por sesión (sin reproducir audio ni desplegar cuerpo completo)
  setTimeout(() => {
    if (!isDrawerOpen && !dom.root.classList.contains('is-hidden') && !dom.root.classList.contains('is-screen-compact') && (window.scrollY || 0) < 60) {
      showInitialBubble();
    }
  }, 2400);
}
