# Journal des changements

## 1.4.2 — 2026-11-29

### Changements
- Ctrl+clic sur un @ : va sur la déclaration +, sinon sur les autres mentions et vis-versa

### Correctifs
- bug snippets pour les blocs (fermeture en trop)

## 1.4.1 — 2026-11-26

### Correctifs
- modifieur non appliqué sur `:>`

## 1.4.0 — 2026-11-19

### Ajouts
- Réglage « Note Lang: Colors » : couleurs du thème ou couleurs fixes.
- Pop up de description des symboles

### Correctifs
- bug des modifieurss avec le retour `+>`

## 1.3.0 — 2026-11-14

### Ajouts
- Export en Markdown et en PDF (clic droit ou palette de commandes), sans programme externe. (v1)

### Correctifs
- coloration des crochets, accolades et parenthèses entre guillemets. (nouvelle correction)

## 1.2.0 — 2026-11-11

### Ajouts
- icône de l'extention.
- Un `#` peut viser un fichier (image, autre cours, PDF, Word, Excel, zip…) : Ctrl+clic pour l'ouvrir, complétion, avertissement si le fichier est introuvable ou en double.

### Correctifs
- coloration des crochets, accolades et parenthèses entre guillemets.

## 1.1.3 — 2026-11-02

### Correctifs
- mise à jour du readme
- bug de coloration des crochets, accolades et parenthèses entre guillemets.
- Le symbole | ne prenait pas en compte les symboles &, =>, > et >>.

## 1.1.2 — 2026-11-02

- Correction du nom />
- Correction du rôles des structures

## 1.1.1 — 2026-10-29

- Correction d'un bug pour le snippet >>

## 1.1.0 — 2026-10-29

- Nouveau symbole de statut `>>` : tâche à faire en continu, avec son snippet `>> en continu`.
- Erreur quand du texte est placé hors d’un bloc titre

## 1.0.0 — 2026-10-18 — première version

- Coloration complète de la notation (`.note`, `.cours`) : structure `[ ]` et `< >`, éléments `+ - : * & ; # §`, marqueurs `~ ° ^ ! |`, statuts `=> > :> />`, tableaux `/. ./`, commentaires.
- Imbrication des éléments : `+>` referme le plus interne et reprend l'élément précédent.
- Titres de bloc `nomDuFichier.suite { }` avec avertissement si le premier mot n'est pas le nom du fichier.
- Références `#` cliquables vers les titres, les `[ ]` et les `< >` (Ctrl+clic), avec chemins `a/b` et gestion des doublons.
- Entités : `+` déclare, `@` mentionne (Ctrl+clic, Maj+F12, survol).
- Complétion à la frappe de `#` et de `@`.
- Plan du fichier (Outline) et recherche de titres dans tous les fichiers (Ctrl+T).
- 31 snippets de notation.
- Commande annexe : générer une classe + constructeur depuis une liste d'attributs.
