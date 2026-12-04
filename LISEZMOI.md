# Mini formulaire sur Vercel

## 1. Envoyer le projet
Option A (terminal, Node.js installé), depuis ce dossier :

    npx vercel

Option B : mets le CONTENU de ce dossier dans un dépôt GitHub, puis sur vercel.com :
Add New > Project > importe le dépôt (Framework Preset : Other) > Deploy.

## 2. Ajouter la base de données
Dans le projet Vercel : Storage > Upstash (Redis) > créer, puis connecter au projet.
Garde les noms de variables proposés (sans préfixe personnalisé).

## 3. Choisir le mot de passe
Settings > Environment Variables : ajoute `ADMIN_PASSWORD` (long et unique).

## 4. Redéployer (obligatoire après les étapes 2 et 3)
Onglet Deployments > dernier déploiement > Redeploy, ou `npx vercel --prod`.

## Limites
- Pièces jointes : 3 Mo au total par envoi.
- Les fichiers sont stockés dans Redis : surveille le quota de ton offre Upstash.
- Pas de protection anti-spam sur l'envoi des réponses.
