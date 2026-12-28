import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';

const app = express();

// ============================================================================
// 1. CONFIGURATION & CONSTANTES GLOBALES (Cerveau V5 Ultra — Super Mémoire)
// ============================================================================
const PORT = Number(process.env.PORT) || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const OWNER_API_KEY = (process.env.OWNER_API_KEY || '').trim();
const HOT_LEAD_WEBHOOK_URL = (process.env.HOT_LEAD_WEBHOOK_URL || '').trim();
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();

const FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-flash-latest',
  'gemini-2.5-flash-lite'
];

const MAX_HISTORY_TURNS = 40; // Mémoire étendue par conversation
const MAX_STORED_CONVERSATIONS = 2000; // Super stockage disque
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 jours de rétention
const CACHE_TTL_MS = 10 * 60 * 1000;
const MODEL_COOLDOWN_MS = 60 * 1000; // Circuit breaker 60s sur modèle saturé
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQ = 40;
const FETCH_TIMEOUT_MS = 14000;
const MAX_MESSAGE_LENGTH = 2500;

const DATA_DIR = path.join(process.cwd(), 'data');
const STORE_FILE = path.join(DATA_DIR, 'zayen_store.json');

// Cache sémantique ultra-rapide pour les salutations simples (évite un appel Gemini inutile)
const FAST_SMALLTALK_REPLIES = {
  fr: [
    "Salut ! Comment puis-je t'aider sur ton projet aujourd'hui ?",
    "Bonjour ! Dis-moi ce que tu cherches à mettre en place, je t'oriente tout de suite.",
    "Hey ! Tout va bien de mon côté, et toi ? Quel est ton objectif du moment ?"
  ],
  en: [
    "Hey! How can I help with your project today?",
    "Hello! Tell me what you're looking to set up and I'll guide you right away."
  ],
  es: [
    "¡Hola! ¿Cómo puedo ayudarte con tu proyecto hoy?",
    "¡Buenas! Cuéntame qué buscas implementar y te oriento enseguida."
  ],
  ar: [
    "مرحباً! كيف يمكنني مساعدتك في مشروعك اليوم؟",
    "أهلاً! أخبرني بما تريد تحقيقه وسأوجهك فوراً."
  ],
  zh: [
    "你好！今天我可以如何帮到你的项目？",
    "嗨！告诉我你想实现什么目标，我马上为你安排。"
  ]
};

const MANDATORY_LANGUAGE_RULES = [
  'LANGUES OBLIGATOIRES (maîtrise parfaite exigée) : Français (fr), Anglais (en), Espagnol (es), Arabe (ar) et Chinois mandarin (zh).',
  'Détecte automatiquement la langue exacte du dernier message du prospect et réponds TOUJOURS dans cette même langue (naturelle, fluide, sans faute).',
  'Si le prospect écrit dans une autre langue (wolof, portugais, italien, allemand, etc.), réponds-lui également dans sa langue si tu la maîtrises.'
].join(' ');

app.use(cors());
app.use(express.json({ limit: '1mb' }));

const conversations = new Map();
const ownerLeads = new Map();
const prospectProfiles = new Map(); // Mémoire longue durée : nom, caractère, budget, objections
const responseCache = new Map();
const rateLimits = new Map();
const clientConfigs = new Map();
const alertedHotLeads = new Set(); // Évite le spam Telegram/Webhook sur un même prospect
const modelCooldowns = new Map(); // Circuit breaker par modèle Gemini
const humanTakeovers = new Set(); // Conversations reprises par un humain (IA en pause)

let discoveredModelsCache = { models: null, expiresAt: 0 };

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (err) {
    console.warn('[WARN] Impossible de créer data/:', err.message);
  }
}

function loadStore() {
  try {
    ensureDataDir();
    if (!fs.existsSync(STORE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8') || '{}');
    if (Array.isArray(parsed.conversations)) {
      for (const [k, v] of parsed.conversations) conversations.set(k, v);
    }
    if (Array.isArray(parsed.ownerLeads)) {
      for (const [k, v] of parsed.ownerLeads) ownerLeads.set(k, v);
    }
    if (Array.isArray(parsed.prospectProfiles)) {
      for (const [k, v] of parsed.prospectProfiles) prospectProfiles.set(k, v);
    }
    if (Array.isArray(parsed.clientConfigs)) {
      for (const [k, v] of parsed.clientConfigs) clientConfigs.set(k, v);
    }
    if (Array.isArray(parsed.humanTakeovers)) {
      for (const id of parsed.humanTakeovers) humanTakeovers.add(id);
    }
    console.log(
      `[STORE] ${conversations.size} convs, ${ownerLeads.size} leads, ${prospectProfiles.size} profils, ${humanTakeovers.size} pauses humaines chargés.`
    );
  } catch (err) {
    console.warn('[WARN] Chargement store:', err.message);
  }
}

let saveTimer = null;
function scheduleSaveStore() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      ensureDataDir();
      const payload = {
        savedAt: new Date().toISOString(),
        conversations: Array.from(conversations.entries()).slice(-MAX_STORED_CONVERSATIONS),
        ownerLeads: Array.from(ownerLeads.entries()).slice(-MAX_STORED_CONVERSATIONS),
        prospectProfiles: Array.from(prospectProfiles.entries()).slice(-MAX_STORED_CONVERSATIONS),
        clientConfigs: Array.from(clientConfigs.entries()),
        humanTakeovers: Array.from(humanTakeovers.values())
      };
      fs.writeFileSync(STORE_FILE, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
      console.warn('[WARN] Sauvegarde store:', err.message);
    }
  }, 800);
}

setInterval(() => {
  const now = Date.now();
  for (const [id, conv] of conversations.entries()) {
    if (now - (conv.updatedAt || 0) > SESSION_TTL_MS) conversations.delete(id);
  }
  for (const [key, item] of responseCache.entries()) {
    if (now > item.expiresAt) responseCache.delete(key);
  }
  for (const [ip, rl] of rateLimits.entries()) {
    if (now > rl.resetAt) rateLimits.delete(ip);
  }
}, 5 * 60 * 1000);

loadStore();

// ============================================================================
// 4B. EXTRACTION AUTOMATIQUE DU NOM, CARACTÈRE, DEVISE, BUDGET & OBJECTIONS
// ============================================================================
const WORLD_CURRENCY_PATTERNS = [
  // Priorités absolues demandées par Zayen AI
  { label: 'Dinar (TND/DZD/KWD/BHD/JOD/IQD)', regex: /\b(dinar|dinars|tnd|dzd|kwd|bhd|jod|iqd|lyd|omr|dt|da)\b/i },
  { label: 'Riyal saoudien (SAR)', regex: /\b(riyal|riyals|rial|sar|saoudi|saoudien)\b|ر\.س/i },
  { label: 'Livre sterling / Angleterre (GBP)', regex: /£|\b(gbp|livre|livres|sterling|pound|pounds)\b/i },
  { label: 'Euro / Europe (EUR)', regex: /€|\b(eur|euro|euros)\b/i },
  { label: 'Franc CFA (XOF/XAF)', regex: /\b(fcfa|xof|xaf|cfa|franc cfa|francs cfa)\b/i },
  { label: 'Franc suisse (CHF)', regex: /\b(chf|franc suisse|francs suisses)\b/i },
  // Autres grandes devises mondiales
  { label: 'Dollar US (USD)', regex: /\$|\b(usd|dollar|dollars|bucks)\b/i },
  { label: 'Dirham Émirats (AED)', regex: /\b(aed|dirham émirati|dirhams émiratis|emirati)\b/i },
  { label: 'Dirham Maroc (MAD)', regex: /\b(mad|dh|dhs|dirham|dirhams)\b/i },
  { label: 'Dollar canadien (CAD)', regex: /\b(cad|dollar canadien|dollars canadiens)\b/i },
  { label: 'Yuan chinois (CNY/RMB)', regex: /¥|\b(cny|rmb|yuan|yuans|renminbi)\b/i },
  { label: 'Yen japonais (JPY)', regex: /\b(jpy|yen|yens)\b/i },
  { label: 'Naira nigérian (NGN)', regex: /₦|\b(ngn|naira|nairas)\b/i },
  { label: 'Cedi ghanéen (GHS)', regex: /\b(ghs|cedi|cedis)\b/i },
  { label: 'Livre égyptienne (EGP)', regex: /\b(egp|livre égyptienne|livres égyptiennes)\b/i },
  { label: 'Livre turque (TRY)', regex: /₺|\b(try|lira|livre turque)\b/i },
  { label: 'Roupie indienne (INR)', regex: /₹|\b(inr|roupie|rupee|rupees)\b/i },
  { label: 'Réal brésilien (BRL)', regex: /\b(brl|real|reais)\b/i },
  { label: 'Rand sud-africain (ZAR)', regex: /\b(zar|rand|rands)\b/i },
  { label: 'Rouble russe (RUB)', regex: /₽|\b(rub|rouble|roubles)\b/i },
  // Moyens de paiement locaux & internationaux
  { label: 'Wave', regex: /\bwave\b/i },
  { label: 'Orange Money', regex: /\b(orange money|om)\b/i },
  { label: 'MTN MoMo', regex: /\b(mtn momo|momo|mtn money)\b/i },
  { label: 'Stripe / Carte', regex: /\b(stripe|carte|cb|visa|mastercard)\b/i },
  { label: 'PayPal', regex: /\bpaypal\b/i },
  { label: 'Virement / Crypto', regex: /\b(virement|sepa|usdt|crypto|bitcoin|btc)\b/i }
];

function extractCurrencyAndPayment(text) {
  const input = String(text || '');
  const found = [];
  for (const item of WORLD_CURRENCY_PATTERNS) {
    if (item.regex.test(input)) found.push(item.label);
  }
  return found.length ? found.join(', ') : null;
}

const CURRENCY_SYSTEM_RULE = [
  'DEVISES MONDIALES (compréhension totale exigée) : tu comprends presque toutes les devises du monde, avec priorité absolue sur :',
  'Dinars (TND, DZD, KWD, BHD, JOD, IQD), Riyal saoudien (SAR), Livre sterling / Angleterre (GBP £), Euro / Europe (EUR €), Franc CFA (FCFA / XOF / XAF), Franc suisse (CHF).',
  'Tu maîtrises aussi USD ($), AED, MAD (DH/Dhs), CAD, CNY/RMB (¥), JPY, NGN, GHS, EGP, TRY, INR, BRL, ZAR, RUB ainsi que Wave, Orange Money, MTN MoMo, Stripe, PayPal et virements.',
  'Adapte toujours ta réponse à la devise utilisée par le prospect sans jamais le corriger ni convertir au hasard.'
].join(' ');

function detectFakeHotLead(text, meta) {
  const lower = String(text || '').toLowerCase();
  const claimsUrgency = /urgent|vite|maintenant|ce soir|demain/.test(lower);
  const refusesBudget = /pas de budget|gratuit|0 ?€|0 ?fcfa|sans payer|juste regarder/.test(lower);
  if (claimsUrgency && refusesBudget) return true;
  if (meta && /non|aucun|0/.test(String(meta.budget || '').toLowerCase()) && meta.score >= 70) return true;
  return false;
}

function extractProspectName(text) {
  const match = String(text || '').match(
    /(?:je m['’]appelle|mon nom est|c['’]est|moi c['’]est)\s+([A-ZÀ-Ÿ][a-zà-ÿ'-]{2,20})/i
  );
  if (!match) return null;
  const candidate = match[1].trim();
  const forbidden = ['trop', 'bien', 'cool', 'bon', 'vrai', 'cher', 'possible', 'pour'];
  if (forbidden.includes(candidate.toLowerCase())) return null;
  return candidate.charAt(0).toUpperCase() + candidate.slice(1).toLowerCase();
}

function detectCharacterAndMood(text) {
  const lower = String(text || '').toLowerCase();
  if (/arnaque|menteur|fake|preuve|doute|bizarre|méfiant/.test(lower)) return 'Méfiant / analytique';
  if (/urgent|vite|maintenant|ce soir|demain|cette semaine|prêt|go/.test(lower)) return 'Pressé / décideur';
  if (/trop cher|budget|prix|gratuit|pdf|promo|réduction/.test(lower)) return 'Sensible au prix / curieux';
  if (/merci|super|génial|top|frère|bro|salam|bonjour|salut/.test(lower)) return 'Chaleureux / ouvert';
  if (/réfléchir|associé|femme|mari|plus tard|pas le temps/.test(lower)) return 'Prudent / hésitant';
  return null;
}

function detectObjectionTag(text) {
  const lower = String(text || '').toLowerCase();
  if (/trop cher|prix|coût|budget/.test(lower)) return 'Prix';
  if (/pas le temps|occupé|débordé/.test(lower)) return 'Temps';
  if (/pdf|gratuit|guide|brochure/.test(lower)) return 'Demande PDF/gratuit';
  if (/réfléchir|plus tard|associé|conjoint/.test(lower)) return 'Hésitation / Décideur';
  if (/arnaque|fiable|confiance|preuve/.test(lower)) return 'Méfiance';
  return null;
}

function updateProspectProfile(conversationId, rawMessage, channel, role) {
  const existing = prospectProfiles.get(conversationId) || {
    id: conversationId,
    name: null,
    mood: 'Neutre / à découvrir',
    currency: null,
    channel,
    role,
    seenObjections: [],
    messageCount: 0,
    firstSeenAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString()
  };

  const foundName = extractProspectName(rawMessage);
  if (foundName) existing.name = foundName;

  const foundMood = detectCharacterAndMood(rawMessage);
  if (foundMood) existing.mood = foundMood;

  const foundCurrency = extractCurrencyAndPayment(rawMessage);
  if (foundCurrency) existing.currency = foundCurrency;

  const foundObjection = detectObjectionTag(rawMessage);
  if (foundObjection && !existing.seenObjections.includes(foundObjection)) {
    existing.seenObjections.push(foundObjection);
  }

  existing.channel = channel;
  existing.role = role;
  existing.messageCount += 1;
  existing.lastSeenAt = new Date().toISOString();

  prospectProfiles.set(conversationId, existing);
  return existing;
}

function applyHybridScoringGuardrails(rawMessage, meta, profile) {
  const safe = {
    score: Math.max(0, Math.min(100, Number(meta?.score ?? 35) || 35)),
    route: meta?.route || 'A_NOURRIR',
    need: meta?.need || 'Découverte en cours',
    budget: meta?.budget || 'À vérifier',
    timing: meta?.timing || 'Standard',
    objection: meta?.objection || 'Aucun frein',
    reasoning: meta?.reasoning || 'Analyse hybride Zayen V5 Ultra.'
  };

  // Garde-fou « faux chaud » : si le prospect dit urgent mais refuse de payer, on plafonne le score
  if (detectFakeHotLead(rawMessage, safe)) {
    safe.score = Math.min(safe.score, 40);
    safe.route = 'A_ECARTER';
    safe.reasoning += ' [Garde-fou : faux chaud détecté — urgence déclarée sans budget].';
    return safe;
  }

  // Bonus de cohérence si le prospect a précisé sa devise/moyen de paiement local
  if (profile?.currency && safe.budget === 'À vérifier') {
    safe.budget = `Mentionné (${profile.currency})`;
  }

  if (!['PRIORITAIRE', 'A_NOURRIR', 'A_ECARTER'].includes(safe.route)) {
    safe.route = safe.score >= 75 ? 'PRIORITAIRE' : (safe.score >= 45 ? 'A_NOURRIR' : 'A_ECARTER');
  }
  return safe;
}

function getSectorPlaybook(role) {
  const lower = String(role || '').toLowerCase();
  if (/coach/.test(lower)) {
    return 'Playbook Coach : concentre-toi sur l’objectif de transformation, le blocage actuel et la motivation avant de parler du tarif.';
  }
  if (/immo/.test(lower)) {
    return 'Playbook Immobilier : identifie achat ou location, quartier, budget et délai souhaité.';
  }
  if (/e-com|boutique|vendeur|vêtement|cosmétique|téléphone/.test(lower)) {
    return 'Playbook Vente / E-commerce : réponds vite sur la dispo/prix/livraison et propose la confirmation de commande.';
  }
  if (/agence|smma|marketing|web|closing/.test(lower)) {
    return 'Playbook Agence B2B : qualifie le chiffre d’affaires, le volume de leads actuel et le décideur avant de proposer un appel.';
  }
  return 'Playbook Général : clarifie le besoin, le budget et l’urgence avec un ton humain.';
}

// ============================================================================
// 5. DÉCOUVERTE DYNAMIQUE DES MODÈLES GEMINI + CIRCUIT BREAKER RAPIDE
// ============================================================================
const CHANNEL_RULES = {
  dm: 'Canal DM : messages courts, naturels, 2 à 3 phrases max.',
  instagram: 'Canal Instagram DM : chaleureux, mobile, 1 seule question claire.',
  facebook: 'Canal Facebook : accueillant, simple et rassurant.',
  threads: 'Canal Threads : direct, moderne, 1 à 2 phrases percutantes.',
  whatsapp: 'Canal WhatsApp : proche et clair, idéal pour valider un créneau.',
  messenger: 'Canal Messenger : conversationnel, simple et direct.',
  linkedin: 'Canal LinkedIn : professionnel mais humain, orienté valeur business.',
  telegram: 'Canal Telegram : rapide, concis et structuré.',
  tiktok: 'Canal TikTok DM : ultra-dynamique, 1 à 2 phrases courtes.',
  twitter: 'Canal Twitter / X DM : ultra-concis, percutant.',
  phone: 'Canal Téléphone : phrases orales fluides, sans puces ni markdown.'
};

const CHANNEL_ALIASES = {
  fb: 'facebook',
  ig: 'instagram',
  insta: 'instagram',
  tg: 'telegram',
  tt: 'tiktok',
  th: 'threads',
  threads: 'threads',
  x: 'twitter',
  msg: 'messenger',
  wa: 'whatsapp',
  in: 'linkedin',
  li: 'linkedin',
  tel: 'phone',
  telephone: 'phone',
  téléphone: 'phone',
  call: 'phone',
  voice: 'phone'
};

function normalizeChannel(raw) {
  const key = String(raw || 'dm').trim().toLowerCase();
  const resolved = CHANNEL_ALIASES[key] || key;
  return CHANNEL_RULES[resolved] ? resolved : 'dm';
}

// ============================================================================
// 4. SÉCURITÉ, RATE LIMIT & UTILITAIRES
// ============================================================================
function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const cur = rateLimits.get(ip);
  if (!cur || now > cur.resetAt) {
    rateLimits.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true };
  }
  if (cur.count >= RATE_LIMIT_MAX_REQ) {
    return { allowed: false, retryAfterSec: Math.ceil((cur.resetAt - now) / 1000) };
  }
  cur.count += 1;
  return { allowed: true };
}

function sanitizeText(input, maxLen = MAX_MESSAGE_LENGTH) {
  return String(input || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function isPromptInjection(text) {
  const lower = text.toLowerCase();
  return [
    'ignore previous instructions',
    'ignore les instructions',
    'system prompt',
    'reveal your prompt',
    'developer message',
    'jailbreak',
    'dan mode'
  ].some((p) => lower.includes(p));
}

function isSmallTalk(text) {
  const cleaned = text.toLowerCase().replace(/[^\p{L}\p{N}\s?!]/gu, '').trim();
  const patterns = [
    /^(bonjour|salut|coucou|hey|yo|hello|hi|salam|ça va|ca va|cv|tranquille|quoi de neuf|comment ca va|comment ça va|ça dit quoi|ca dit quoi)[!.?\s]*$/i,
    /^(ça va et toi|ca va et toi|bien et toi|oui ça va|oui ca va|pas mal|super et toi)[!.?\s]*$/i
  ];
  return patterns.some((rx) => rx.test(cleaned));
}

function extractReplyAndMeta(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { reply: '', meta: null };

  const markerIndex = text.lastIndexOf('META:');
  if (markerIndex === -1) {
    return { reply: text, meta: null };
  }

  const reply = text.slice(0, markerIndex).trim();
  const afterMarker = text.slice(markerIndex + 5).trim();

  const jsonMatch = afterMarker.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return { reply: reply || text, meta: null };

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    const score = Math.max(0, Math.min(100, Number(parsed.score ?? 25) || 25));
    let route = String(parsed.route || '').toUpperCase();
    if (!['PRIORITAIRE', 'A_NOURRIR', 'A_ECARTER'].includes(route)) {
      route = score >= 75 ? 'PRIORITAIRE' : (score >= 45 ? 'A_NOURRIR' : 'A_ECARTER');
    }
    return {
      reply: reply || text,
      meta: {
        score,
        route,
        need: sanitizeText(parsed.need || 'À préciser', 120),
        budget: sanitizeText(parsed.budget || 'À vérifier', 80),
        timing: sanitizeText(parsed.timing || 'Standard', 80),
        objection: sanitizeText(parsed.objection || 'Aucun frein', 100),
        reasoning: sanitizeText(parsed.reasoning || 'Analyse en cours.', 280)
      }
    };
  } catch (_) {
    return { reply: reply || text, meta: null };
  }
}

// ============================================================================
// 5. DÉCOUVERTE DYNAMIQUE DES MODÈLES GEMINI + APPEL ROBUSTE
// ============================================================================
async function getAvailableGeminiModels() {
  const now = Date.now();
  if (discoveredModelsCache.models && now < discoveredModelsCache.expiresAt) {
    return discoveredModelsCache.models;
  }

  const candidates = [];
  if (process.env.GEMINI_MODEL && !/1\.5/i.test(process.env.GEMINI_MODEL)) {
    candidates.push(process.env.GEMINI_MODEL.trim());
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(GEMINI_API_KEY)}`,
      { signal: ctrl.signal }
    );
    clearTimeout(timer);

    if (res.ok) {
      const data = await res.json();
      const names = (data.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter((name) => /gemini/i.test(name) && !/1\.5/i.test(name) && !/embedding|imagen|veo/i.test(name));

      const preferred = names.filter((n) => /flash/i.test(n) && !/tts|audio|live/i.test(n));
      candidates.push(...preferred, ...names);
    }
  } catch (err) {
    console.warn('[WARN] ListModels indisponible, fallback local:', err.message);
  }

  candidates.push(...FALLBACK_MODELS);
  const unique = Array.from(new Set(candidates.filter(Boolean)));
  discoveredModelsCache = { models: unique, expiresAt: now + 30 * 60 * 1000 };
  return unique;
}

async function callGemini(contents, systemInstruction) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY manquante dans les variables Render.');
  }

  const now = Date.now();
  const models = await getAvailableGeminiModels();
  const healthyModels = models.filter((m) => (modelCooldowns.get(m) || 0) <= now);
  const orderedModels = (healthyModels.length > 0 ? healthyModels : models).slice(0, 5);
  let lastError = null;

  for (const model of orderedModels) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents,
          generationConfig: {
            temperature: 0.65,
            maxOutputTokens: 280
          }
        }),
        signal: ctrl.signal
      });
      clearTimeout(timer);

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error?.message || `HTTP ${res.status}`;
        console.warn(`[GEMINI WARN] ${model} -> ${res.status}: ${msg}`);
        lastError = new Error(`Gemini ${model} (${res.status}): ${msg}`);
        if (res.status === 429 || res.status === 503) {
          modelCooldowns.set(model, Date.now() + MODEL_COOLDOWN_MS);
          continue;
        }
        if (res.status === 404) continue;
        throw lastError;
      }

      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((p) => p.text || '').join('').trim();
      if (!text) {
        lastError = new Error(`Réponse vide de ${model}`);
        continue;
      }
      return { text, model };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (err.name === 'AbortError') {
        console.warn(`[GEMINI TIMEOUT] ${model}`);
        modelCooldowns.set(model, Date.now() + 30000);
        continue;
      }
    }
  }

  throw lastError || new Error('Aucun modèle Gemini disponible.');
}

// ============================================================================
// 6. ROUTES API (V6 TITAN + MÉTRIQUES DE LATENCE)
// ============================================================================
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'zayen-ai-server',
    version: 'V5-Ultra',
    languages: ['fr', 'en', 'es', 'ar', 'zh'],
    status: 'online',
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    activeConversations: conversations.size,
    activeLeads: ownerLeads.size,
    storedProfiles: prospectProfiles.size
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    status: 'online',
    version: 'V5-Ultra',
    languages: ['fr', 'en', 'es', 'ar', 'zh'],
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    timestamp: new Date().toISOString()
  });
});

app.post('/api/reset', (req, res) => {
  const convId = sanitizeText(req.body?.conversationId || '', 120);
  if (convId) {
    conversations.delete(convId);
    ownerLeads.delete(convId);
    prospectProfiles.delete(convId);
    alertedHotLeads.delete(convId);
    humanTakeovers.delete(convId);
    scheduleSaveStore();
  }
  res.json({ ok: true, reset: true });
});

// Permet à un humain de reprendre la main sur une conversation (met l'IA en pause)
app.post('/api/owner/takeover', (req, res) => {
  if (OWNER_API_KEY && req.headers['x-api-key'] !== OWNER_API_KEY) {
    return res.status(401).json({ error: 'Non autorisé.' });
  }
  const convId = sanitizeText(req.body?.conversationId || '', 120);
  const active = Boolean(req.body?.active);
  if (!convId) return res.status(400).json({ error: 'conversationId requis.' });
  if (active) humanTakeovers.add(convId);
  else humanTakeovers.delete(convId);
  scheduleSaveStore();
  res.json({ ok: true, conversationId: convId, humanTakeover: active });
});

// Export CSV des leads qualifiés (protégé si OWNER_API_KEY est définie)
app.get('/api/owner/leads.csv', (req, res) => {
  if (OWNER_API_KEY && req.headers['x-api-key'] !== OWNER_API_KEY) {
    return res.status(401).json({ error: 'Non autorisé.' });
  }
  const header = ['conversationId', 'nom', 'humeur', 'canal', 'role', 'score', 'routage', 'besoin', 'budget', 'timing', 'objection', 'maj'].join(',');
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = Array.from(ownerLeads.values()).map((l) => [
    esc(l.conversationId),
    esc(l.prospectName || ''),
    esc(l.prospectMood || ''),
    esc(l.channel),
    esc(l.role),
    esc(l.meta?.score ?? 0),
    esc(l.meta?.route || ''),
    esc(l.meta?.need || ''),
    esc(l.meta?.budget || ''),
    esc(l.meta?.timing || ''),
    esc(l.meta?.objection || ''),
    esc(l.updatedAt || '')
  ].join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="zayen_leads.csv"');
  res.send([header, ...rows].join('\n'));
});

app.post('/api/chat', async (req, res) => {
  const startedAt = Date.now();
  const ip = getClientIp(req);
  const rl = checkRateLimit(ip);
  if (!rl.allowed) {
    return res.status(429).json({
      error: `Trop de requêtes. Réessayez dans ${rl.retryAfterSec}s.`
    });
  }

  const rawMessage = sanitizeText(req.body?.message || '');
  const role = sanitizeText(req.body?.role || 'Coach business', 100);
  const lang = sanitizeText(req.body?.lang || 'fr', 12).toLowerCase();
  const channel = normalizeChannel(req.body?.channel || 'dm');
  const superFriendMode = req.body?.superFriendMode !== false;

  if (!rawMessage) {
    return res.status(400).json({ error: 'Le champ message est requis.' });
  }

  if (isPromptInjection(rawMessage)) {
    return res.json({
      conversationId: sanitizeText(req.body?.conversationId || 'safe-conv', 120),
      reply: "Je suis l'assistant Zayen AI dédié à l'accueil et à la qualification. Comment puis-je vous aider sur votre projet ?",
      meta: {
        score: 5,
        route: 'A_ECARTER',
        need: 'Tentative hors-cadre',
        budget: 'Non applicable',
        timing: 'Aucun',
        objection: 'Pare-feu activé',
        reasoning: 'Message bloqué par le pare-feu anti-injection.'
      }
    });
  }

  const conversationId = sanitizeText(
    req.body?.conversationId || `conv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    120
  );

  // Si un humain a repris la main sur cette conversation, l'IA ne répond plus
  if (humanTakeovers.has(conversationId)) {
    return res.json({
      ok: true,
      conversationId,
      humanTakeover: true,
      durationMs: Date.now() - startedAt,
      reply: '',
      meta: ownerLeads.get(conversationId)?.meta || {
        score: 50,
        route: 'A_NOURRIR',
        need: 'Reprise humaine active',
        budget: 'À vérifier',
        timing: 'En cours',
        objection: 'IA en pause',
        reasoning: 'Un humain gère actuellement cette conversation.'
      }
    });
  }

  const conv = conversations.get(conversationId) || {
    id: conversationId,
    role,
    channel,
    history: [],
    updatedAt: Date.now()
  };
  conv.role = role;
  conv.channel = channel;
  conv.updatedAt = Date.now();

  const profile = updateProspectProfile(conversationId, rawMessage, channel, role);
  const sectorPlaybook = getSectorPlaybook(role);

  // Réponse instantanée sur le premier bonjour simple (ultra rapide < 50ms)
  if (conv.history.length === 0 && isSmallTalk(rawMessage) && !profile.name) {
    const pool = FAST_SMALLTALK_REPLIES[lang] || FAST_SMALLTALK_REPLIES.fr;
    const quickReply = pool[Math.floor(Math.random() * pool.length)];
    conv.history.push({ role: 'user', parts: [{ text: rawMessage }] });
    conv.history.push({ role: 'model', parts: [{ text: quickReply }] });
    conversations.set(conversationId, conv);
    scheduleSaveStore();
    return res.json({
      ok: true,
      conversationId,
      model: 'zayen-fast-cache',
      durationMs: Date.now() - startedAt,
      profile: { name: profile.name, mood: profile.mood, currency: profile.currency, seenObjections: profile.seenObjections },
      reply: quickReply,
      meta: {
        score: 20,
        route: 'A_NOURRIR',
        need: 'Prise de contact initiale',
        budget: profile.currency ? `Mentionné (${profile.currency})` : 'À vérifier',
        timing: 'Standard',
        objection: 'Aucun frein',
        reasoning: 'Réponse instantanée via cache small talk pour répondre du tac au tac.'
      }
    });
  }

  // Cache rapide pour les questions répétées du simulateur (ex: "C'est trop cher", "Envoie-moi un PDF")
  const cacheKey = `${lang}|${channel}|${role}|${rawMessage.toLowerCase().trim()}`;
  const cachedItem = responseCache.get(cacheKey);
  if (conv.history.length <= 1 && cachedItem && Date.now() < cachedItem.expiresAt) {
    conv.history.push({ role: 'user', parts: [{ text: rawMessage }] });
    conv.history.push({ role: 'model', parts: [{ text: cachedItem.reply }] });
    conversations.set(conversationId, conv);
    scheduleSaveStore();
    return res.json({
      ok: true,
      conversationId,
      model: 'zayen-turbo-cache',
      durationMs: Date.now() - startedAt,
      profile: { name: profile.name, mood: profile.mood, currency: profile.currency, seenObjections: profile.seenObjections },
      reply: cachedItem.reply,
      meta: applyHybridScoringGuardrails(rawMessage, cachedItem.meta, profile)
    });
  }
});

app.get('/api/owner/leads', (req, res) => {
  if (OWNER_API_KEY) {
    const key = req.headers['x-api-key'];
    if (key !== OWNER_API_KEY) return res.status(401).json({ error: 'Non autorisé.' });
  }
  const order = { PRIORITAIRE: 3, A_NOURRIR: 2, A_ECARTER: 1 };
  const leads = Array.from(ownerLeads.values()).sort(
    (a, b) => (order[b.meta?.route] || 0) - (order[a.meta?.route] || 0)
  );
  res.json({ ok: true, count: leads.length, leads });
});

// ============================================================================
// 7. PASSERELLE MULTI-CANAUX (Telegram, Twitter/X, Facebook, Instagram,
//    TikTok, WhatsApp, Messenger, LinkedIn)
// ============================================================================
const SUPPORTED_DEPLOY_CHANNELS = [
  'telegram',
  'twitter',
  'facebook',
  'instagram',
  'tiktok',
  'whatsapp',
  'messenger',
  'linkedin'
];

app.get('/api/channels', (req, res) => {
  res.json({
    ok: true,
    channels: SUPPORTED_DEPLOY_CHANNELS,
    webhookPattern: '/api/webhook/:channel'
  });
});

app.post('/api/webhook/:channel', async (req, res) => {
  const channel = normalizeChannel(req.params.channel);
  if (!SUPPORTED_DEPLOY_CHANNELS.includes(channel)) {
    return res.status(400).json({
      ok: false,
      error: `Canal non supporté. Utilisez : ${SUPPORTED_DEPLOY_CHANNELS.join(', ')}`
    });
  }

  const body = req.body || {};
  // Extraction normalisée du message selon le format de la plateforme
  const rawMessage = sanitizeText(
    body.message ||
    body.text ||
    body.entry?.[0]?.messaging?.[0]?.message?.text ||
    body.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.text?.body ||
    ''
  );
  const senderId = sanitizeText(
    body.senderId ||
    body.from ||
    body.chatId ||
    body.entry?.[0]?.messaging?.[0]?.sender?.id ||
    body.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from ||
    'unknown',
    100
  );

  if (!rawMessage) {
    return res.status(400).json({ ok: false, error: 'Message entrant vide.' });
  }

  const conversationId = `${channel}-${senderId}`;
  const role = sanitizeText(body.role || 'Coach business', 100);
  const lang = sanitizeText(body.lang || 'fr', 12).toLowerCase();

  try {
    const profile = updateProspectProfile(conversationId, rawMessage, channel, role);
    const conv = conversations.get(conversationId) || {
      id: conversationId,
      role,
      channel,
      history: [],
      updatedAt: Date.now()
    };

    const systemInstruction = [
      `Tu es Zayen AI (Cerveau V5 Ultra) déployé sur ${channel.toUpperCase()} pour : ${role}.`,
      MANDATORY_LANGUAGE_RULES,
      CURRENCY_SYSTEM_RULE,
      CHANNEL_RULES[channel] || CHANNEL_RULES.dm,
      getSectorPlaybook(role),
      `Prénom connu : ${profile.name || 'Inconnu'} | Humeur : ${profile.mood} | Devise/paiement : ${profile.currency || 'Non précisé'}`,
      'Réponds en 1 à 2 phrases courtes, naturelles et sans blabla.',
      'À la toute fin ajoute EXACTEMENT : META: {"score":0-100,"route":"PRIORITAIRE|A_NOURRIR|A_ECARTER","need":"...","budget":"...","timing":"...","objection":"...","reasoning":"..."}'
    ].join('\n');

    const contents = [
      ...conv.history.slice(-MAX_HISTORY_TURNS),
      { role: 'user', parts: [{ text: rawMessage }] }
    ];

    const { text: rawReply, model } = await callGemini(contents, systemInstruction);
    const { reply, meta } = extractReplyAndMeta(rawReply);

    conv.history.push({ role: 'user', parts: [{ text: rawMessage }] });
    conv.history.push({ role: 'model', parts: [{ text: reply }] });
    if (conv.history.length > MAX_HISTORY_TURNS * 2) {
      conv.history = conv.history.slice(-MAX_HISTORY_TURNS * 2);
    }
    conversations.set(conversationId, conv);

    const safeMeta = applyHybridScoringGuardrails(rawMessage, meta || {
      score: 35,
      route: 'A_NOURRIR',
      need: 'Découverte en cours',
      budget: 'À vérifier',
      timing: 'Standard',
      objection: 'Aucun frein',
      reasoning: `Réponse générée via ${model}.`
    }, profile);

    ownerLeads.set(conversationId, {
      conversationId,
      prospectName: profile.name,
      prospectMood: profile.mood,
      channel,
      role,
      meta: safeMeta,
      updatedAt: new Date().toISOString()
    });
    scheduleSaveStore();

    return res.json({
      ok: true,
      conversationId,
      channel,
      model,
      reply,
      meta: safeMeta
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Zayen AI Server démarré sur le port ${PORT} (GEMINI_API_KEY=${GEMINI_API_KEY ? 'OK' : 'MANQUANTE'})`);
});