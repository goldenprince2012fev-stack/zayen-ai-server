import express from 'express';
import cors from 'cors';

const app = express();

// Active CORS pour autoriser les requêtes depuis ton site (ex. Netlify)
app.use(cors());

// Permet de lire le JSON envoyé dans req.body
app.use(express.json());

// Route de vérification de vie du serveur
app.get('/', (req, res) => {
  res.send('Serveur Zayen AI opérationnel.');
});

// Route principale du chat branchée sur l'API Gemini
app.post('/api/chat', async (req, res) => {
  try {
    const { message, role = 'Coach', lang = 'fr' } = req.body || {};

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Le champ "message" est requis.' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({
        error: 'Clé GEMINI_API_KEY manquante sur Render.'
      });
    }

    const prompt = `Tu es l'assistant de qualification DM Zayen AI. Rôle: ${role}. Langue: ${lang}. Réponds brièvement, clairement et de façon orientée qualification à ce message: "${message.trim()}"`;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ text: prompt }]
            }
          ]
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: 'Erreur retournée par l’API Gemini',
        details: data?.error?.message || data
      });
    }

    const reply =
      data?.candidates?.[0]?.content?.parts?.[0]?.text ||
      'Réponse indisponible pour le moment.';

    return res.json({ reply, status: 'ok' });
  } catch (err) {
    return res.status(500).json({
      error: 'Erreur serveur Gemini',
      details: err.message
    });
  }
});

// Démarrage du serveur sur le port fourni par Render (ou 3000 en local)
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Serveur Zayen AI lancé sur le port ${PORT}`);
});