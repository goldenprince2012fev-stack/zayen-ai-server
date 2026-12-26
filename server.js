import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';

const app = express();

// ============================================================================
// 1. CONFIGURATION & CONSTANTES GLOBALES (Cerveau V5 Ultra + Mode Super Ami)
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

const MAX_HISTORY_TURNS = 24;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQ = 30;
const FETCH_TIMEOUT_MS = 22000;
const MAX_MESSAGE_LENGTH = 2500;

const DATA_DIR = path.join(process.cwd(), 'data');
const STORE_FILE = path.join(DATA_DIR, 'zayen_store.json');

app.use(cors());
app.use(express.json({ limit: '12mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// ============================================================================
// 2. STOCKAGE EN MÉMOIRE + PERSISTANCE DISQUE
// ============================================================================
const conversations = new Map();
const ownerLeads = new Map();
const responseCache = new Map();
const rateLimits = new Map();
const clientConfigs = new Map();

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
    if (Array.isArray(parsed.clientConfigs)) {
      for (const [k, v] of parsed.clientConfigs) clientConfigs.set(k, v);
    }
    console.log(`[STORE] ${conversations.size} conversations, ${ownerLeads.size} leads chargés.`);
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
        conversations: Array.from(conversations.entries()).slice(-500),
        ownerLeads: Array.from(ownerLeads.entries()).slice(-500),
        clientConfigs: Array.from(clientConfigs.entries())
      };
      fs.writeFileSync(STORE_FILE, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
      console.warn('[WARN] Sauvegarde store:', err.message);
    }
  }, 1000);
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
// 3. CANAUX & ALIASES (incluant Facebook, LinkedIn, Threads, Téléphone...)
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

  const models = await getAvailableGeminiModels();
  let lastError = null;

  for (const model of models.slice(0, 5)) {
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
            temperature: 0.72,
            maxOutputTokens: 450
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
        if (res.status === 404 || res.status === 429 || res.status === 503) continue;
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
        continue;
      }
    }
  }

  throw lastError || new Error('Aucun modèle Gemini disponible.');
}

// ============================================================================
// 6. ROUTES API
// ============================================================================
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'zayen-ai-server',
    version: 'V5-Ultra-SuperAmi',
    status: 'online',
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    activeConversations: conversations.size,
    activeLeads: ownerLeads.size
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    status: 'online',
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    timestamp: new Date().toISOString()
  });
});

app.post('/api/reset', (req, res) => {
  const convId = sanitizeText(req.body?.conversationId || '', 120);
  if (convId) {
    conversations.delete(convId);
    ownerLeads.delete(convId);
    scheduleSaveStore();
  }
  res.json({ ok: true, reset: true });
});

app.post('/api/chat', async (req, res) => {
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

  const smallTalkHint = superFriendMode && isSmallTalk(rawMessage)
    ? 'Le prospect fait du small talk / salutations : réponds chaleureusement comme un ami proche/grand frère, en 1-2 phrases max, sans forcer la vente tout de suite.'
    : '';

  const systemInstruction = [
    `Tu es Zayen AI (Cerveau V5 Ultra), assistant de qualification DM pour le profil : ${role}.`,
    `Langue de réponse : ${lang}.`,
    CHANNEL_RULES[channel] || CHANNEL_RULES.dm,
    superFriendMode ? 'Mode Super Ami actif : ton naturel, humain, jamais robotique ni commercial agressif.' : '',
    smallTalkHint,
    'Qualification discrète : identifie le besoin, le budget/capacité d’investissement, le timing et les objections.',
    'Ne mets JAMAIS de balises [Coach] ou de blocs techniques dans la réponse visible.',
    'À la toute fin de ta réponse, ajoute EXACTEMENT une ligne :',
    'META: {"score":0-100,"route":"PRIORITAIRE|A_NOURRIR|A_ECARTER","need":"...","budget":"...","timing":"...","objection":"...","reasoning":"..."}'
  ].filter(Boolean).join('\n');

  const userParts = [{ text: rawMessage }];
  const contents = [
    ...conv.history.slice(-MAX_HISTORY_TURNS),
    { role: 'user', parts: userParts }
  ];

  try {
    const { text: rawReply, model } = await callGemini(contents, systemInstruction);
    const { reply, meta } = extractReplyAndMeta(rawReply);

    conv.history.push({ role: 'user', parts: userParts });
    conv.history.push({ role: 'model', parts: [{ text: reply }] });
    if (conv.history.length > MAX_HISTORY_TURNS * 2) {
      conv.history = conv.history.slice(-MAX_HISTORY_TURNS * 2);
    }
    conversations.set(conversationId, conv);

    const safeMeta = meta || {
      score: 35,
      route: 'A_NOURRIR',
      need: 'Découverte en cours',
      budget: 'À vérifier',
      timing: 'Standard',
      objection: 'Aucun frein',
      reasoning: `Réponse générée via ${model}.`
    };

    ownerLeads.set(conversationId, {
      conversationId,
      role,
      channel,
      lastMessage: rawMessage,
      meta: safeMeta,
      updatedAt: new Date().toISOString()
    });
    scheduleSaveStore();

    if (safeMeta.route === 'PRIORITAIRE' && HOT_LEAD_WEBHOOK_URL) {
      fetch(HOT_LEAD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, role, channel, meta: safeMeta })
      }).catch(() => {});
    }

    if (safeMeta.route === 'PRIORITAIRE' && TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
      const msg = `🔥 Lead PRIORITAIRE (${safeMeta.score}/100) — ${role}\nBesoin: ${safeMeta.need}\nBudget: ${safeMeta.budget}`;
      fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: msg })
      }).catch(() => {});
    }

    return res.json({
      ok: true,
      conversationId,
      model,
      reply,
      meta: safeMeta
    });
  } catch (err) {
    console.error('[ERROR /api/chat]', err.message);
    return res.status(500).json({
      ok: false,
      error: `Erreur serveur Zayen AI : ${err.message}`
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

app.listen(PORT, () => {
  console.log(`🚀 Zayen AI Server démarré sur le port ${PORT} (GEMINI_API_KEY=${GEMINI_API_KEY ? 'OK' : 'MANQUANTE'})`);
});