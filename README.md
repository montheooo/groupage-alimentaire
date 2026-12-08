# Groupage alimentaire (MVP)

Application web de commandes groupées au prix de gros.

- **Les membres** créent un compte avec leur nom, leur téléphone et un mot de passe. Ils réservent des unités entières, ou des places dans une unité partagée.
- **L'administrateur** gère le catalogue : prix en $ CA, quantité cible et nombre de places par unité. Il voit toutes les demandes avec les coordonnées des membres. Quand le seuil est atteint, il annonce la date et le lieu de livraison.

Stack : un serveur Node.js (Express) et une base SQLite intégrée à Node, dans un seul fichier. La base n'a besoin d'aucun service externe.

## Lancer en local

Il faut Node.js 22.13 ou plus récent.

```bash
npm install
npm start            # http://localhost:3000
```

Le **premier compte créé devient administrateur**. Pour forcer un numéro précis, définissez `ADMIN_PHONE`.

## Variables d'environnement

| Variable | Rôle | Défaut |
|---|---|---|
| `PORT` | Port HTTP | `3000` |
| `DATA_DIR` | Dossier de la base SQLite (`groupage.db`) | `./data` |
| `ADMIN_PHONE` | Téléphone de l'administrateur, en chiffres seulement (ex. `5145550101`). Ce compte devient admin à l'inscription ou à la connexion. | vide : le premier inscrit devient admin |
| `SEED_EXAMPLES` | Mettre `1` pour charger 5 produits d'exemple au premier démarrage | vide |

## Héberger rapidement

La base est un fichier : l'hébergeur doit fournir un **disque persistant**, appelé « volume ». Sans volume, les données sont perdues à chaque redéploiement.

### Option 1 : Railway (recommandée, environ 10 minutes)
1. Poussez ce dossier sur un dépôt GitHub.
2. Sur railway.com, faites New Project, puis Deploy from GitHub repo, et choisissez le dépôt. Railway utilise le `Dockerfile`.
3. Dans le service, faites Settings, puis Volumes, et ajoutez un volume monté sur `/data`.
4. Dans Variables, ajoutez `ADMIN_PHONE` avec votre numéro.
5. Dans Settings, puis Networking, cliquez sur Generate Domain pour obtenir une adresse publique en HTTPS.

### Option 2 : Fly.io
```bash
fly launch --no-deploy          # détecte le Dockerfile
fly volumes create data --size 1
# dans fly.toml, ajoutez :
# [mounts]
#   source = "data"
#   destination = "/data"
fly secrets set ADMIN_PHONE=5145550101
fly deploy
```

### Option 3 : votre serveur avec Docker Compose (HTTPS automatique)
Prérequis : Docker installé, un nom de domaine qui pointe vers l'IP du serveur, et les ports 80 et 443 ouverts.
```bash
cd groupage-alimentaire
cp .env.example .env        # renseignez DOMAIN et ADMIN_PHONE
docker compose up -d --build
docker compose logs -f app  # pour vérifier le démarrage
```
Caddy obtient et renouvelle le certificat HTTPS tout seul. Pour mettre à jour l'application, remplacez les fichiers puis relancez `docker compose up -d --build` : les données restent dans le volume `groupage-data`.

Sans domaine, pour un essai rapide : `docker build -t groupage . && docker run -d -p 3000:3000 -v groupage-data:/data -e ADMIN_PHONE=5145550101 --restart unless-stopped groupage`, puis ouvrez `http://IP-du-serveur:3000`.

## Sauvegarde

Avec Docker Compose : `docker compose cp app:/data/groupage.db ./sauvegarde-$(date +%F).db` (à planifier chaque jour avec cron, par exemple). Sinon, copiez `DATA_DIR/groupage.db` quand l'application est arrêtée.

## Fonctionnement des places partagées

Un produit avec « Personnes max par unité » égal à N se réserve par places. Chaque place vaut 1/N d'unité et coûte le prix divisé par N. Les places remplissent les unités dans l'ordre des réservations, et la jauge avance de 1/N par place. Les membres d'une même unité se la partagent à parts égales à la réception. Le nombre de places ne peut plus changer tant qu'un produit a des réservations : il faut d'abord lancer une nouvelle campagne.

## Limites connues du MVP

- Il n'y a pas de réinitialisation du mot de passe par SMS ou par courriel. L'admin peut supprimer un compte directement dans la base si besoin.
- Les membres ne sont pas prévenus automatiquement de la livraison. L'admin dispose de la liste des téléphones.
- Il n'y a pas de paiement en ligne : le règlement se fait à la livraison.
