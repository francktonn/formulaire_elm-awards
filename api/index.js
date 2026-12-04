// API du formulaire (fonction Vercel). Données dans Supabase.
const crypto = require('crypto');

const MAX_FILES = 3 * 1024 * 1024; // Vercel limite la taille des envois
const TYPES = ['court', 'long', 'unique', 'multiple', 'date', 'fichier', 'mixte'];
const AVEC_AIDE = ['court', 'long', 'mixte'];

const fail = (code, message) => Object.assign(new Error(message), { code });

// Une seule table Supabase "form_kv" (cle, champ, valeur) : voir supabase.sql
async function table(methode, filtres, corps, prefer) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw fail(500, 'Supabase non connecté : variables SUPABASE_URL / SUPABASE_SECRET_KEY absentes.');
  const headers = { apikey: key, 'Content-Type': 'application/json' };
  if (key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + key; // ancien format de clé
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(url + '/rest/v1/form_kv?' + new URLSearchParams(filtres), { method: methode, headers, body: corps && JSON.stringify(corps) });
  const texte = await r.text();
  if (r.status === 409) throw fail(409, 'Déjà enregistré.');
  if (!r.ok) {
    console.error('Supabase', r.status, texte);
    throw fail(500, 'Erreur Supabase ' + r.status + ' : as-tu exécuté supabase.sql ? (détails dans les logs Vercel)');
  }
  return texte ? JSON.parse(texte) : null;
}

// Petites opérations clé / valeur utilisées par le reste du code
async function stock(op, cle, a, b) {
  const un = champ => ({ cle: 'eq.' + cle, champ: 'eq.' + champ });
  const ecrire = (champ, valeur) => table('POST', { on_conflict: 'cle,champ' }, { cle, champ, valeur }, 'resolution=merge-duplicates,return=minimal');
  const trouver = async champ => (await table('GET', { ...un(champ), select: 'valeur' }))[0]?.valeur ?? null;
  if (op === 'GET') return trouver('');
  if (op === 'SET') return ecrire('', a);
  if (op === 'DEL') return table('DELETE', un(''));
  if (op === 'HGET') return trouver(a);
  if (op === 'HSET') return ecrire(a, b);
  // ajout seul : la clé primaire refuse un doublon, même si deux envois arrivent en même temps
  if (op === 'HADD') return table('POST', {}, { cle, champ: a, valeur: b }, 'return=minimal');
  if (op === 'HDEL') return table('DELETE', un(a));
  if (op === 'HVALS') {
    const tout = [];
    for (;;) {
      const page = await table('GET', { cle: 'eq.' + cle, select: 'valeur', order: 'champ', limit: 500, offset: tout.length });
      if (!page.length) return tout.map(l => l.valeur);
      tout.push(...page);
    }
  }
}

const lire = async cle => (await stock('HVALS', cle)).map(v => JSON.parse(v))
  .sort((a, b) => (a.date > b.date ? 1 : -1));
const titre = async () => (await stock('GET', 'form:titre')) || 'Mon formulaire';

const mots = async () => JSON.parse((await stock('GET', 'form:mots')) || '[]');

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
  let essais = JSON.parse((await stock('GET', cle)) || 'null');
  if (!essais || Date.now() > essais.fin) essais = { n: 0, fin: Date.now() + 60000 };
  if (essais.n >= 10) throw fail(429, 'Trop d\'essais, attends une minute.');
  const hash = s => crypto.createHash('sha256').update(String(s)).digest();
  if (!crypto.timingSafeEqual(hash(safeDecode(req.headers['x-password'] || '')), hash(process.env.ADMIN_PASSWORD))) {
    essais.n++;
    await stock('SET', cle, JSON.stringify(essais));
    throw fail(401, 'Mot de passe incorrect.');
  }
}

// La question « Pseudo Twitch » identifie le participant (la première dont le titre le contient)
const estPseudo = texte => /pseudo\s*(sur\s+|de\s+)?twitch/i.test(texte);
const questionPseudo = questions => questions.find(q => ['court', 'long', 'mixte'].includes(q.type) && estPseudo(q.texte));
// Découpe un texte en pseudos : sans majuscules, ni @, ni caractères invisibles
const jetons = texte => String(texte).normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
const textesDe = v => (!v ? [] : typeof v === 'string' ? [v] : Array.isArray(v) ? v : v.texte ? [v.texte] : []);

// Pseudo d'une réponse enregistrée (les anciennes n'ont pas le champ "pseudo")
const pseudoDe = r => r.pseudo || jetons(textesDe(r.items.find(i => estPseudo(i.question) && textesDe(i.valeur).length)?.valeur)[0] || '')[0] || null;
const DEJA = 'Ce pseudo Twitch a déjà envoyé le formulaire.';

async function addQuestion(b) {
  const texte = String(b.texte || '').trim().slice(0, 500);
  if (!texte) throw fail(400, 'Écris le texte de la question.');
  if (!TYPES.includes(b.type)) throw fail(400, 'Type inconnu.');
  const choix = ['unique', 'multiple'].includes(b.type)
    ? [...new Set((Array.isArray(b.choix) ? b.choix : []).map(c => String(c).trim()).filter(Boolean))]
    : [];
  if (['unique', 'multiple'].includes(b.type) && choix.length < 2) throw fail(400, 'Il faut au moins 2 choix différents.');
  const id = crypto.randomUUID();
  const q = { id, date: Date.now(), texte, type: b.type, choix, obligatoire: !!b.obligatoire, aide: AVEC_AIDE.includes(b.type) && !!b.aide };
  await stock('HSET', 'form:questions', id, JSON.stringify(q));
}

async function addResponse(b) {
  const valeurs = b.valeurs || {};
  const items = []; const files = []; let total = 0;
  const questions = await lire('form:questions');
  const identite = questionPseudo(questions);
  let moi = null;
  if (identite) {
    const saisie = textesDe(valeurs[identite.id])[0]?.trim() || '';
    if (!/^@?[A-Za-z0-9_]{2,30}$/.test(saisie)) throw fail(400, 'Écris ton pseudo Twitch (un seul, sans espace).');
    moi = jetons(saisie)[0];
  }
  for (const q of questions) {
    const v = valeurs[q.id];
    let valeur = null;
    if (q.type === 'fichier' || q.type === 'mixte') {
      if (v && typeof v.data === 'string') {
        const buffer = Buffer.from(v.data, 'base64');
        total += buffer.length;
        const fichier = crypto.randomUUID();
        files.push({ fichier, buffer });
        valeur = { fichier, nom: String(v.nom || 'fichier').slice(0, 200) };
      }
      const texte = q.type === 'mixte' && typeof v?.texte === 'string' ? v.texte.trim().slice(0, 5000) : '';
      if (texte) valeur = { ...valeur, texte };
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
  for (const [n, item] of items.entries()) {
    if (moi && questions[n] !== identite && textesDe(item.valeur).some(t => jetons(t).includes(moi))) {
      throw fail(400, 'Tu ne peux pas voter pour toi-même : ' + item.question);
    }
  }
  if (!items.some(i => i.valeur !== null)) throw fail(400, 'Le formulaire est vide.');
  if (total > MAX_FILES) throw fail(413, 'Pièces jointes trop lourdes (3 Mo max).');
  const id = crypto.randomUUID();
  if (moi) {
    if ((await lire('form:reponses')).some(r => pseudoDe(r) === moi)) throw fail(409, DEJA);
    try { await stock('HADD', 'form:votants', moi, id); } // on réserve le pseudo
    catch (e) { throw e.code === 409 ? fail(409, DEJA) : e; }
  }
  try {
    for (const f of files) await stock('SET', 'form:fichier:' + f.fichier, f.buffer.toString('base64'));
    await stock('HSET', 'form:reponses', id, JSON.stringify({ id, date: new Date().toISOString(), pseudo: moi, items }));
  } catch (e) {
    if (moi) await stock('HDEL', 'form:votants', moi); // envoi raté : le pseudo reste libre
    throw e;
  }
}

module.exports = async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const route = u.searchParams.get('route') ?? u.pathname.replace(/^\/api\/?/, '');
    const m = req.method;
    let match;
    if (m === 'GET' && route === 'form') return send(res, 200, {
      titre: await titre(), description: (await stock('GET', 'form:description')) || '', questions: await lire('form:questions'),
    });
    if (m === 'GET' && route === 'mots') return send(res, 200, await mots());
    if (m === 'POST' && route === 'reponses') { await addResponse(await readBody(req)); return send(res, 201, {}); }

    // Tout ce qui suit est réservé à l'administrateur
    await requireAdmin(req);
    if (m === 'GET' && route === 'reponses') return send(res, 200, await lire('form:reponses'));
    if (m === 'POST' && route === 'questions') { await addQuestion(await readBody(req)); return send(res, 201, {}); }
    if (m === 'PUT' && route === 'titre') {
      const b = await readBody(req);
      await stock('SET', 'form:titre', String(b.titre || '').trim().slice(0, 200) || 'Mon formulaire');
      await stock('SET', 'form:description', String(b.description || '').trim().slice(0, 3000));
      return send(res, 200, {});
    }
    if (m === 'PUT' && route === 'ordre') {
      const ids = (await readBody(req)).ids;
      const questions = await lire('form:questions');
      if (!Array.isArray(ids) || ids.length !== questions.length || new Set(ids).size !== ids.length || !questions.every(q => ids.includes(q.id))) {
        throw fail(409, 'La liste des questions a changé, recharge la page.');
      }
      // "date" sert de position ; une nouvelle question (date actuelle) arrive toujours à la fin
      for (const q of questions) await stock('HSET', 'form:questions', q.id, JSON.stringify({ ...q, date: ids.indexOf(q.id) }));
      return send(res, 200, {});
    }
    if (m === 'PUT' && route === 'mots') {
      const b = await readBody(req);
      const liste = [...new Set((Array.isArray(b.mots) ? b.mots : []).map(v => String(v).trim().slice(0, 200)).filter(Boolean))];
      const json = JSON.stringify(liste);
      if (liste.length > 20000 || json.length > 1000000) throw fail(413, 'Liste trop grande (20 000 mots maximum).');
      await stock('SET', 'form:mots', json);
      return send(res, 200, {});
    }
    if (m === 'PUT' && (match = route.match(/^questions\/([\w-]+)$/))) {
      const q = JSON.parse(await stock('HGET', 'form:questions', match[1]));
      if (!q || !AVEC_AIDE.includes(q.type)) throw fail(404, 'Question introuvable.');
      q.aide = !!(await readBody(req)).aide;
      await stock('HSET', 'form:questions', q.id, JSON.stringify(q));
      return send(res, 200, {});
    }
    if (m === 'DELETE' && (match = route.match(/^questions\/([\w-]+)$/))) {
      await stock('HDEL', 'form:questions', match[1]); return send(res, 200, {});
    }
    if (m === 'DELETE' && (match = route.match(/^reponses\/([\w-]+)$/))) {
      const r = JSON.parse(await stock('HGET', 'form:reponses', match[1]));
      for (const i of r?.items || []) if (i.valeur?.fichier) await stock('DEL', 'form:fichier:' + i.valeur.fichier);
      await stock('HDEL', 'form:reponses', match[1]);
      // supprimer la réponse d'une personne lui permet de recommencer
      const pseudo = r && pseudoDe(r);
      if (pseudo && !(await lire('form:reponses')).some(x => pseudoDe(x) === pseudo)) await stock('HDEL', 'form:votants', pseudo);
      return send(res, 200, {});
    }
    if (m === 'GET' && (match = route.match(/^fichiers\/([0-9a-f-]{36})$/))) {
      const data = await stock('GET', 'form:fichier:' + match[1]);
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
