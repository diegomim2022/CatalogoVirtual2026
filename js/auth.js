// ============================================
// AUTENTICACIÓN, SESIÓN Y HEADER
// ============================================

import { CONFIG } from './config.js';
import {
  state,
  PRODUCTS,
  DEMO_CLIENTS
} from './state.js';
import { persistSession } from './storage.js';
import { updateCartBadge, repriceCart } from './cart.js';
import { openProduct, renderDetail } from './detail.js';
import { stopPromoRotation, renderCatalog } from './catalog.js';
import { formatCurrency, showToast } from './utils.js';

export function initLogin() {
  const btnVisitor = document.getElementById('btn-enter-visitor');
  const btnShowWholesale = document.getElementById('btn-show-wholesale');
  const btnCancelWholesale = document.getElementById('btn-cancel-wholesale');
  const loginOptions = document.getElementById('login-options');
  const loginForm = document.getElementById('login-form');
  const loginIdInput = document.getElementById('login-id');
  const instructions = document.getElementById('login-instructions');

  if (btnVisitor) {
    btnVisitor.addEventListener('click', (e) => {
      e.preventDefault();
      loginAsVisitor();
    });
  }

  if (btnShowWholesale) {
    btnShowWholesale.addEventListener('click', () => {
      loginOptions.style.display = 'none';
      instructions.style.display = 'none';
      loginForm.style.display = 'block';
      loginIdInput.required = true;
    });
  }

  if (btnCancelWholesale) {
    btnCancelWholesale.addEventListener('click', () => {
      loginForm.style.display = 'none';
      loginOptions.style.display = 'flex';
      instructions.style.display = 'block';
      loginIdInput.required = false;
      loginIdInput.value = '';
      document.getElementById('login-error').classList.remove('show');
    });
  }

  if (loginForm) {
    loginForm.addEventListener('submit', handleWholesaleLogin);
  }
}

export function loginAsVisitor() {
  state.currentUser = {
    id: 'visitante-' + Date.now().toString().slice(-4),
    name: 'Visitante',
    type: 'Usuario Final',
    phone: ''
  };
  finishLogin();
}

export function handleWholesaleLogin(e) {
  e.preventDefault();
  const clientId = document.getElementById('login-id').value.trim().replace(/[<>"'&]/g, '');
  const errorEl = document.getElementById('login-error');

  if (!clientId) return;

  // Buscar cliente registrado por número de documento
  const registeredClient = DEMO_CLIENTS.find(c => c.id === clientId);

  if (registeredClient) {
    // Cliente registrado — entra como Mayorista
    state.currentUser = {
      id: registeredClient.id,
      name: registeredClient.name,
      type: 'Mayorista',
      phone: registeredClient.phone,
      isGuestWholesale: false
    };
    repriceCart();
    errorEl.classList.remove('show');
    finishLogin();
  } else {
    // Cliente no registrado — error
    errorEl.textContent = 'Documento no encontrado o no autorizado.';
    errorEl.classList.add('show');
  }
}

export function handlePostLogin() {
  const urlParams = new URLSearchParams(window.location.search);
  const prodId = urlParams.get('producto') || urlParams.get('ref');
  const productExists = PRODUCTS.some(p => p.id === prodId || p.reference === prodId || p.rawId === prodId);

  if (prodId && productExists) {
    openProduct(prodId);
  } else {
    window.navigateTo('home');
  }

  updateCartBadge();
  updateWholesaleUi();
}

export function updateWholesaleUi() {
  // Restaurar visibilidad de pestaña Nanocarbon
  const nanoBtn = document.getElementById('nav-btn-nano');
  if (nanoBtn && state.currentUser) {
    nanoBtn.classList.toggle('nav-item-nano-hidden', state.currentUser.type !== 'Mayorista');
  }

  const bar = document.getElementById('wholesale-cta-bar');
  if (!bar || !state.currentUser) return;

  if (state.currentUser.type === 'Mayorista') {
    const minNote = state.currentUser.isGuestWholesale
      ? ` • Mín. ${formatCurrency(CONFIG.wholesaleMinOrder)}`
      : '';
    bar.classList.add('is-wholesale');
    bar.innerHTML = `
      <span class="wholesale-cta-text">💎 Precios Mayoristas activos${minNote}</span>
      <button type="button" class="wholesale-cta-btn secondary" onclick="switchToRetailMode()">Ver Detal</button>
    `;
  } else {
    bar.classList.remove('is-wholesale');
    bar.innerHTML = `
      <span class="wholesale-cta-text">💼 ¿Eres Mayorista? Toca para ver lista de precios</span>
      <button type="button" class="wholesale-cta-btn" onclick="openWholesaleModal('new')">Soy Mayorista →</button>
    `;
  }
}

export function handleHeaderUserClick() {
  if (state.currentUser?.type === 'Mayorista') {
    switchToRetailMode();
  } else {
    openWholesaleModal('new');
  }
}

export function openWholesaleModal(tab = 'new') {
  const modal = document.getElementById('wholesale-access-modal');
  if (!modal) return;
  switchWholesaleTab(tab);
  const err1 = document.getElementById('ws-reg-error');
  const err2 = document.getElementById('ws-new-error');
  if (err1) err1.textContent = '';
  if (err2) err2.textContent = '';
  modal.classList.add('show');
}

export function closeWholesaleModal() {
  const modal = document.getElementById('wholesale-access-modal');
  if (modal) modal.classList.remove('show');
}

export function switchWholesaleTab(tab) {
  const isNew = tab === 'new';
  const btnNew = document.getElementById('ws-tab-new');
  const btnReg = document.getElementById('ws-tab-reg');
  const formNew = document.getElementById('ws-new-form');
  const formReg = document.getElementById('ws-reg-form');
  if (btnNew) btnNew.classList.toggle('active', isNew);
  if (btnReg) btnReg.classList.toggle('active', !isNew);
  if (formNew) formNew.style.display = isNew ? 'block' : 'none';
  if (formReg) formReg.style.display = isNew ? 'none' : 'block';
}

export function switchToRetailMode() {
  state.currentUser = {
    id: 'visitante-' + Date.now().toString().slice(-4),
    name: 'Visitante',
    type: 'Usuario Final',
    phone: '',
    isGuestWholesale: false
  };
  repriceCart();
  renderHeader();
  updateWholesaleUi();
  persistSession();
  if (state.currentScreen === 'detail') renderDetail();
  else renderCatalog();
  showToast('Mostrando precios de Usuario Final');
}

export function initWholesaleModal() {
  const regForm = document.getElementById('ws-reg-form');
  const newForm = document.getElementById('ws-new-form');

  if (regForm) {
    regForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const doc = (document.getElementById('ws-reg-id')?.value || '').trim().replace(/[<>"'&]/g, '');
      const err = document.getElementById('ws-reg-error');
      const client = DEMO_CLIENTS.find(c => c.id === doc);
      if (!client) {
        if (err) err.textContent = 'Documento no encontrado. Usa "Soy tienda nueva" para ver precios.';
        return;
      }
      state.currentUser = {
        id: client.id,
        name: client.name,
        type: 'Mayorista',
        phone: client.phone,
        isGuestWholesale: false
      };
      repriceCart();
      renderHeader();
      updateWholesaleUi();
      persistSession();
      closeWholesaleModal();
      if (state.currentScreen === 'detail') renderDetail();
      else renderCatalog();
      showToast(`Bienvenido ${client.name} · Precios Mayoristas activos`);
    });
  }

  if (newForm) {
    newForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = (document.getElementById('ws-new-name')?.value || '').trim().replace(/[<>"'&]/g, '');
      const city = (document.getElementById('ws-new-city')?.value || '').trim().replace(/[<>"'&]/g, '');
      const phone = (document.getElementById('ws-new-phone')?.value || '').replace(/\D/g, '');
      const err = document.getElementById('ws-new-error');
      if (name.length < 2 || phone.length < 7) {
        if (err) err.textContent = 'Ingresa tu nombre/negocio y un WhatsApp válido.';
        return;
      }
      state.currentUser = {
        id: 'MAY-' + phone.slice(-6),
        name: city ? `${name} (${city})` : name,
        type: 'Mayorista',
        phone: phone,
        isGuestWholesale: true
      };
      repriceCart();
      renderHeader();
      updateWholesaleUi();
      persistSession();
      closeWholesaleModal();
      if (typeof Analytics !== 'undefined') {
        Analytics.trackAccess(state.currentUser.id, state.currentUser.name);
      }
      if (state.currentScreen === 'detail') renderDetail();
      else renderCatalog();
      showToast(`Precios Mayoristas activos · Mínimo ${formatCurrency(CONFIG.wholesaleMinOrder)}`);
    });
  }
}

export function finishLogin() {
  // Track access for analytics
  if (typeof Analytics !== 'undefined') {
    Analytics.trackAccess(state.currentUser.id, state.currentUser.name);
  }

  handlePostLogin();
  renderHeader();
  persistSession();
}

export function logout() {
  state.currentUser = {
    id: 'visitante-' + Date.now().toString().slice(-4),
    name: 'Visitante',
    type: 'Usuario Final',
    phone: '',
    isGuestWholesale: false
  };
  state.cart = [];
  state.searchQuery = '';
  state.selectedCategory = 'all';
  state.visibleProductCount = CONFIG.productsPerPage;
  const loginIdInput = document.getElementById('login-id');
  if (loginIdInput) loginIdInput.value = '';
  stopPromoRotation();
  if (state.paginationObserver) { state.paginationObserver.disconnect(); state.paginationObserver = null; }
  localStorage.removeItem('catalogo_session');

  // Ocultar pestaña Nanocarbon al cerrar sesión
  const nanoBtn = document.getElementById('nav-btn-nano');
  if (nanoBtn) nanoBtn.classList.add('nav-item-nano-hidden');

  repriceCart();
  renderHeader();
  updateWholesaleUi();
  updateCartBadge();
  window.navigateTo('home');
  showToast('Sesión cerrada · Modo Visitante');
}

export function renderHeader() {
  if (!state.currentUser) return;
  const el = document.getElementById('header-user-name');
  const avatar = document.getElementById('header-avatar');
  const type = document.getElementById('header-user-type');

  const userName = state.currentUser.name || 'Cliente';
  if (el) el.textContent = userName;
  if (avatar) avatar.textContent = userName.charAt(0).toUpperCase();
  if (type) {
    if (state.currentUser.type === 'Mayorista') {
      type.textContent = '💎 Mayorista · Cambiar a Detal';
      type.classList.add('is-wholesale');
    } else {
      type.textContent = '👤 Visitante · Clic aquí: Soy Mayorista 💼';
      type.classList.remove('is-wholesale');
    }
  }
}

export function requestAdminAccess() {
  if (state.adminAuthenticated) {
    window.navigateTo('analytics');
  } else {
    const modal = document.getElementById('admin-pin-modal');
    const errorEl = document.getElementById('admin-pin-error');
    const input = document.getElementById('admin-pin-input');
    if (errorEl) errorEl.textContent = '';
    if (input) input.value = '';
    modal.classList.add('show');
    setTimeout(() => input && input.focus(), 100);
  }
}

export function closeAdminPinModal() {
  document.getElementById('admin-pin-modal').classList.remove('show');
}
