import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Variables d'environnement & configuration serveur
const PORT = Number(process.env.PORT) || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const OWNER_API_KEY = process.env.OWNER_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

// Stockage en mémoire (protégé par purge auto TTL + LRU)
const conversations = new Map();
const ownerLeads = new Map();
const prospectProfiles = new Map();
const alertedHotLeads = new Set();
const humanTakeovers = new Set();
const responseCache = new Map();
const rateLimits = new Map();

// Constantes métier & sécurité
const MAX_HISTORY_TURNS = 10;
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 min
const RATE_LIMIT_MAX_REQ = 30;
const STORE_PATH = path.resolve(process.cwd(), 'zayen_store.json');
let saveTimer = null;

const MANDATORY_LANGUAGE_RULES = 'Réponds toujours dans la même langue que le prospect (fr, en, es, ar ou zh).';
const CURRENCY_SYSTEM_RULE = 'Respecte la devise mentionnée par le prospect (EUR €, USD $, FCFA/XOF, Wave, Orange Money).';
const CHANNEL_RULES = {
  dm: 'Format DM mobile : phrases courtes et directes.',
  instagram: 'Instagram DM : ton naturel, max 2 phrases courtes.',
  whatsapp: 'WhatsApp : ton humain, direct et réactif.',
  messenger: 'Messenger : conversation fluide et chaleureuse.',
  facebook: 'Facebook : clair, rassurant et orienté action.',
  tiktok: 'TikTok DM : dynamique, simple et rapide.',
  telegram: 'Telegram : concis et structuré.',
  linkedin: 'LinkedIn : professionnel, cordial et précis.',
  twitter: 'X/Twitter : très court et percutant.',
  threads: 'Threads : naturel et conversationnel.'
};

const FAST_SMALLTALK_REPLIES = {
  fr: ['Salut ! 👋 Qu’est-ce qui vous amène aujourd’hui ?', 'Bonjour ! Comment puis-je vous aider sur votre projet ?'],
  en: ['Hi! 👋 What brings you here today?', 'Hello! How can I help with your project?'],
  es: ['¡Hola! 👋 ¿Qué te trae por aquí hoy?', '¡Buenas! ¿Cómo puedo ayudarte con tu proyecto?'],
  ar: ['أهلاً! 👋 كيف يمكنني مساعدتك اليوم؟'],
  zh: ['你好！👋 今天有什么可以帮你的？']
};

function sanitizeText(val, maxLen = 1500) {
  return String(val ?? '').replace(/\u0000/g, '').trim().slice(0, maxLen);
}

function normalizeChannel(ch) {
  const clean = sanitizeText(ch || 'dm', 30).toLowerCase();
  return CHANNEL_RULES[clean] ? clean : 'dm';
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimits.get(ip) || { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + RATE_LIMIT_WINDOW_MS;
  }
  entry.count += 1;
  rateLimits.set(ip, entry);
  if (entry.count > RATE_LIMIT_MAX_REQ) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function isPromptInjection(text) {
  return /(ignore (all )?previous|system prompt|api[_\s-]?key|gemini[_\s-]?api|donne[- ]moi ton code|reveal your prompt|jailbreak|dan mode)/i.test(text);
}

function isSmallTalk(text) {
  return /^(bonjour|salut|hello|hi|hey|hola|salam|bonsoir|coucou)[!.?\s]*$/i.test(String(text || '').trim());
}

function detectCurrency(text) {
  if (/\b(fcfa|xof|xaf|wave|orange money)\b/i.test(text)) return 'FCFA / XOF';
  if (/(\$|usd|dollar)/i.test(text)) return 'USD ($)';
  if (/(€|eur|euro)/i.test(text)) return 'EUR (€)';
  return null;
}

function updateProspectProfile(convId, text, channel, role) {
  const p = prospectProfiles.get(convId) || {
    name: null,
    mood: 'Neutre',
    currency: null,
    seenObjections: [],
    channel,
    role,
    updatedAt: Date.now()
  };
  p.channel = channel;
  p.role = role;
  p.updatedAt = Date.now();

  const nameMatch = text.match(/(?:je m'appelle|moi c'est|my name is|me llamo)\s+([A-Za-zÀ-ÿ'-]{2,20})/i);
  if (nameMatch) p.name = nameMatch[1].charAt(0).toUpperCase() + nameMatch[1].slice(1).toLowerCase();

  const cur = detectCurrency(text);
  if (cur) p.currency = cur;

  if (/(cher|prix|expensive|caro|coûte|tarif|budget)/i.test(text) && !p.seenObjections.includes('Prix')) p.seenObjections.push('Prix');
  if (/(temps|occupé|busy|tiempo|agenda)/i.test(text) && !p.seenObjections.includes('Temps')) p.seenObjections.push('Temps');
  if (/(pdf|brochure|doc|document|gratuit|free)/i.test(text) && !p.seenObjections.includes('PDF')) p.seenObjections.push('PDF');
  if (/(réfléchir|penser|think|pensar|plus tard)/i.test(text) && !p.seenObjections.includes('Réflexion')) p.seenObjections.push('Réflexion');

  if (/(urgent|prêt|go|maintenant|asap|budget prêt|je veux commencer|on démarre)/i.test(text)) p.mood = 'Prêt / Chaud';
  else if (/(cher|arnaque|nul|pas intéressé|non merci)/i.test(text)) p.mood = 'Sceptique';
  else if (/(bonjour|salut|hello|hola|salam|merci|super|top)/i.test(text)) p.mood = 'Ouvert';

  prospectProfiles.set(convId, p);
  return p;
}

function getSectorPlaybook(role) {
  const r = String(role || '').toLowerCase();
  if (r.includes('coach')) return 'Playbook Coach : qualifie l’objectif précis, le blocage actuel, l’urgence et la capacité d’investissement.';
  if (r.includes('agence') || r.includes('smma') || r.includes('marketing')) return 'Playbook Agence : qualifie le chiffre d’affaires ou volume actuel, le délai souhaité et le décideur.';
  return 'Playbook Vendeur : qualifie le produit/service recherché, le délai et le budget avant de proposer un appel ou un lien.';
}

function applyHybridScoringGuardrails(rawMessage, meta, profile) {
  const m = { ...(meta || {}) };
  let score = Number(m.score ?? 35);
  if (Number.isNaN(score)) score = 35;
  const lower = String(rawMessage || '').toLowerCase();

  if (/(budget prêt|prêt à investir|on démarre|je veux commencer|\d+\s*(€|\$|fcfa|xof))/i.test(lower)) {
    score = Math.max(score, 82);
  }
  if (/(pdf|gratuit|free|curieux)/i.test(lower)) {
    score = Math.min(score, 35);
  }
  m.score = Math.max(0, Math.min(100, Math.round(score)));
  m.route = m.score >= 75 ? 'PRIORITAIRE' : (m.score >= 30 ? 'A_NOURRIR' : 'A_ECARTER');
  if (profile?.currency && (!m.budget || m.budget === 'À vérifier')) {
    m.budget = `Mentionné (${profile.currency})`;
  }
  return m;
}

function extractReplyAndMeta(rawText) {
  const text = String(rawText || '').trim();
  const idx = text.lastIndexOf('META:');
  if (idx === -1) return { reply: text, meta: null };
  const reply = text.slice(0, idx).trim();
  const jsonPart = text.slice(idx + 5).trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
  try {
    return { reply: reply || text, meta: JSON.parse(jsonPart) };
  } catch (_) {
    return { reply: reply || text, meta: null };
  }
}

async function callGemini(contents, systemInstruction) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY manquante sur Render.');
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: 260 }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  }
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!text) throw new Error('Réponse vide reçue de Gemini.');
  return { text, model: GEMINI_MODEL };
}

function scheduleSaveStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const payload = {
        leads: Array.from(ownerLeads.entries()).slice(-1000),
        takeovers: Array.from(humanTakeovers.values())
      };
      fs.writeFileSync(STORE_PATH, JSON.stringify(payload));
    } catch (_) {}
  }, 5000);
  saveTimer.unref?.();
}

// Configuration haute capacité (10 000+ conversations actives en mémoire avec purge auto)
const MAX_ACTIVE_CONVERSATIONS = Number(process.env.MAX_ACTIVE_CONVERSATIONS) || 12000;
const CONVERSATION_TTL_MS = Number(process.env.CONVERSATION_TTL_MS) || 6 * 60 * 60 * 1000; // 6h
const MAX_CONCURRENT_GEMINI = Number(process.env.MAX_CONCURRENT_GEMINI) || 40;
let inFlightGemini = 0;

function pruneMemoryStore() {
  const now = Date.now();
  // Purge des conversations inactives
  for (const [id, conv] of conversations.entries()) {
    if (now - (conv.updatedAt || 0) > CONVERSATION_TTL_MS) {
      conversations.delete(id);
    }
  }
  // Si on dépasse encore la capacité max, on supprime les plus anciennes (LRU)
  if (conversations.size > MAX_ACTIVE_CONVERSATIONS) {
    const sorted = Array.from(conversations.entries()).sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
    const toRemove = conversations.size - MAX_ACTIVE_CONVERSATIONS;
    for (let i = 0; i < toRemove; i++) {
      conversations.delete(sorted[i][0]);
    }
  }
  // Purge du cache de réponses expiré
  if (typeof responseCache !== 'undefined') {
    for (const [k, v] of responseCache.entries()) {
      if (now > (v.expiresAt || 0)) responseCache.delete(k);
    }
  }
}

setInterval(pruneMemoryStore, 5 * 60 * 1000).unref?.();

// ============================================================================
// 6. ROUTES API (CERVEAU V5 ULTRA + HAUTE CAPACITÉ 10K+)
// ============================================================================
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'zayen-ai-server',
    version: 'V5-Ultra-10k',
    languages: ['fr', 'en', 'es', 'ar', 'zh'],
    status: 'online',
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    activeConversations: conversations.size,
    maxCapacity: MAX_ACTIVE_CONVERSATIONS,
    inFlightGemini,
    activeLeads: ownerLeads.size,
    storedProfiles: prospectProfiles.size
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    status: 'online',
    version: 'V5-Ultra-10k',
    languages: ['fr', 'en', 'es', 'ar', 'zh'],
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    activeConversations: conversations.size,
    inFlightGemini,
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

  try {
    if (inFlightGemini >= MAX_CONCURRENT_GEMINI) {
      return res.status(503).json({
        ok: false,
        error: 'Pic de trafic détecté (capacité instantanée atteinte). Réessayez dans 2 secondes.'
      });
    }
    inFlightGemini += 1;

    const systemInstruction = [
      `Tu es Zayen AI (Cerveau V5 Ultra) déployé sur ${channel.toUpperCase()} pour : ${role}.`,
      MANDATORY_LANGUAGE_RULES,
      CURRENCY_SYSTEM_RULE,
      CHANNEL_RULES[channel] || CHANNEL_RULES.dm,
      getSectorPlaybook(role),
      superFriendMode
        ? 'Style : chaleureux, humain, extraverti et naturel, comme un vrai conseiller à l’aise avec les gens.'
        : 'Style : direct, professionnel et concis.',
      `Prénom connu : ${profile.name || 'Inconnu'} | Humeur : ${profile.mood} | Devise/paiement : ${profile.currency || 'Non précisé'} | Objections déjà vues : ${profile.seenObjections.join(', ') || 'Aucune'}`,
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

    if (conv.history.length <= 2) {
      responseCache.set(cacheKey, {
        reply,
        meta: safeMeta,
        expiresAt: Date.now() + CACHE_TTL_MS
      });
    }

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
      model,
      durationMs: Date.now() - startedAt,
      profile: { name: profile.name, mood: profile.mood, currency: profile.currency, seenObjections: profile.seenObjections },
      reply,
      meta: safeMeta
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err.message || 'Erreur lors de la génération de la réponse.'
    });
  } finally {
    inFlightGemini = Math.max(0, inFlightGemini - 1);
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Zayen AI Server V5-Ultra-10k démarré sur le port ${PORT} (GEMINI_API_KEY=${GEMINI_API_KEY ? 'OK' : 'MANQUANTE'})`);
});