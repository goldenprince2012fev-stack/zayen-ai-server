import express from 'express';
  import cors from 'cors';

  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get('/', (req, res) => {
    res.send('Serveur Zayen AI opérationnel.');
  });

  app.post('/api/chat', async (req, res) => {
    const { message, role = 'Coach', lang = 'fr' } = req.body;

    res.json({
      reply: `[Serveur Zayen IA actif] Message reçu (${role}, ${lang}) : "${message}"`,
      status: 'ok'
    });
  });

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Serveur Zayen AI lancé sur le port ${PORT}`);
  });