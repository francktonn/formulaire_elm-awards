// API du formulaire (fonction Vercel). Données dans Upstash Redis.
const crypto = require('crypto');

const MAX_FILES = 3 * 1024 * 1024; // Vercel limite la taille des envois
const TYPES = ['court', 'long', 'unique', 'multiple', 'date', 'fichier'];

const fail = (code, message) => Object.assign(new Error(message), { code });

async function redis(...commande) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw fail(500, 'Base de données non connectée (voir LISEZMOI).');
  const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(commande) });
  const json = await r.json();
  if (!r.ok || json.error) throw new Error('Redis : ' + (json.error || r.status));
  return json.result;
}
const lire = async cle => (await redis('HVALS', cle)).map(v => JSON.parse(v))
  .sort((a, b) => (a.date > b.date ? 1 : -1));
const titre = async () => (await redis('GET', 'form:titre')) || 'Mon formulaire';

const send = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function readBody(req) {
  try {
    if (req.body !== undefined) return (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) || {};
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString() || '{}') || {};
  } catch { throw fail(400, 'Données invalides.'); }
}

const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
async function requireAdmin(req) {
  if (!process.env.ADMIN_PASSWORD) throw fail(500, 'Variable ADMIN_PASSWORD manquante sur Vercel.');
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const cle = 'form:essais:' + ip;
  if (Number(await redis('GET', cle)) >= 10) throw fail(429, 'Trop d\'essais, attends une minute.');
  const hash = s => crypto.createHash('sha256').update(String(s)).digest();
  if (!crypto.timingSafeEqual(hash(safeDecode(req.headers['x-password'] || '')), hash(process.env.ADMIN_PASSWORD))) {
    await redis('INCR', cle);
    await redis('EXPIRE', cle, 60);
    throw fail(401, 'Mot de passe incorrect.');
  }
}

async function addQuestion(b) {
  const texte = String(b.texte || '').trim().slice(0, 500);
  if (!texte) throw fail(400, 'Écris le texte de la question.');
  if (!TYPES.includes(b.type)) throw fail(400, 'Type inconnu.');
  const choix = ['unique', 'multiple'].includes(b.type)
    ? [...new Set((Array.isArray(b.choix) ? b.choix : []).map(c => String(c).trim()).filter(Boolean))]
    : [];
  if (['unique', 'multiple'].includes(b.type) && choix.length < 2) throw fail(400, 'Il faut au moins 2 choix différents.');
  const id = crypto.randomUUID();
  const q = { id, date: Date.now(), texte, type: b.type, choix, obligatoire: !!b.obligatoire };
  await redis('HSET', 'form:questions', id, JSON.stringify(q));
}

async function addResponse(b) {
  const valeurs = b.valeurs || {};
  const items = []; const files = []; let total = 0;
  for (const q of await lire('form:questions')) {
    const v = valeurs[q.id];
    let valeur = null;
    if (q.type === 'fichier') {
      if (v && typeof v.data === 'string') {
        const buffer = Buffer.from(v.data, 'base64');
        total += buffer.length;
        const fichier = crypto.randomUUID();
        files.push({ fichier, buffer });
        valeur = { fichier, nom: String(v.nom || 'fichier').slice(0, 200) };
      }
    } else if (q.type === 'multiple') {
      const list = Array.isArray(v) ? q.choix.filter(c => v.includes(c)) : [];
      if (list.length) valeur = list;
    } else if (typeof v === 'string' && v.trim()) {
      if (q.type === 'unique' && !q.choix.includes(v)) throw fail(400, 'Choix invalide.');
      valeur = v.trim().slice(0, 5000);
    }
    if (valeur === null && q.obligatoire) throw fail(400, 'Question obligatoire : ' + q.texte);
    // on garde le texte de la question : la réponse reste lisible si on la supprime ensuite
    items.push({ question: q.texte, type: q.type, valeur });
  }
  if (!items.some(i => i.valeur !== null)) throw fail(400, 'Le formulaire est vide.');
  if (total > MAX_FILES) throw fail(413, 'Pièces jointes trop lourdes (3 Mo max).');
  for (const f of files) await redis('SET', 'form:fichier:' + f.fichier, f.buffer.toString('base64'));
  const id = crypto.randomUUID();
  await redis('HSET', 'form:reponses', id, JSON.stringify({ id, date: new Date().toISOString(), items }));
}

module.exports = async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const route = u.searchParams.get('route') ?? u.pathname.replace(/^\/api\/?/, '');
    const m = req.method;
    let match;
    if (m === 'GET' && route === 'form') return send(res, 200, { titre: await titre(), questions: await lire('form:questions') });
    if (m === 'POST' && route === 'reponses') { await addResponse(await readBody(req)); return send(res, 201, {}); }

    // Tout ce qui suit est réservé à l'administrateur
    await requireAdmin(req);
    if (m === 'GET' && route === 'reponses') return send(res, 200, await lire('form:reponses'));
    if (m === 'POST' && route === 'questions') { await addQuestion(await readBody(req)); return send(res, 201, {}); }
    if (m === 'PUT' && route === 'titre') {
      await redis('SET', 'form:titre', String((await readBody(req)).titre || '').trim().slice(0, 200) || 'Mon formulaire');
      return send(res, 200, {});
    }
    if (m === 'DELETE' && (match = route.match(/^questions\/([\w-]+)$/))) {
      await redis('HDEL', 'form:questions', match[1]); return send(res, 200, {});
    }
    if (m === 'DELETE' && (match = route.match(/^reponses\/([\w-]+)$/))) {
      const r = JSON.parse(await redis('HGET', 'form:reponses', match[1]));
      for (const i of r?.items || []) if (i.type === 'fichier' && i.valeur) await redis('DEL', 'form:fichier:' + i.valeur.fichier);
      await redis('HDEL', 'form:reponses', match[1]); return send(res, 200, {});
    }
    if (m === 'GET' && (match = route.match(/^fichiers\/([0-9a-f-]{36})$/))) {
      const data = await redis('GET', 'form:fichier:' + match[1]);
      if (data === null) throw fail(404, 'Fichier introuvable.');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
      return res.end(Buffer.from(data, 'base64'));
    }
    throw fail(404, 'Introuvable.');
  } catch (e) {
    const known = typeof e.code === 'number';
    if (!known) console.error(e);
    send(res, known ? e.code : 500, { erreur: known ? e.message : 'Erreur serveur.' });
  }
};
