import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';

const app = express();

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