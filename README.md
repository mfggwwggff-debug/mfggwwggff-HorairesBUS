# Horaires Grand Reims

Outil web pour le réseau Grand Reims Mobilités, pensé pour le téléphone : accueil avec arrêts favoris et arrêts autour de soi, calcul d'itinéraire, prochains passages, suivi d'un bus, fiches horaires et plan du réseau avec la position estimée des bus.

- **Horaires théoriques** : fichier GTFS publié sur transport.data.gouv.fr (Licence ouverte).
- **Temps réel** : flux GTFS-RT du réseau, relu toutes les 30 secondes par le navigateur.
- **Info trafic** : relevée sur grandreims-mobilites.fr par GitHub Actions, dans `info-trafic.json` : à chaque changement repéré par le service d'alertes (lecture du site toutes les 5 min), sinon par la planification de GitHub.
- **Fond de carte** : tuiles OpenStreetMap, adoucies en gris.
- Tout tourne dans le navigateur : pas de compte, rien n'est collecté — sauf pour qui active les **alertes appli fermée** (#20), où un petit service garde un identifiant anonyme, ses réglages et le suivi des notifications reçues.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | La page publiée (horaires intégrés). Générée, ne pas modifier à la main. |
| `build/template.html` | Interface (HTML, CSS, JS). |
| `build/engine.js` | Calcul d'itinéraires et d'horaires. |
| `build/rt.js` | Lecture du flux temps réel. |
| `build/map.js` | Plan interactif et position estimée des bus. |
| `build/prep.py` | Convertit le GTFS en données compactes. |
| `build/post.py` | Tram T1/T2, couleurs de texte des pastilles, dessin du plan : tronçons communs en parallèle, rond-points traversés tout droit, pas de boucle de retournement aux terminus, un seul trait pour les allers-retours. |
| `build/rondpoints.py` | Relève les rond-points d'OpenStreetMap (`build/rondpoints.json`), chaque mois par la tâche *Rond-points (OSM)*. |
| `build/assets.js` | Logo Grand Reims Mobilités (vectoriel) et logos des lignes. |
| `build/infotrafic.py` | Relève l'info trafic du site du réseau. |
| `build/trafic_classe.py` | Classe chaque info (effets, gravité, nature, portée) et rapproche les arrêts cités de ceux du GTFS. |
| `build/trafic-archive.json` | Toutes les infos vues, avec leur bon classement quand il a été vérifié. |
| `build/test_trafic.py` | Banc d'essai : rejoue l'archive après chaque changement du classement (`python build/test_trafic.py`). |
| `build/arrets-alias.json` | Équivalences à la main entre un nom d'arrêt de l'info trafic et celui du GTFS. |
| `build/plans.py` | Télécharge les plans PDF du réseau et les convertit en images (`plans/`). |
| `sw.js` | Service worker minimal : notifications de l'appli et du service d'alertes ; signale au service qu'une notification a été reçue puis touchée (#40). |
| `notifs/` | Service d'alertes appli fermée (#20) : Cloudflare Worker + base D1, envoi web push, relevé de l'info trafic, journal des envois. Essais hors ligne : `node notifs/test.mjs` et `node notifs/test-envois.mjs`. |
| `admin/index.html` | Outil d'envoi des notifications et comptage des réceptions (#40). Page à part, liée depuis nulle part, ouverte avec la clé d'accès du service (secret `ADMIN_KEY` du Worker, posé depuis le secret `GRM_ADMIN_KEY` du dépôt). |
| `info-trafic.json` | Info trafic relevée (générée, ne pas modifier à la main). |
| `build/pietons.py` | #77 : réseau piéton d'OpenStreetMap autour des arrêts → `pietons.json` (tâche « Piétons (OSM) », le 6 de chaque mois). La page le charge pour faire passer la marche par les rues ; `make.py` s'en sert pour les correspondances à pied (`build/pieton_fp.py`). |
| `build/make.py` | Reconstruit `index.html` : `python build/make.py gtfs.zip` (ou `--data` pour réutiliser `build/data.json`) |
| `test/index.html` | Version d'essai d'une nouveauté avant mise en ligne : `python build/make.py --data --test`. Ajouter `?simu=AAAA-MM-JJTHH:MM` à l'adresse pour simuler une heure (temps réel coupé). |
| `.github/workflows/mise-a-jour-horaires.yml` | Mise à jour automatique deux fois par semaine. |
| `.github/workflows/info-trafic.yml` | Relevé de l'info trafic toutes les 15 minutes. |
| `.github/workflows/plans.yml` | Plans du réseau, chaque semaine. |
| `.github/workflows/notifs.yml` | Mise en ligne du service d'alertes à chaque changement dans `notifs/`. |

## Mise à jour

Automatique : le lundi et le jeudi, GitHub télécharge le dernier GTFS et republie la page si les horaires ont changé. On peut aussi la lancer à la main : onglet **Actions** → *Mise à jour des horaires* → **Run workflow**.
