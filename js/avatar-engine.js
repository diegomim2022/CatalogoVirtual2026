// ============================================
// MOTOR LOCAL DE INTENCIONES Y BÚSQUEDA (NIVEL 1)
// Cero dependencias externas, $0/mes, 100% cliente
// ============================================

const STOPWORDS = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al',
  'a', 'en', 'con', 'por', 'para', 'sin', 'sobre', 'entre', 'y', 'o', 'u',
  'que', 'cual', 'cuales', 'como', 'donde', 'cuando', 'cuanto', 'cuesta',
  'vale', 'precio', 'precios', 'tienen', 'tienes', 'hay', 'busco', 'quiero',
  'necesito', 'venden', 'vender', 'ver', 'mostrar', 'muestrame', 'dame',
  'hola', 'porfa', 'favor', 'gracias', 'buenas', 'me', 'mi', 'mis', 'su',
  'sus', 'te', 'se', 'es', 'son', 'esta', 'estan', 'producto', 'productos',
  'ref', 'referencia', 'disponible', 'disponibles', 'stock'
]);

export function normalizeText(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractSearchTokens(rawQuery) {
  const normalized = normalizeText(rawQuery);
  if (!normalized) return [];
  return normalized
    .split(' ')
    .filter(token => token.length >= 2 && !STOPWORDS.has(token));
}

function interpolateTemplate(template, vars) {
  if (!template) return '';
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    return vars[key] != null ? String(vars[key]) : '';
  });
}

function scoreProduct(product, tokens, fullNormalizedQuery) {
  const name = normalizeText(product.name);
  const ref = normalizeText(product.reference);
  const id = normalizeText(product.id);
  const rawId = normalizeText(product.rawId);
  const brand = normalizeText(product.brand);
  const category = normalizeText(product.category);
  const desc = normalizeText(product.description);

  let score = 0;

  // Coincidencia exacta de referencia o SKU
  if (fullNormalizedQuery && (ref === fullNormalizedQuery || id === fullNormalizedQuery || rawId === fullNormalizedQuery)) {
    score += 120;
  }

  let matchedTokens = 0;
  for (const token of tokens) {
    let tokenScore = 0;
    if (ref === token || id === token || rawId === token) tokenScore = Math.max(tokenScore, 60);
    else if (ref.includes(token) || id.includes(token)) tokenScore = Math.max(tokenScore, 35);

    if (name.includes(token)) tokenScore = Math.max(tokenScore, 40);
    if (brand && brand.includes(token)) tokenScore = Math.max(tokenScore, 28);
    if (category.includes(token)) tokenScore = Math.max(tokenScore, 24);
    if (desc.includes(token)) tokenScore = Math.max(tokenScore, 12);

    // Coincidencia singular/plural simple (ej: cargadores -> cargador)
    if (tokenScore === 0 && token.length >= 4) {
      const stem = token.endsWith('es')
        ? token.slice(0, -2)
        : token.endsWith('s')
          ? token.slice(0, -1)
          : '';
      if (stem.length >= 3) {
        if (name.includes(stem)) tokenScore = 30;
        else if (category.includes(stem)) tokenScore = 18;
        else if (desc.includes(stem)) tokenScore = 10;
      }
    }

    if (tokenScore > 0) {
      matchedTokens++;
      score += tokenScore;
    }
  }

  if (matchedTokens === 0) return 0;

  // Bonus si coinciden todos los tokens y si tiene stock
  if (matchedTokens === tokens.length) score += 25;
  if ((product.stock || 0) > 0) score += 8;
  if (product.isPromo) score += 4;

  return score;
}

export function searchCatalogProducts(query, products, limit = 4) {
  if (!Array.isArray(products) || products.length === 0) return [];
  const fullNormalized = normalizeText(query);
  const tokens = extractSearchTokens(query);
  const effectiveTokens = tokens.length > 0 ? tokens : (fullNormalized ? [fullNormalized] : []);
  if (effectiveTokens.length === 0) return [];

  const scored = [];
  for (const product of products) {
    const score = scoreProduct(product, effectiveTokens, fullNormalized);
    if (score > 0) {
      scored.push({ product, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(entry => entry.product);
}

function matchCategory(query, categories) {
  if (!Array.isArray(categories) || categories.length === 0) return null;
  const normQuery = normalizeText(query);
  const tokens = extractSearchTokens(query);

  for (const cat of categories) {
    if (!cat || cat.id === 'all') continue;
    const normCat = normalizeText(cat.label || cat.id);
    if (!normCat) continue;
    if (normQuery === normCat || normQuery.includes(normCat)) {
      return cat;
    }
    if (tokens.some(t => t.length >= 4 && normCat.includes(t))) {
      return cat;
    }
  }
  return null;
}

function matchIntent(query, intents) {
  if (!Array.isArray(intents)) return null;
  const normQuery = normalizeText(query);
  if (!normQuery) return null;

  let best = null;
  let bestScore = 0;

  for (const intent of intents) {
    const keywords = Array.isArray(intent.keywords) ? intent.keywords : [];
    let score = 0;

    for (const rawKw of keywords) {
      const kw = normalizeText(rawKw);
      if (!kw) continue;

      if (normQuery === kw) {
        score = Math.max(score, 100);
      } else if (normQuery.includes(kw)) {
        // Palabras completas puntúan más alto que subcadenas parciales
        const wordRegex = new RegExp(`(^|\\s)${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
        const weight = wordRegex.test(normQuery) ? 55 + kw.length : 25 + kw.length;
        score = Math.max(score, weight);
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = intent;
    }
  }

  // Umbral mínimo para evitar falsos positivos
  return bestScore >= 40 ? best : null;
}

/**
 * Resuelve una consulta del usuario contra intenciones del manifiesto + catálogo en memoria.
 * @param {string} rawQuery
 * @param {object} context - { manifest, products, categories, cart, user, wholesaleMinOrder, formatCurrency }
 */
export function resolveAvatarQuery(rawQuery, context) {
  const {
    manifest = {},
    products = [],
    categories = [],
    cart = [],
    user = null,
    wholesaleMinOrder = 200000,
    formatCurrency = (n) => '$' + Number(n || 0).toLocaleString('es-CO')
  } = context || {};

  const query = String(rawQuery || '').trim();
  const cartCount = cart.reduce((sum, item) => sum + (item.qty || 0), 0);
  const cartTotal = cart.reduce((sum, item) => sum + ((item.price || 0) * (item.qty || 0)), 0);
  const userMode = user?.type === 'Mayorista' ? 'Mayorista' : 'Usuario Final';

  const templateVars = {
    wholesaleMin: formatCurrency(wholesaleMinOrder),
    productCount: products.length,
    cartCount,
    cartTotal: formatCurrency(cartTotal),
    userMode,
    cartSummary: cartCount > 0
      ? `Llevas **${cartCount} producto(s)** en tu carrito por un total de **${formatCurrency(cartTotal)}** (tarifa ${userMode}).`
      : `Tu carrito está vacío en este momento (tarifa activa: **${userMode}**).`
  };

  // 1. Evaluar intención directa del manifiesto
  const matchedIntent = matchIntent(query, manifest.intents);

  // Si la consulta trae tokens específicos además de "precio"/"hola" (ej: "hola tienes cargador iphone"),
  // priorizar búsqueda de catálogo antes que un saludo genérico.
  const searchTokens = extractSearchTokens(query);
  const isGenericGreeting = matchedIntent && matchedIntent.id === 'saludo' && searchTokens.length >= 1;

  if (matchedIntent && !isGenericGreeting) {
    const response = {
      intentId: matchedIntent.id,
      clip: matchedIntent.clip || 'hablando',
      text: interpolateTemplate(matchedIntent.reply, templateVars),
      products: [],
      categories: [],
      actions: Array.isArray(matchedIntent.actions) ? [...matchedIntent.actions] : []
    };

    if (matchedIntent.special === 'promos') {
      const promos = products.filter(p => p.isPromo && (p.stock || 0) > 0).slice(0, 4);
      const fallbackPromos = promos.length > 0 ? promos : products.filter(p => p.isPromo).slice(0, 4);
      response.products = fallbackPromos;
      if (fallbackPromos.length === 0) {
        response.text = 'En este momento no hay productos marcados en oferta especial, pero puedes explorar todo nuestro catálogo o activar tarifa **Mayorista**.';
        response.actions.unshift({ type: 'open_wholesale', label: '💰 Ver precios Mayorista' });
      }
    }

    if (matchedIntent.special === 'categories') {
      response.categories = categories.filter(c => c && c.id !== 'all').slice(0, 12);
    }

    return response;
  }

  // 2. Búsqueda de productos en memoria
  const matchedProducts = searchCatalogProducts(query, products, 4);
  const matchedCat = matchCategory(query, categories);

  if (matchedProducts.length > 0) {
    const actions = [];
    if (matchedCat) {
      actions.push({
        type: 'filter_category',
        label: `${matchedCat.icon || '📦'} Ver toda la categoría ${matchedCat.label}`,
        value: matchedCat.id
      });
    } else {
      actions.push({
        type: 'apply_search',
        label: `🔎 Ver todos los resultados en catálogo`,
        value: query
      });
    }

    return {
      intentId: 'product_search',
      clip: 'hablando',
      text: `Encontré **${matchedProducts.length}** opción(es) para *"${query}"* (precios **${userMode}**):`,
      products: matchedProducts,
      categories: [],
      actions
    };
  }

  // 3. Coincidencia de categoría sin texto adicional
  if (matchedCat) {
    const catProducts = products
      .filter(p => normalizeText(p.category) === normalizeText(matchedCat.id))
      .slice(0, 4);

    return {
      intentId: 'category_match',
      clip: 'categorias',
      text: `Aquí tienes destacados en **${matchedCat.label}** (${userMode}):`,
      products: catProducts,
      categories: [],
      actions: [
        {
          type: 'filter_category',
          label: `${matchedCat.icon || '📦'} Filtrar ${matchedCat.label}`,
          value: matchedCat.id
        }
      ]
    };
  }

  // 4. Fallback útil con búsqueda sugerida + WhatsApp directo
  return {
    intentId: 'fallback',
    clip: 'contacto',
    text: `No encontré coincidencias exactas para *"${query}"* en el catálogo actual. Puedes intentar con otra palabra clave (ej. *cargador*, *audífonos*, *cable*) o consultarle directo a un asesor por WhatsApp.`,
    products: [],
    categories: [],
    actions: [
      {
        type: 'whatsapp',
        label: '📲 Preguntar esto por WhatsApp',
        value: `Hola, estoy buscando en el catálogo: ${query}`
      },
      {
        type: 'quick_query',
        label: '📦 Ver categorías',
        value: 'que categorias tienen'
      }
    ]
  };
}
