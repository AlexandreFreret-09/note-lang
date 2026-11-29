const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const childProcess = require('child_process');
const EXPORT = require('./export.js');

/* ======================================================================
	STRUCTURE : titres de bloc { }, sections [ ] et groupes < >
	(fonctions pures, sans dépendance à VS Code)
	====================================================================== */

const W = '[\\p{L}\\p{N}_]';                                   // lettre, chiffre ou _
const SEGMENT = `${W}+(?:-${W}+)*`;                              // segment non vide, tirets internes permis
const TITLE_SHAPE = new RegExp(`^[\\p{L}_]${W}*(?:-${W}+)*(?:\\.${SEGMENT})*$`, 'u');
const SYMBOL_START = /^[-+:*;&§@#|<\[\/=>~!°^"(){},]/;         // une ligne qui commence ainsi n'est jamais un titre
const OPENER = /^(\s*)(?:\[([^\]\n]*)\]|<([^>\n]*)>)\s*[({]\s*$/;  // [ titre ]( ... ou < titre >( ...

// Efface (par des espaces, colonnes et lignes conservées) ce que la grammaire ne lit pas comme du texte de note :
// le contenu des tableaux /. ... ./ et des commentaires /* ... */. Un // ou une chaîne "..." qui vient avant protège.
function maskBlocks(lines) {
	let mode = null;                                   // null | './' | '*/' : fermeture attendue
	return lines.map((line) => {
	let out = '', i = 0;
	while (i < line.length) {
		if (mode) {
		const j = line.indexOf(mode, i);
		if (j < 0) { out += ' '.repeat(line.length - i); i = line.length; }
		else { out += ' '.repeat(j + 2 - i); i = j + 2; mode = null; }
		continue;
		}
		const c = line[i], n = line[i + 1];
		if (c === '"') { const j = line.indexOf('"', i + 1); const e = j < 0 ? line.length : j + 1; out += line.slice(i, e); i = e; continue; }
		if (c === '/' && n === '/') { out += line.slice(i); i = line.length; continue; }
		if (c === '/' && n === '.') { mode = './'; out += '  '; i += 2; continue; }
		if (c === '/' && n === '*') { mode = '*/'; out += '  '; i += 2; continue; }
		out += c; i++;
	}
	return out;
	});
}

const indentOf = (s) => s.length - s.trimStart().length;
const norm = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘`´]/g, "'").toLowerCase().replace(/\s+/g, ' ').trim();

// titres collés à gauche, suivis d'un { (même ligne) ou d'un { seul sur la ligne suivante
function findTitles(lines) {
	const out = [];
	const nextNonEmpty = (i) => { for (let j = i + 1; j < lines.length; j++) if (lines[j].trim() !== '') return j; return -1; };
	for (let i = 0; i < lines.length; i++) {
	const line = lines[i];
	if (line === '' || /^\s/.test(line) || SYMBOL_START.test(line)) continue;
	let title = null;
	const brace = line.indexOf('{');
	if (brace > 0) title = line.slice(0, brace).trim();
	else if (brace < 0) { const j = nextNonEmpty(i); if (j >= 0 && lines[j].trim() === '{') title = line.trim(); }
	if (title) out.push({ line: i, title });
	}
	return out;
}

// garde-fou : le titre doit être nomDuFichier ou nomDuFichier.suite
function checkTitles(lines, baseName) {
	const out = [];
	for (const { line, title } of findTitles(lines)) {
	if (!TITLE_SHAPE.test(title)) {
		out.push({ line, start: 0, end: title.length,
		message: `Titre invalide : attendu « ${baseName} » ou « ${baseName}.suite » (segments séparés par des points, sans point final).` });
	} else if (title !== baseName && !title.startsWith(baseName + '.')) {
		const first = title.split('.')[0];
		out.push({ line, start: 0, end: first.length,
		message: `Le titre doit commencer par le nom du fichier « ${baseName} » (trouvé : « ${first} »).` });
	}
	}
	return out;
}

// garde-fou : tout le texte doit être dans un bloc titre « nomDuFichier.suite { … } », fermé par un } collé à gauche.
// Renvoie une erreur par « étendue » de texte hors bloc (au 1er texte de l'étendue), pas une par ligne.
function checkOutsideBlocks(rawLines, lines, baseName) {
	const titleLines = new Set(findTitles(lines).map((t) => t.line));
	const stripComment = (s) => {                                    // texte sans le commentaire // (hors guillemets)
		let q = false;
		for (let i = 0; i < s.length; i++) {
			if (s[i] === '"') q = !q;
			else if (!q && s[i] === '/' && s[i + 1] === '/') return s.slice(0, i);
		}
		return s;
	};
	const out = [];
	let inBlock = false, run = null;
	const flush = () => { if (run) { out.push(run); run = null; } };
	for (let i = 0; i < lines.length; i++) {
		if (titleLines.has(i)) { inBlock = true; flush(); continue; }   // un titre ouvre un bloc (son { peut être sur la ligne suivante)
		if (inBlock) { if (/^\}\s*$/.test(lines[i])) inBlock = false; continue; }
		const trimmed = stripComment(lines[i]).trim();
		const isTable = /^\s*\/\./.test(rawLines[i]);                    // un tableau /. ./ hors bloc est du contenu, même s'il est masqué
		if (trimmed === '' && !isTable) continue;                        // lignes vides et commentaires : permis hors bloc
		const src = isTable ? rawLines[i] : lines[i];
		const start = src.length - src.trimStart().length;
		if (!run) run = { line: i, start, end: isTable ? src.trimEnd().length : start + trimmed.length, count: 0, closing: trimmed === '}' };
		run.count++;
	}
	flush();
	return out.map((r) => ({
		line: r.line, start: r.start, end: r.end,
		message: r.count === 1 && r.closing
			? 'Accolade fermante sans bloc titre ouvert.'
			: `Texte hors d'un bloc titre (${r.count} ligne${r.count > 1 ? 's' : ''}) : il doit être placé dans « ${baseName}.suite { … } ».`,
	}));
}

function blockEnd(lines, i, indent) {
	let end = i;
	for (let j = i + 1; j < lines.length; j++) {
	if (lines[j].trim() === '') continue;
	const ind = indentOf(lines[j]);
	if (ind > indent) { end = j; continue; }
	if (ind === indent && /^\s*[)}]/.test(lines[j])) end = j;
	break;
	}
	return end;
}

function keysFor(inner) {
	const keys = new Set([norm(inner)]);
	const c = inner.indexOf(':');
	if (c >= 0) { keys.add(norm(inner.slice(0, c))); keys.add(norm(inner.slice(c + 1))); }   // "periode 1 : 2026" -> "periode 1", "2026" et le tout
	keys.delete('');
	return [...keys];
}

// tous les points d'ancrage possibles : { kind: title|section|group, name, keys, line, start, end, indent, endLine }
function parseStructure(lines) {
	const items = [];
	for (const { line, title } of findTitles(lines))
	if (TITLE_SHAPE.test(title))
		items.push({ kind: 'title', name: title, keys: [norm(title)], line, start: 0, end: title.length, indent: 0, endLine: blockEnd(lines, line, 0) });
	lines.forEach((text, i) => {
	const m = OPENER.exec(text);
	if (!m) return;
	const inner = (m[2] !== undefined ? m[2] : m[3]).trim();
	if (/^[\s?:]*$/.test(inner)) return;                    // ignore les gabarits de légende : [??:??]()
	const start = text.indexOf(inner, text.indexOf(m[2] !== undefined ? '[' : '<'));
	const indent = m[1].length;
	items.push({ kind: m[2] !== undefined ? 'section' : 'group', name: inner, keys: keysFor(inner),
				line: i, start, end: start + inner.length, indent, endLine: blockEnd(lines, i, indent) });
	});
	items.sort((a, b) => a.line - b.line);
	const stack = [];
	for (const it of items) {
	while (stack.length && stack[stack.length - 1].indent >= it.indent) stack.pop();
	it.parent = stack.length ? stack[stack.length - 1] : null;
	stack.push(it);
	}
	return items;
}

// fin d'un contenu de # : premier symbole d'arrêt hors guillemets (mêmes règles que la grammaire)
function findEnd(s, from) {
	let inQuote = false;
	for (let i = from; i < s.length; i++) {
	const c = s[i], p = s[i - 1], n = s[i + 1];
	if (c === '"') { inQuote = !inQuote; continue; }
	if (inQuote) continue;
	if (':*;§@|#<[&'.includes(c)) return i;
	if (c === '+') return i;                     // + (vocabulaire) ou +> (suite) : la référence s'arrête
	if (c === '>' && p !== '+') return i;
	if (c === '-' && (i === 0 || /[\s!°^~]/.test(p))) return i;
	if ((c === '/' && n === '/') || (c === '~' && n === '~')) return i;
	}
	return s.length;
}

// références : le texte qui suit un # (hors guillemets et commentaires), découpé sur les virgules
function extractRefs(lines) {
	const refs = [];
	lines.forEach((line, ln) => {
	if (line.trimStart().startsWith('//')) return;
	let inQuote = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === '"') { inQuote = !inQuote; continue; }
		if (inQuote) continue;
		if (c === '/' && line[i + 1] === '/') break;
		if (c !== '#') continue;
		const start = i + 1, end = findEnd(line, start);
		let pos = start;
		for (const part of line.slice(start, end).split(',')) {
		const raw = part.replace(/^\s+|\s+$/g, ''), off = pos + part.indexOf(raw);
		const text = raw.replace(/^"(.*)"$/, '$1').trim();
		if (text) refs.push({ line: ln, start: off, end: off + raw.length, text });
		pos += part.length + 1;
		}
		i = end - 1;
	}
	});
	return refs;
}

// entités : déclarées par « + terme : définition » (début de ligne), mentionnées par « @ entité » (n'importe où)
// -> { decls: [...], mentions: [...] } ; chaque élément : { key, text, line, start, end, lineEnd, def? }
function parseEntities(lines) {
	const decls = [], mentions = [];
	const collect = (out, line, ln, start, end, markAt, def) => {
	let pos = start, first = true;
	for (const part of line.slice(start, end).split(',')) {
		let text = part.trim(), off = pos + (part.length - part.trimStart().length);
		const m = /^[~°^!]+/.exec(text); if (m) { text = text.slice(m[0].length); off += m[0].length; }      // marqueurs en ligne
		const q = /^"(.*)"$/.exec(text); if (q) { text = q[1]; off += 1; }                                       // guillemets
		text = text.replace(/\s*\(.*$/, '').trim();                                                              // "x (explication)" -> "x"
		pos += part.length + 1;
		const hit = first ? markAt : off; first = false;
		if (!text || /^[?\s]*$/.test(text)) continue;                                                            // gabarits de légende : ???
		out.push({ key: norm(text), text, line: ln, start: off, hit: Math.min(hit, off), end: off + text.length, lineEnd: line.length, def });
	}
	};
	lines.forEach((line, ln) => {
	const d = /^(\s*)\+(?!>)/.exec(line);                                                                      // déclaration : + terme : définition
	if (d) {
		const end = findEnd(line, d[0].length);
		const def = line[end] === ':' ? line.slice(end + 1).replace(/\s*\/\/.*$/, '').trim().slice(0, 160) : '';
		collect(decls, line, ln, d[0].length, end, d[0].length - 1, def);
	}
	let inQuote = false;
	for (let i = 0; i < line.length; i++) {                                                                    // mentions : @ entité
		const c = line[i];
		if (c === '"') { inQuote = !inQuote; continue; }
		if (inQuote) continue;
		if (c === '/' && line[i + 1] === '/') break;
		if (c !== '@' || !(i === 0 || /[\s!°^~(]/.test(line[i - 1]))) continue;                                // pas dans une adresse e-mail
		const end = findEnd(line, i + 1);
		collect(mentions, line, ln, i + 1, end, i);
		i = end - 1;
	}
	});
	return { decls, mentions };
}

// Le curseur est-il dans une mention « @ entité » ? -> { start, typed } (start = colonne où commence le texte de l'entité) ou null
function mentionContext(before) {
	const at = before.lastIndexOf('@');
	if (at < 0 || !(at === 0 || /[\s!°^~(]/.test(before[at - 1]))) return null;           // pas dans une adresse e-mail
	const head = before.slice(0, at);
	if (head.includes('//') || (head.split('"').length - 1) % 2 === 1) return null;        // ni dans un commentaire, ni dans une chaîne
	const rest = before.slice(at + 1);
	if (findEnd(rest, 0) !== rest.length) return null;                                      // un : ; * # … a déjà fermé la mention
	const comma = rest.lastIndexOf(',');                                                    // « @ a, b » : on propose pour le 2e
	const segStart = at + 1 + (comma >= 0 ? comma + 1 : 0);
	const lead = before.slice(segStart).match(/^\s*/)[0].length;
	return { start: segStart + lead, typed: before.slice(segStart + lead), afterAt: before.endsWith('@') };
}

// Le curseur est-il dans une référence « # cible » ? -> { start, typed, quoted, afterHash } ou null
function refContext(before) {
	const at = before.lastIndexOf('#');
	if (at < 0 || !(at === 0 || /[\s!°^~(]/.test(before[at - 1]))) return null;
	const head = before.slice(0, at);
	if (head.includes('//') || (head.split('"').length - 1) % 2 === 1) return null;        // ni commentaire, ni chaîne
	const rest = before.slice(at + 1);
	if (findEnd(rest, 0) !== rest.length) return null;                                      // un : ; * @ … a déjà fermé la référence
	let inQ = false, segStart = 0;
	for (let i = 0; i < rest.length; i++) { if (rest[i] === '"') inQ = !inQ; else if (rest[i] === ',' && !inQ) segStart = i + 1; }
	const seg = rest.slice(segStart);
	const lead = seg.match(/^\s*/)[0].length;
	let start = at + 1 + segStart + lead, quoted = false;
	if (seg[lead] === '"') {
	if ((seg.slice(lead).split('"').length - 1) % 2 === 0) return null;                   // guillemet déjà refermé : on est après la référence
	quoted = true; start += 1;
	}
	return { start, typed: before.slice(start), quoted, afterHash: before.endsWith('#') };
}

const KIND_RANK = { title: 0, section: 1, group: 2 };
const chainAt = (items, line) => items.filter((it) => it.line <= line && line <= it.endLine);   // blocs qui contiennent cette ligne
const short = (it) => { const c = it.name.indexOf(':'); return c >= 0 && it.name.slice(c + 1).trim() ? it.name.slice(c + 1).trim() : it.name; };
function pathOf(it) { const p = []; for (let x = it; x; x = x.parent) p.unshift(short(x)); return p.join('/'); }

// segs = ["jeu d'entreprise", "5"] : le dernier vise la cible, les autres des ancêtres, dans l'ordre (on peut sauter des niveaux)
function matchPath(item, segs) {
	if (!item.keys.includes(segs[segs.length - 1])) return false;
	const anc = []; for (let p = item.parent; p; p = p.parent) anc.unshift(p);
	let k = 0;
	for (const a of anc) if (k < segs.length - 1 && a.keys.includes(segs[k])) k++;
	return k === segs.length - 1;
}

// -> { hits: [{uri, item}], ambiguous: bool }
function resolveRef(index, text, fromUri, chain) {
	const all = [];
	for (const e of index.values()) for (const it of e.items) all.push({ uri: e.uri, item: it });
	const key = norm(text);
	let hits = all.filter((h) => h.item.keys.includes(key));                                 // 1) le texte tel quel
	if (!hits.length && text.includes('/')) {                                                 // 2) sinon un chemin
	const segs = text.split('/').map(norm);
	if (segs.length > 1 && segs.every(Boolean)) hits = all.filter((h) => matchPath(h.item, segs));
	}
	if (!hits.length) return { hits: [], ambiguous: false };
	const score = (h) => { let n = 0; for (let p = h.item.parent; p; p = p.parent) if (chain.includes(p)) n++; return n; };   // blocs partagés avec la référence
	const rank = (h) => [-score(h), h.uri.toString() === fromUri ? 0 : 1, KIND_RANK[h.item.kind]];
	const cmp = (a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
	hits.sort(cmp);
	const best = hits.filter((h) => cmp(h, hits[0]) === 0);                                  // ex æquo : on ne choisit pas en silence
	return { hits: best, ambiguous: best.length > 1 };
}

// ---------------------------------------------------------------------------------------------
// Références vers des fichiers : un # qui ne désigne aucun titre mais un fichier existant (image, autre cours, PDF…)
// devient un lien vers ce fichier. exists(p) -> bool et byName (nom en minuscules -> chemins) sont fournis par l'appelant.
const FILE_EXT = /\.([\p{L}\p{N}]{1,8})$/u;
const KNOWN_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'pdf', 'doc', 'docx', 'odt', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'zip', 'txt', 'md', 'csv', 'json', 'sql', 'note', 'cours']);
const EXTERNAL_EXT = new Set(['pdf', 'doc', 'docx', 'odt', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'zip']);   // ouverts avec l'application par défaut
const extOf = (text) => { const m = FILE_EXT.exec(text); return m ? m[1].toLowerCase() : ''; };
const looksLikeFile = (text) => KNOWN_EXT.has(extOf(text));
const relRef = (fromDir, file) => path.relative(fromDir, file).split(path.sep).join('/');
const sameFile = (a, b) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

// 1) à côté du fichier courant, 2) à la racine de l'espace de travail, 3) par son seul nom (s'il est unique)
function resolveFile(text, baseDir, roots, byName, exists) {
	if (!looksLikeFile(text)) return { files: [], ambiguous: false };
	if (path.isAbsolute(text)) return { files: exists(text) ? [path.normalize(text)] : [], ambiguous: false };
	for (const root of [baseDir, ...roots]) {
		const p = path.resolve(root, text);
		if (exists(p)) return { files: [p], ambiguous: false };
	}
	if (/[\\/]/.test(text)) return { files: [], ambiguous: false };          // un chemin précis : pas de recherche par le nom
	const found = (byName.get(text.toLowerCase()) || []).filter(exists);
	return { files: found, ambiguous: found.length > 1 };                    // plusieurs fichiers de même nom : on ne choisit pas en silence
}

// la forme la plus courte qui retombe sur ce fichier : son nom seul, sinon son chemin relatif
function fileRef(p, baseDir, roots, byName, exists) {
	const back = (cand) => { const r = resolveFile(cand, baseDir, roots, byName, exists); return !r.ambiguous && r.files.length === 1 && sameFile(r.files[0], p); };
	const name = path.basename(p), rel = relRef(baseDir, p);
	return back(name) ? name : rel;
}

// lanceurs du système, à essayer dans l'ordre, pour ouvrir un fichier avec son application par défaut (comme un double-clic).
// On donne toujours le CHEMIN du fichier, jamais une adresse file:/// : Windows décode mal les accents d'une telle adresse (« introuvable (0x2) »).
// Windows : 1) « cmd /c start » (méthode éprouvée, chemin entre guillemets, sans le découper), 2) PowerShell « Invoke-Item »
// (le chemin passe par une variable d'environnement). Un % dans le nom serait interprété par cmd : on passe directement à PowerShell.
function openersFor(platform, p) {
	if (platform === 'win32') {
		const list = [];
		if (!p.includes('%')) list.push({ name: 'cmd start', cmd: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '""', `"${p}"`], opts: { windowsVerbatimArguments: true } });
		list.push({ name: 'PowerShell', cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:NOTELANG_FILE'], env: { NOTELANG_FILE: p }, opts: {} });
		return list;
	}
	if (platform === 'darwin') return [{ name: 'open', cmd: 'open', args: [p], opts: {} }];
	return [{ name: 'xdg-open', cmd: 'xdg-open', args: [p], opts: { detached: true, stdio: 'ignore' } }];     // xdg-open bloquerait sinon
}

function buildTree(items) {
	const roots = [], stack = [];
	for (const it of items) {
	const node = { it, children: [] };
	while (stack.length && stack[stack.length - 1].it.indent >= it.indent) stack.pop();
	(stack.length ? stack[stack.length - 1].children : roots).push(node);
	stack.push(node);
	}
	return roots;
}

/* ======================================================================
	VS CODE : avertissements, aller à la définition (#), plan du fichier, recherche
	====================================================================== */

const baseNameOf = (document) => path.parse(document.fileName).name;
// ---------------------------------------------------------------------------------------------
// Survol des symboles : la description d'un symbole de la notation quand la souris passe dessus.
// Mêmes règles que la grammaire : rien entre guillemets, dans un commentaire ou dans un bloc plat ; un « - » collé à un mot n'est pas une info.
const SYMBOL_DESC = {
	block:     ['bloc titre', 'Tout le texte d\'un fichier se trouve dans un bloc « nomDuFichier.suite { … } ».'],
	section:   ['titre de section', '`[ n : titre ]( … )`'],
	titlesep:  ['séparateur du titre', 'Sépare le numéro du titre : `[ 1 : Introduction ]`.'],
	list:      ['liste', '`< titre >( … )`'],
	close:     ['fin de section ou de liste', 'Referme le `[ ]( … )` ou le `< >( … )` ouvert.'],
	info:      ['info', ''],
	numbered:  ['liste numérotée', '`1 - texte`, `2 - texte`…'],
	term:      ['vocabulaire / entité', 'Terme déclaré ; on y renvoie ailleurs avec `@`.'],
	def:       ['définition', ''],
	detail:    ['détail', 'Précision sur ce qui précède.'],
	example:   ['exemple', ''],
	notice:    ['remarque', ''],
	source:    ['source / lien', 'Vers un titre, une liste ou un fichier : Ctrl+clic pour y aller.'],
	mention:   ['mention d\'entité', 'Renvoie à un terme déclaré avec `+`.'],
	context:   ['contexte / sous-titre', ''],
	unreliable:['info non fiable', 'À vérifier.'],
	uncertain: ['incertain', 'Jusqu\'au symbole suivant, ou seulement le groupe `"…"` ou `( … )` collé au symbole.'],
	important: ['important', 'Jusqu\'au symbole suivant, ou seulement le groupe `"…"` ou `( … )` collé au symbole.'],
	required:  ['obligatoire', 'Jusqu\'au symbole suivant, ou seulement le groupe `"…"` ou `( … )` collé au symbole.'],
	exception: ['exception', 'Jusqu\'au symbole suivant, ou seulement le groupe `"…"` ou `( … )` collé au symbole.'],
	done:      ['statut : terminé', ''],
	started:   ['statut : commencé', ''],
	continuous:['statut : en continu', 'Tâche à faire régulièrement.'],
	new:       ['statut : nouveauté', ''],
	canceled:  ['statut : annulé', ''],
	dev:       ['développement', 'Les lignes en retrait en dessous développent cet élément.'],
	back:      ['retour', 'Referme l\'élément en cours et reprend le précédent.'],
	etc:       ['etc.', ''],
	more:      ['à compléter', ''],
	link:      ['liaison', 'Relie deux parties d\'une phrase (un tiret « – » à l\'export).'],
	ignored:   ['ignoré', 'L\'élément qui suit est ignoré (barré à l\'export).'],
	flat:      ['format plat', 'Le texte entre `/.` et `./` est recopié tel quel (tableaux, code).'],
};
const TWO = [['...', 'more'], ['..', 'etc'], ['~~', 'unreliable'], ['=>', 'done'], [':>', 'new'], ['/>', 'canceled'], ['>>', 'continuous'], ['->', 'dev'], ['+>', 'back']];
const ONE = { '>': 'started', '+': 'term', ':': 'def', ';': 'detail', '*': 'example', '&': 'notice', '#': 'source', '@': 'mention', '§': 'context', '~': 'uncertain', '°': 'important', '^': 'required', '!': 'exception' };
const IGNORABLE = /^(\|\||->|-|\+(?!>)|:(?!>)|=>|>>|>|:>|\/>|[*&;#@§!~])/;

// symboles d'une ligne : masked = ligne masquée (blocs plats, /* */ remplacés par des espaces), raw = ligne d'origine
// -> [{ start, end, key, inner }]   inner : pour « | », la description de l'élément ignoré
function listSymbols(masked, raw) {
	const out = [], m = masked, lead = m.length - m.trimStart().length, body = m.trim();
	const push = (start, len, key, inner) => out.push({ start, end: start + len, key, inner });
	// lignes de structure
	if (lead === 0 && /^[^\W\d][\w.-]*\s*\{\s*$/u.test(body)) { push(m.indexOf('{'), 1, 'block'); return out; }
	if (body === '{' || (lead === 0 && body === '}')) { push(lead, 1, 'block'); return out; }
	if (body === ')' || body === '}') { push(lead, 1, 'close'); return out; }
	let s;
	if ((s = /^\[[^\]]*\]\s*[({]$/.exec(body))) {
		push(lead, 1, 'section'); push(lead + body.indexOf(']'), 1, 'section');
		const c = body.indexOf(':'); if (c > 0 && c < body.indexOf(']')) push(lead + c, 1, 'titlesep');
		return out;
	}
	if ((s = /^<[^>]*>\s*[({]$/.exec(body))) { push(lead, 1, 'list'); push(lead + body.lastIndexOf('>'), 1, 'list'); return out; }
	for (let i = 0; i < m.length;) {
		const c = m[i];
		if (c === '"') { const j = m.indexOf('"', i + 1); i = j < 0 ? m.length : j + 1; continue; }
		if (m.startsWith('//', i)) break;
		if (c === ' ' && raw && (raw.startsWith('/.', i) || raw.startsWith('./', i))) { push(i, 2, 'flat'); i += 2; continue; }
		const two = TWO.find(([sym]) => m.startsWith(sym, i));
		if (two) { push(i, two[0].length, two[1]); i += two[0].length; continue; }
		if (c === '|') {
			const x = IGNORABLE.exec(m.slice(i + 1));
			if (x) {
				const sym = x[1], k = sym === '||' ? null : (TWO.find(([y]) => y === sym) || [null, sym === '-' ? 'info' : ONE[sym]])[1];
				push(i, 1 + sym.length, 'ignored', k); i += 1 + sym.length; continue;
			}
			i++; continue;
		}
		if (c === '-') {
			if (i === 0 || /[\s!°^~]/.test(m[i - 1])) push(i, 1, /^\d+$/.test(m.slice(0, i).trim()) ? 'numbered' : 'info');
			i++; continue;
		}
		if (c === '_') { if (/\s/.test(m[i - 1] || '') && /\s/.test(m[i + 1] || '')) push(i, 1, 'link'); i++; continue; }
		if (ONE[c]) { push(i, 1, ONE[c]); i++; continue; }
		i++;
	}
	return out;
}

// le symbole sous la souris (ch = position dans la ligne), ou null
function symbolAt(masked, raw, ch) {
	const list = listSymbols(masked, raw);
	return list.find((x) => ch >= x.start && ch < x.end) || list.find((x) => ch === x.end && x.end === x.start + 1) || null;
}

const linesOf = (text) => maskBlocks(text.replace(/\r/g, '').split('\n'));
const SEL = { language: 'note' };
const KINDS = () => ({ title: vscode.SymbolKind.Namespace, section: vscode.SymbolKind.Module, group: vscode.SymbolKind.Object });

let collection;
let isReady = false;
let ready = Promise.resolve();
const index = new Map();                         // uri.toString() -> { uri, items }

// index des fichiers qu'un # peut viser : nom en minuscules -> chemins absolus
const ATTACH_GLOB = `**/*.{${[...KNOWN_EXT].join(',')}}`;
let attach = new Map();
let attachReady = false;
const attachKey = (p) => path.basename(p).toLowerCase();
function attachAdd(p) { const l = attach.get(attachKey(p)) || []; if (!l.includes(p)) { l.push(p); attach.set(attachKey(p), l); } }
function attachDrop(p) { const l = (attach.get(attachKey(p)) || []).filter((x) => x !== p); if (l.length) attach.set(attachKey(p), l); else attach.delete(attachKey(p)); }
async function buildAttach() {
	attach = new Map();
	for (const u of await vscode.workspace.findFiles(ATTACH_GLOB, '**/{node_modules,.git}/**', 5000)) attachAdd(u.fsPath);
	attachReady = true;
}
const wsRoots = () => (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
const fileExists = (p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } };
const commandUri = (name, p) => `command:${name}?${encodeURIComponent(JSON.stringify([p]))}`;
const openExternalUri = (p) => commandUri('noteLang.openExternal', p);

// Windows : chemin court 8.3 d'un fichier (ASCII), ou null s'il n'existe pas ou si le nom contient un %.
// Sert à passer par VS Code (qui peut passer au premier plan) sans accent dans l'adresse envoyée à Windows.
const isAscii = (s) => /^[\x20-\x7E]*$/.test(s);
function shortPath(p) {
	return new Promise((resolve) => {
		if (p.includes('%')) return resolve(null);
		let out = '', done = false;
		const end = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
		const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* déjà terminé */ } end(null); }, 4000);
		let child;
		try {
			child = childProcess.spawn('cmd.exe', ['/d', '/s', '/c', 'for', '%I', 'in', `("${p}")`, 'do', '@echo', '%~sI'], { windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
			child.stdout.on('data', (d) => { out += d; });
			child.on('error', () => end(null));
			child.on('exit', () => { const s = out.split(/\r?\n/)[0].trim(); end(s && isAscii(s) && fileExists(s) ? s : null); });
		} catch (e) { end(null); }
	});
}

function reindex(uri, text) { const lines = linesOf(text); index.set(uri.toString(), { uri, items: parseStructure(lines), ents: parseEntities(lines) }); }

async function buildIndex() {
	const files = await vscode.workspace.findFiles('**/*.{note,cours}', '**/node_modules/**');
	for (const uri of files) {
	const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
	const text = open ? open.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
	reindex(uri, text);
	}
	vscode.workspace.textDocuments.filter((d) => d.languageId === 'note').forEach((d) => reindex(d.uri, d.getText()));
}

// références # du document, chacune avec sa résolution (le document est réindexé avec son texte actuel)
function analyse(document) {
	const lines = linesOf(document.getText());
	const items = parseStructure(lines);
	index.set(document.uri.toString(), { uri: document.uri, items, ents: parseEntities(lines) });
	const from = document.uri.toString();
	const baseDir = path.dirname(document.uri.fsPath), roots = wsRoots();
	return extractRefs(lines).map((r) => {
		const res = resolveRef(index, r.text, from, chainAt(items, r.line));
		return { r, res, file: res.hits.length ? null : resolveFile(r.text, baseDir, roots, attach, fileExists) };   // un titre l'emporte sur un fichier
	});
}

const where = (h) => `${path.basename(h.uri.fsPath)} l.${h.item.line + 1}`;

function refreshDiagnostics(document) {
	if (!collection || document.languageId !== 'note' || document.isUntitled) return;
	const lines = [];
	for (let i = 0; i < document.lineCount; i++) lines.push(document.lineAt(i).text);
	const masked = maskBlocks(lines);
	const mk = (line, start, end, message, severity = vscode.DiagnosticSeverity.Warning) => {
	const d = new vscode.Diagnostic(new vscode.Range(line, start, line, end), message, severity);
	d.source = 'note-lang';
	return d;
	};
	const diags = checkTitles(masked, baseNameOf(document)).map((p) => mk(p.line, p.start, p.end, p.message));
	checkOutsideBlocks(lines, masked, baseNameOf(document)).forEach((p) => diags.push(mk(p.line, p.start, p.end, p.message, vscode.DiagnosticSeverity.Error)));
	if (isReady) {
	for (const { r, res, file } of analyse(document)) {
		if (file && looksLikeFile(r.text)) {                                  // une référence qui ressemble à un fichier
			const dir = path.dirname(document.uri.fsPath);
			if (file.ambiguous) { diags.push(mk(r.line, r.start, r.end, `Plusieurs fichiers portent ce nom (${file.files.slice(0, 3).map((f) => relRef(dir, f)).join(', ')}${file.files.length > 3 ? ', …' : ''}). Précise un chemin.`)); continue; }
			if (!file.files.length && attachReady) { diags.push(mk(r.line, r.start, r.end, `Fichier introuvable : « ${r.text} » (cherché à côté de ce fichier, à la racine de l'espace de travail, puis par son nom).`)); continue; }
		}
		if (!res.ambiguous) continue;
		const paths = res.hits.map((h) => pathOf(h.item));
		const message = new Set(paths).size === paths.length
		? `Référence ambiguë : ${res.hits.length} cibles. Précise avec un chemin, par exemple « ${paths[0]} » ou « ${paths[1]} ».`
		: `Référence ambiguë : ${res.hits.length} cibles ont exactement le même chemin (${res.hits.map(where).join(', ')}). Renomme l'une d'elles.`;
		diags.push(mk(r.line, r.start, r.end, message));
	}
	}
	collection.set(document.uri, diags);
}
const refreshAll = () => vscode.workspace.textDocuments.forEach(refreshDiagnostics);

const whereE = (t) => `${path.basename(t.uri.fsPath)}:${t.line + 1}`;
function entityAt(document, position) {
	const { decls, mentions } = parseEntities(linesOf(document.getText()));
	return [...decls, ...mentions].find((e) => e.line === position.line && position.character >= e.hit && position.character <= e.end) || null;
}
function entityTargets(key) {
	const decls = [], mentions = [];
	for (const e of index.values()) {
	if (!e.ents) continue;
	e.ents.decls.forEach((d) => d.key === key && decls.push({ ...d, uri: e.uri }));
	e.ents.mentions.forEach((m) => m.key === key && mentions.push({ ...m, uri: e.uri }));
	}
	const byPlace = (a, b) => (a.uri.fsPath === b.uri.fsPath ? a.line - b.line : a.uri.fsPath < b.uri.fsPath ? -1 : 1);
	return { decls: decls.sort(byPlace), mentions: mentions.sort(byPlace) };
}
// Ctrl+clic sur une entité : où aller ?
//  - sur un « + » : comme avant (les déclarations ; VS Code propose les références quand il n'y a que lui-même)
//  - sur un « @ » : les « + » de ce nom s'il y en a (un seul : on y va directement), sinon les AUTRES « @ » de ce nom ; jamais lui-même
// sameAs(t) : vrai si t est l'entité sous le curseur
function pickEntityTargets(isDecl, decls, mentions, sameAs) {
	if (isDecl) return mentions.length ? decls : [];             // une déclaration que personne ne mentionne : on ne réagit pas
	if (decls.length) return decls;
	return mentions.filter((m) => !sameAs(m));
}
const entityRange = (t) => new vscode.Range(t.line, t.start, t.line, t.end);
const originRange = (t) => new vscode.Range(t.line, t.hit, t.line, t.end);

// toutes les façons de choisir k indices parmi 0..n-1, dans l'ordre (la racine d'abord)
function subsets(n, k, from = 0) {
	if (k === 0) return [[]];
	const out = [];
	for (let i = from; i <= n - k; i++) for (const rest of subsets(n, k - 1, i + 1)) out.push([i, ...rest]);
	return out;
}

// propositions pour « # » : chaque cible est insérée sous la forme la plus courte qui retombe bien sur elle
function refCompletions(document, position, ctx) {
	if (!ctx) return undefined;
	reindex(document.uri, document.getText());
	const fromUri = document.uri.toString();
	const chain = chainAt(index.get(fromUri).items, position.line);
	const range = new vscode.Range(position.line, ctx.start, position.line, position.character);
	const kinds = { title: vscode.CompletionItemKind.Module, section: vscode.CompletionItemKind.Folder, group: vscode.CompletionItemKind.Struct };
	const label = { title: 'titre', section: '[ ]', group: '< >' };
	const items = [];
	for (const e of index.values()) {
	for (const it of e.items) {
		const names = []; for (let x = it; x; x = x.parent) names.unshift(x.name);
		if (names.some((n) => n.includes(',') || n.includes('/'))) continue;                  // une virgule ou un / casserait la référence
		let ref = names.join('/');                                                            // à défaut : le chemin complet
		const leaf = names[names.length - 1], anc = names.slice(0, -1);
		search: for (let k = 0; k <= anc.length; k++) {                                       // le plus court d'abord ; on peut sauter des niveaux
		for (const pick of subsets(anc.length, k)) {                                        // à longueur égale : en partant du titre (racine)
			const cand = [...pick.map((i) => anc[i]), leaf].join('/');
			const res = resolveRef(index, cand, fromUri, chain);
			if (!res.ambiguous && res.hits.length === 1 && res.hits[0].item === it) { ref = cand; break search; }
		}
		}
		const needQuotes = !ctx.quoted && findEnd(ref, 0) !== ref.length;                      // le : ; * … fermeraient le bloc #
		const ci = new vscode.CompletionItem(it.name, kinds[it.kind]);
		ci.detail = `${label[it.kind]} · ${path.basename(e.uri.fsPath)}:${it.line + 1}` + (it.parent ? ` · ${pathOf(it.parent)}` : '');
		let shared = 0; for (let p = it.parent; p; p = p.parent) if (chain.includes(p)) shared++;
		ci.sortText = String(9 - Math.min(shared, 9)) + (e.uri.toString() === fromUri ? '0' : '1') + path.basename(e.uri.fsPath) + String(it.line).padStart(6, '0');
		ci.filterText = names.join('/');
		ci.range = range;
		ci.insertText = (ctx.afterHash && !ctx.quoted ? ' ' : '') + (needQuotes ? `"${ref}"` : ref);
		items.push(ci);
	}
	}
	const baseDir = path.dirname(document.uri.fsPath), roots = wsRoots();
	for (const list of attach.values()) {
		for (const p of list) {
			if (sameFile(p, document.uri.fsPath)) continue;
			const ref = fileRef(p, baseDir, roots, attach, fileExists);
			if (ref.includes(',')) continue;                                                       // une virgule casserait la référence
			const needQuotes = !ctx.quoted && findEnd(ref, 0) !== ref.length;                        // espace + tiret, + : … fermeraient le bloc #
			const ci = new vscode.CompletionItem(path.basename(p), vscode.CompletionItemKind.File);
			ci.detail = `fichier · ${relRef(baseDir, p)}`;
			ci.sortText = 'z' + path.basename(p).toLowerCase();                                       // après les titres
			ci.filterText = relRef(baseDir, p);
			ci.range = range;
			ci.insertText = (ctx.afterHash && !ctx.quoted ? ' ' : '') + (needQuotes ? `"${ref}"` : ref);
			items.push(ci);
		}
	}
	return items;
}

function toSymbols(roots) {
	const kinds = KINDS();
	return roots.map(({ it, children }) => {
	const s = new vscode.DocumentSymbol(it.name, it.kind === 'title' ? 'titre' : it.kind === 'section' ? '[ ]' : '< >', kinds[it.kind],
		new vscode.Range(it.line, 0, it.endLine, 0), new vscode.Range(it.line, it.start, it.line, it.end));
	s.children = toSymbols(children);
	return s;
	});
}

/* ======================================================================
	Commande existante : générer une classe + constructeur (inchangée)
	====================================================================== */

function parseAttributeLine(line) {
	const tokens = line.trim().split(/\s+/).filter(Boolean);
	if (tokens.length < 2) return null;
	const varName = tokens[tokens.length - 1];
	const type = tokens[tokens.length - 2];
	const modifiers = tokens.slice(0, tokens.length - 2).join(' ') || 'private';
	return { modifiers, type, varName };
}
function generateClass(className, attributes) {
	const fieldLines = attributes.map((a) => `\t${a.modifiers} ${a.type} ${a.varName};`);
	const params = attributes.map((a) => `${a.type} ${a.varName}`).join(', ');
	const assignments = attributes.map((a) => `\t\tthis.${a.varName} = ${a.varName};`);
	return [`public class ${className}`, '{', ...fieldLines, '', `\tpublic ${className}(${params})`, '\t{', ...assignments, '\t}', '}'].join('\n');
}

// survol d'une référence qui désigne un fichier : son chemin, et pour les PDF/Office un lien « ouvrir avec l'application par défaut »
function fileHover(document, position) {
	const f = analyse(document).find(({ r }) => r.line === position.line && position.character >= r.start && position.character <= r.end);
	if (!f || !f.file || f.file.ambiguous || !f.file.files.length) return undefined;
	const p = f.file.files[0];
	const md = new vscode.MarkdownString();
	md.isTrusted = { enabledCommands: ['noteLang.openExternal', 'noteLang.reveal'] };
	md.appendText(`${path.basename(p)} — ${relRef(path.dirname(document.uri.fsPath), p)}\n\n`);
	if (EXTERNAL_EXT.has(extOf(p))) md.appendMarkdown(`[Ouvrir avec l'application par défaut](${openExternalUri(p)}) · [Afficher dans l'explorateur](${commandUri('noteLang.reveal', p)})`);
	else md.appendText('Ctrl+clic pour ouvrir');
	return new vscode.Hover(md, new vscode.Range(f.r.line, f.r.start, f.r.line, f.r.end));
}

// ---------------------------------------------------------------------------------------------
// Export en Markdown ou en PDF, à côté du fichier source (nom.cours -> nom.md ou nom.pdf).
// La lecture de la notation est dans export.js ; ici on fournit ce qui touche au disque : fichiers référencés par un #, images.
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);
let pdfLib = null;

// une image n'est lue que si elle est dans le dossier du fichier ou dans l'espace de travail, qu'elle est en PNG ou JPEG et reste raisonnable
function readImageData(p, allowedRoots) {
	const ext = extOf(p);
	if (ext !== 'png' && ext !== 'jpg' && ext !== 'jpeg') return null;
	const inside = allowedRoots.some((r) => { const rel = path.relative(r, p); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); });
	if (!inside) return null;
	try {
		if (fs.statSync(p).size > 15 * 1024 * 1024) return null;
		return `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${fs.readFileSync(p).toString('base64')}`;
	} catch (e) { return null; }
}

async function noteDocumentFor(arg) {
	if (arg && arg.scheme === 'file') return vscode.workspace.openTextDocument(arg);          // clic droit : l'éditeur ou l'explorateur donne le fichier
	const ed = vscode.window.activeTextEditor;
	return ed && ed.document.languageId === 'note' ? ed.document : null;
}

async function exportNote(kind, arg) {
	const doc = await noteDocumentFor(arg);
	if (!doc || doc.isUntitled) { vscode.window.showWarningMessage("Ouvre et enregistre un fichier .note ou .cours pour l'exporter."); return; }
	const file = doc.uri.fsPath, dir = path.dirname(file), base = path.basename(file).replace(/\.[^.]+$/, '');
	const out = path.join(dir, base + (kind === 'pdf' ? '.pdf' : '.md')), roots = wsRoots();
	const ctx = {
		resolveFile: (ref) => { const r = resolveFile(ref, dir, roots, attach, fileExists); return r.files.length === 1 && !r.ambiguous ? { path: r.files[0], isImage: IMAGE_EXT.has(extOf(r.files[0])) } : null; },
		relPath: (p) => relRef(dir, p),
		fileUrl: (p) => vscode.Uri.file(p).toString(),
		readImage: (p) => readImageData(p, [dir, ...roots]),
	};
	try {
		const model = EXPORT.parseNotes(doc.getText(), base);
		if (!model.blocks.some((b) => b.children.length)) { vscode.window.showWarningMessage('Rien à exporter : le fichier est vide.'); return; }
		if (fileExists(out)) {
			const ok = await vscode.window.showWarningMessage(`« ${path.basename(out)} » existe déjà : le remplacer ?`, { modal: true }, 'Remplacer');
			if (ok !== 'Remplacer') return;
		}
		if (kind === 'pdf') {
			pdfLib = pdfLib || require('./pdf.js').loadPdf(__dirname);
			ctx.hasGlyph = pdfLib.hasGlyph;
			const buf = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Note Lang : création du PDF…' }, () => pdfLib.pdfmake.createPdf(EXPORT.toPdfDoc(model, ctx)).getBuffer());
			fs.writeFileSync(out, buf);
		} else fs.writeFileSync(out, EXPORT.toMarkdown(model, ctx), 'utf8');
		const choice = await vscode.window.showInformationMessage(`Exporté : ${path.basename(out)}`, 'Ouvrir');
		if (choice === 'Ouvrir') { if (kind === 'pdf') vscode.commands.executeCommand('noteLang.openExternal', out); else vscode.window.showTextDocument(vscode.Uri.file(out)); }
	} catch (e) { vscode.window.showErrorMessage(`Export impossible : ${e.message}`); }
}

// ---------------------------------------------------------------------------------------------
// Couleurs : réglage « noteLang.colors » = « theme » (celles du thème de VS Code) ou « fixed » (la palette de Note Lang, la même avec tous les thèmes).
// Une extension ne peut pas changer un thème : en mode « fixed », elle écrit ses règles dans editor.tokenColorCustomizations (réglages utilisateur).
// Ses règles portent un nom qui commence par COLOR_TAG : elles sont retirées en repassant à « theme », sans toucher aux règles de l'utilisateur.
// Elles ne visent que des scopes en « .note » : aucun autre langage n'est touché.
const COLOR_TAG = 'Note Lang · ';
const FIXED_COLORS = [
	{"name": "Note Lang · Titre de bloc (fichier)", "scope": "markup.inserted.title.note", "settings": {"foreground": "#7d74dc", "fontStyle": "bold"}},
	{"name": "Note Lang · Titre de section [ ]", "scope": "entity.name.section.note", "settings": {"foreground": "#7d74dc", "fontStyle": ""}},
	{"name": "Note Lang · Étiquette d'un titre (I, 1, A)", "scope": "markup.heading.note", "settings": {"foreground": "#7d74dc", "fontStyle": "bold"}},
	{"name": "Note Lang · Crochets, chevrons, points de titre", "scope": "keyword.symbol.begin.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Crochet fermant", "scope": "keyword.symbol.end.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Point d'un titre", "scope": "keyword.symbol.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Deux-points (opérateur)", "scope": "keyword.operator.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Symbole égal", "scope": "keyword.operator.equality.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Définition et titre < >", "scope": "entity.name.type.note", "settings": {"foreground": "#248f81", "fontStyle": ""}},
	{"name": "Note Lang · Marqueur - et +", "scope": "keyword.control.info.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Texte d'une info (-)", "scope": "entity.other.attribute-name.info.note", "settings": {"foreground": "#5082d3", "fontStyle": ""}},
	{"name": "Note Lang · Terme de vocabulaire (+)", "scope": "invalid.note", "settings": {"foreground": "#2b8bab", "fontStyle": ""}},
	{"name": "Note Lang · Marqueur ;", "scope": "keyword.control.detail.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Texte d'un détail (;)", "scope": "storage.modifier.detail.note", "settings": {"foreground": "#a168d9", "fontStyle": ""}},
	{"name": "Note Lang · Exemple (*)", "scope": "keyword.other.unit.example.note", "settings": {"foreground": "#259340", "fontStyle": ""}},
	{"name": "Note Lang · Remarque (&)", "scope": "support.function.notice.note", "settings": {"foreground": "#b86e2e", "fontStyle": ""}},
	{"name": "Note Lang · Source (#)", "scope": "entity.name.function.note", "settings": {"foreground": "#978026", "fontStyle": ""}},
	{"name": "Note Lang · Contexte (§) et nouveauté (:>)", "scope": "markup.bold.note", "settings": {"foreground": "#d043d0", "fontStyle": "bold"}},
	{"name": "Note Lang · Info non fiable (~~)", "scope": "invalid.deprecated.unreliable.note", "settings": {"foreground": "#d35b50", "fontStyle": "italic"}},
	{"name": "Note Lang · Incertain (~)", "scope": "constant.character.escape.note", "settings": {"foreground": "#d45489", "fontStyle": ""}},
	{"name": "Note Lang · Symbole ° (important)", "scope": "header.important.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Symbole ^ (obligatoire)", "scope": "header.exeption.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Symbole ! (exception)", "scope": "markup.bold.exeption.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Texte important", "scope": "strong.important.note", "settings": {"fontStyle": "bold"}},
	{"name": "Note Lang · Texte obligatoire", "scope": "markup.underline.exeption.note", "settings": {"fontStyle": "underline"}},
	{"name": "Note Lang · Texte en exception", "scope": "emphasis.exeption.note", "settings": {"fontStyle": "italic"}},
	{"name": "Note Lang · Élément ignoré", "scope": "emphasis.lost.note", "settings": {"foreground": "#828282", "fontStyle": "italic"}},
	{"name": "Note Lang · Marqueurs | et /. ./", "scope": "constant.regexp.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Terminé (=>)", "scope": "markup.inserted.note", "settings": {"foreground": "#499325", "fontStyle": ""}},
	{"name": "Note Lang · Commencé (>)", "scope": "markup.changed.started.note", "settings": {"foreground": "#718b23", "fontStyle": ""}},
	{"name": "Note Lang · Annulé (/>)", "scope": "constant.character.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Mention (@)", "scope": "entity.name.tag.status.note", "settings": {"foreground": "#2b8bab", "fontStyle": ""}},
	{"name": "Note Lang · Ponctuation (, ( ) _ +>)", "scope": "markup.inline.raw.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Virgule isolée", "scope": "string.interpolated.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Développement et référence (->)", "scope": "keyword.control.reference.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Etc (..)", "scope": "keyword.control.note", "settings": {"foreground": "#828282", "fontStyle": ""}},
	{"name": "Note Lang · Nombre entier", "scope": "constant.numeric.integer.note", "settings": {"foreground": "#718b23", "fontStyle": ""}},
	{"name": "Note Lang · Nombre décimal", "scope": "constant.numeric.float.note", "settings": {"foreground": "#718b23", "fontStyle": ""}},
	{"name": "Note Lang · Texte entre guillemets", "scope": "string.quoted.double.note", "settings": {"foreground": "#978026", "fontStyle": ""}},
	{"name": "Note Lang · Statut en continu (>>)", "scope": "constant.continuous.note", "settings": {"foreground": "#718b23"}},
	{"name": "Note Lang · Commentaire //", "scope": "comment.line.double-slash.note", "settings": {"foreground": "#828282", "fontStyle": "italic"}},
	{"name": "Note Lang · Commentaire /* */", "scope": "comment.block.note", "settings": {"foreground": "#828282", "fontStyle": "italic"}},
	{"name": "Note Lang · Format plat /. ./", "scope": "meta.preprocessor.string.note", "settings": {"foreground": "#828282", "fontStyle": ""}}
];
const isOurRule = (r) => r && typeof r.name === 'string' && r.name.startsWith(COLOR_TAG);

// nouvelle valeur de editor.tokenColorCustomizations (null = rien à changer, undefined = retirer le réglage)
function colorSettingsFor(mode, current) {
	const cur = current && typeof current === 'object' ? current : {};
	const rules = Array.isArray(cur.textMateRules) ? cur.textMateRules : [];
	const mine = rules.filter((r) => !isOurRule(r));
	const next = mode === 'fixed' ? [...FIXED_COLORS, ...mine] : mine;      // les règles de l'utilisateur viennent après : elles l'emportent
	if (JSON.stringify(next) === JSON.stringify(rules)) return null;
	const value = { ...cur };
	if (next.length) value.textMateRules = next; else delete value.textMateRules;
	return Object.keys(value).length ? value : undefined;
}

async function applyColors() {
	const mode = vscode.workspace.getConfiguration('noteLang').get('colors', 'theme');
	const editor = vscode.workspace.getConfiguration('editor');
	const info = editor.inspect('tokenColorCustomizations');
	const value = colorSettingsFor(mode, info ? info.globalValue : undefined);
	if (value === null) return;
	try { await editor.update('tokenColorCustomizations', value, vscode.ConfigurationTarget.Global); }
	catch (e) { vscode.window.showWarningMessage(`Note Lang : impossible de changer les couleurs (${e.message}).`); }
}

// ---------------------------------------------------------------------------------------------
// Snippets de section [ ]( ) et de liste < >( ) : proposés par l'extension plutôt que par le fichier de snippets.
// À la frappe de « [ », VS Code ajoute aussitôt « ] » (fermeture automatique) ; un snippet ordinaire ne remplace que ce qui a été tapé
// et le « ] » restait à la fin : « )] ». Ici, le texte remplacé va jusqu'à ce caractère ajouté.
const BLOCK_SNIPPETS = [
	// name et description : ceux du fichier de snippets, affichés de la même façon (nom à droite, description et aperçu à côté)
	{ label: '[titre]()',     open: '[', body: '[ ${1:Titre} ](\n\t$0\n)',           name: 'Section block',              description: 'Bloc de structure [ Titre ]( ... ) (Note Lang)' },
	{ label: '[n : titre]()', open: '[', body: '[ ${1:1} : ${2:Titre} ](\n\t$0\n)', name: 'Section block (numbered)',   description: 'Bloc de structure (numéroté) [ n : Titre ]( ... ) (Note Lang)' },
	{ label: '<titre>()',     open: '<', body: '< ${1:Titre} >(\n\t$0\n)',           name: 'Liste block',                description: "Bloc de liste d'informations < Titre >( ... ) (Note Lang)" },
	{ label: '<n : titre>()', open: '<', body: '< ${1:1} : ${2:Titre} >(\n\t$0\n)', name: 'Liste block (numbered)',     description: "Bloc de liste d'informations (numéroté) < n : Titre >( ... ) (Note Lang)" },
];
const CLOSER = { '[': ']', '<': '>' };

// before / after : texte de la ligne avant et après le curseur -> { start, end, open } ou null
// start = colonne du [ ou < ; end = nombre de caractères à remplacer après le curseur (1 si c'est le ] ou > ajouté automatiquement)
function blockSnippetContext(before, after) {
	const m = /^(\s*)([[<])([^\]>(){}"]*)$/.exec(before);        // un [ ou < en début de ligne, et rien qui ferme encore
	if (!m) return null;
	const open = m[2], closer = CLOSER[open];
	const tail = after.startsWith(closer) && after.slice(1).trim() === '' ? 1 : 0;
	if (!tail && after.trim() !== '') return null;                 // autre chose après le curseur : on ne propose rien
	return { start: m[1].length, end: tail, open };
}

function activate(context) {
	const sub = (d) => context.subscriptions.push(d);

	collection = vscode.languages.createDiagnosticCollection('note-lang');
	sub(collection);
	vscode.workspace.textDocuments.forEach(refreshDiagnostics);

	// index des titres, sections et groupes de tout l'espace de travail
	ready = buildIndex().then(() => { isReady = true; refreshAll(); });
	sub(vscode.workspace.onDidOpenTextDocument((d) => { if (d.languageId === 'note') reindex(d.uri, d.getText()); refreshAll(); }));
	sub(vscode.workspace.onDidChangeTextDocument((e) => { if (e.document.languageId === 'note') reindex(e.document.uri, e.document.getText()); refreshAll(); }));
	sub(vscode.workspace.onDidCloseTextDocument((d) => collection.delete(d.uri)));
	const watcher = vscode.workspace.createFileSystemWatcher('**/*.{note,cours}');
	const fromDisk = async (uri) => { reindex(uri, Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')); refreshAll(); };
	sub(watcher); sub(watcher.onDidCreate(fromDisk)); sub(watcher.onDidChange(fromDisk)); sub(watcher.onDidDelete((uri) => { index.delete(uri.toString()); refreshAll(); }));

	// index des fichiers qu'un # peut viser (images, PDF, autres cours…)
	buildAttach().then(refreshAll);
	const attachWatcher = vscode.workspace.createFileSystemWatcher(ATTACH_GLOB);
	sub(attachWatcher); sub(attachWatcher.onDidCreate((u) => { attachAdd(u.fsPath); refreshAll(); })); sub(attachWatcher.onDidDelete((u) => { attachDrop(u.fsPath); refreshAll(); }));

	// Ctrl+clic / F12 sur une référence # : saute à la cible, ou ouvre un aperçu si plusieurs restent possibles
	sub(vscode.languages.registerDefinitionProvider(SEL, {
	async provideDefinition(document, position) {
		await ready;
		const found = analyse(document).find(({ r }) => r.line === position.line && position.character >= r.start && position.character <= r.end);
		if (!found) {                                                           // pas une référence # : une entité (+ ou @) ?
		const ent = entityAt(document, position);
		if (!ent) return undefined;
		const { decls, mentions } = entityTargets(ent.key);
		const origin = originRange(ent);
		const sameAs = (t) => t.line === ent.line && t.start === ent.start && t.uri.toString() === document.uri.toString();
		const targets = pickEntityTargets(decls.some(sameAs), decls, mentions, sameAs);
		if (!targets.length) return undefined;
		return targets.map((t) => ({
			originSelectionRange: origin, targetUri: t.uri,
			targetRange: new vscode.Range(t.line, 0, t.line, t.lineEnd), targetSelectionRange: entityRange(t) }));
		}
		if (!found.res.hits.length) return undefined;
		const { r, res } = found;
		return res.hits.map(({ uri, item }) => ({
		originSelectionRange: new vscode.Range(r.line, r.start, r.line, r.end),
		targetUri: uri,
		targetRange: new vscode.Range(item.line, 0, item.endLine, 0),
		targetSelectionRange: new vscode.Range(item.line, item.start, item.line, item.end),
		}));
	},
	}));

	// Ctrl+clic sur un # qui désigne un fichier : image et autres cours s'ouvrent dans VS Code, PDF/Office avec l'application par défaut
	sub(vscode.languages.registerDocumentLinkProvider(SEL, {
		async provideDocumentLinks(document) {
			await ready;
			const links = [];
			for (const { r, res, file } of analyse(document)) {
				if (res.hits.length || !file || file.ambiguous || !file.files.length) continue;
				const p = file.files[0], external = EXTERNAL_EXT.has(extOf(p));
				const link = new vscode.DocumentLink(new vscode.Range(r.line, r.start, r.line, r.end), external ? vscode.Uri.parse(openExternalUri(p)) : vscode.Uri.file(p));
				link.tooltip = external ? "Ouvrir avec l'application par défaut" : `Ouvrir ${relRef(path.dirname(document.uri.fsPath), p)}`;
				links.push(link);
			}
			return links;
		},
	}));
	// ces deux commandes sont réservées aux types de documents prévus et aux fichiers qui existent : jamais un .exe, par exemple
	const allowed = (p) => typeof p === 'string' && EXTERNAL_EXT.has(extOf(p));
	const reveal = (p) => vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(p));
	let channel;                                                                  // journal : Affichage > Sortie > « Note Lang »
	const log = (m) => { if (!channel) channel = vscode.window.createOutputChannel('Note Lang'); channel.appendLine(m); };
	sub(vscode.commands.registerCommand('noteLang.openExternal', async (p) => {
		if (!allowed(p)) return;
		if (!fileExists(p)) { vscode.window.showWarningMessage(`Fichier introuvable : ${p}`); return; }
		const platform = process.platform;
		// 1) VS Code ouvre lui-même le fichier : c'est lui qui est au premier plan, donc la fenêtre de l'application revient devant.
		//    Windows décode mal les accents d'une adresse file:/// (« introuvable (0x2) ») : on lui donne un chemin sans accent,
		//    c'est-à-dire le nom court 8.3 quand le nom en contient.
		const target = platform !== 'win32' || isAscii(p) ? p : await shortPath(p);
		if (target) {
			log(`Ouverture de ${p} par VS Code${target === p ? '' : ' via le nom court ' + target}`);
			await vscode.env.openExternal(vscode.Uri.file(target));
			return;
		}
		// 2) pas de chemin sans accent (nom court 8.3 indisponible) : lanceurs du système, qui reçoivent le chemin tel quel
		log(`Ouverture de ${p} : pas de nom court sans accent, on passe par le système`);
		const launchers = openersFor(platform, p);
		const giveUp = () => {
			log('  aucun lanceur n\'a fonctionné : le fichier est montré dans l\'explorateur');
			vscode.window.showWarningMessage(`Impossible d'ouvrir « ${path.basename(p)} » avec l'application par défaut : je l'affiche dans l'explorateur.`, 'Voir le détail').then((c) => { if (c && channel) channel.show(); });
			return reveal(p);
		};
		const run = (i) => {
			if (i >= launchers.length) return giveUp();
			const l = launchers[i]; let settled = false, stderr = '';
			const fail = (why) => {
				if (settled) return; settled = true;
				const err = stderr.replace(/\uFFFD/g, '?').trim();
				log(`  ${l.name} : échec (${why})${err ? ' — ' + err.slice(0, 300) : ''}`);
				run(i + 1);
			};
			log(`  essai : ${l.name}`);
			try {
				const child = childProcess.spawn(l.cmd, l.args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, ...l.opts, env: { ...process.env, ...(l.env || {}) } });   // jamais de shell
				if (child.stderr) child.stderr.on('data', (d) => { stderr += d; });
				child.on('error', (e) => fail(e.message));
				child.on('exit', (code, signal) => { if (code || signal) fail(code ? `code ${code}` : `signal ${signal}`); else if (!settled) { settled = true; log(`  ${l.name} : ok`); } });
				child.unref();
			} catch (e) { fail(e.message); }
		};
		run(0);
	}));
	sub(vscode.commands.registerCommand('noteLang.reveal', (p) => { if (!(allowed(p) && fileExists(p))) return; log(`Afficher dans l'explorateur : ${p}`); return reveal(p); }));
	sub(vscode.commands.registerCommand('noteLang.exportMarkdown', (arg) => exportNote('md', arg)));
	sub(vscode.commands.registerCommand('noteLang.exportPdf', (arg) => exportNote('pdf', arg)));

	// snippets de section et de liste, en remplaçant le ] ou > ajouté automatiquement
	sub(vscode.languages.registerCompletionItemProvider(SEL, {
		provideCompletionItems(document, position) {
			const text = document.lineAt(position.line).text;
			const ctx = blockSnippetContext(text.slice(0, position.character), text.slice(position.character));
			if (!ctx) return undefined;
			const range = new vscode.Range(position.line, ctx.start, position.line, position.character + ctx.end);
			return BLOCK_SNIPPETS.filter((s) => s.open === ctx.open).map((s, k) => {
				const ci = new vscode.CompletionItem({ label: s.label, description: s.name }, vscode.CompletionItemKind.Snippet);
				ci.insertText = new vscode.SnippetString(s.body);
				ci.range = range; ci.filterText = s.label; ci.detail = s.description; ci.sortText = '0' + k;
				ci.documentation = new vscode.MarkdownString().appendCodeblock(s.body.replace(/\$\{\d+:([^}]*)\}/g, '$1').replace(/\$0/g, ''), 'note');
				return ci;
			});
		},
	}, '[', '<'));

	// à la frappe d'un # : toutes les cibles (titres, [ ], < >) ; d'un @ : les entités déjà déclarées (+), puis déjà mentionnées
	sub(vscode.languages.registerCompletionItemProvider(SEL, {
	async provideCompletionItems(document, position) {
		await ready;
		const before = document.lineAt(position.line).text.slice(0, position.character);
		const ctx = mentionContext(before);
		if (!ctx) return refCompletions(document, position, refContext(before));
		reindex(document.uri, document.getText());
		const declared = new Map(), mentioned = new Map();
		for (const e of index.values()) {
		if (!e.ents) continue;
		const here = e.uri.toString() === document.uri.toString();
		for (const d of e.ents.decls) if (!declared.has(d.key)) declared.set(d.key, { ...d, uri: e.uri });
		for (const m of e.ents.mentions) {
			if (here && m.line === position.line && position.character >= m.hit && position.character <= m.end) continue;   // la mention qu'on est en train de taper
			const cur = mentioned.get(m.key) || { ...m, uri: e.uri, count: 0 };
			cur.count++; mentioned.set(m.key, cur);
		}
		}
		const range = new vscode.Range(position.line, ctx.start, position.line, position.character);
		const make = (t, kind, detail, sort, doc) => {
		const it = new vscode.CompletionItem(t.text, kind);
		it.detail = detail; it.sortText = sort + t.text.toLowerCase(); it.filterText = t.text; it.range = range;
		it.insertText = (ctx.afterAt ? ' ' : '') + t.text;                       // « @ » seul -> on ajoute l'espace de ton style
		if (doc) it.documentation = doc;
		return it;
		};
		const items = [];
		for (const t of declared.values()) items.push(make(t, vscode.CompletionItemKind.Class, `déclaré · ${whereE(t)}`, '0', t.def));
		for (const t of mentioned.values())
		if (!declared.has(t.key)) items.push(make(t, vscode.CompletionItemKind.Reference, `mentionné ${t.count} fois`, '1'));
		return items;
	},
	}, '@', '#'));

	// Shift+F12 sur une entité : toutes les mentions (et la déclaration)
	sub(vscode.languages.registerReferenceProvider(SEL, {
	async provideReferences(document, position, context) {
		await ready;
		reindex(document.uri, document.getText());
		const ent = entityAt(document, position);
		if (!ent) return undefined;
		const { decls, mentions } = entityTargets(ent.key);
		if (!mentions.length) return undefined;
		return [...(context.includeDeclaration ? decls : []), ...mentions].map((t) => new vscode.Location(t.uri, entityRange(t)));
	},
	}));

	// couleurs : thème de VS Code ou palette fixe (réglage noteLang.colors)
	applyColors();
	sub(vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('noteLang.colors')) applyColors(); }));

	// survol d'un symbole de la notation : sa description
	sub(vscode.languages.registerHoverProvider(SEL, {
		provideHover(document, position) {
			const raw = document.lineAt(position.line).text;
			const masked = linesOf(document.getText())[position.line] || '';
			const s = symbolAt(masked, raw, position.character);
			if (!s) return undefined;
			const [label, detail] = SYMBOL_DESC[s.key];
			const md = new vscode.MarkdownString();
			md.appendMarkdown(`**\`${raw.slice(s.start, s.end)}\`** ${label}`);
			if (s.inner && SYMBOL_DESC[s.inner]) md.appendMarkdown(` (ici : ${SYMBOL_DESC[s.inner][0]})`);
			if (detail) md.appendMarkdown(`\n\n${detail}`);
			return new vscode.Hover(md, new vscode.Range(position.line, s.start, position.line, s.end));
		},
	}));

	// survol d'une entité : définition + où elle est mentionnée
	sub(vscode.languages.registerHoverProvider(SEL, {
	async provideHover(document, position) {
		await ready;
		reindex(document.uri, document.getText());
		const ent = entityAt(document, position);
		if (!ent) return fileHover(document, position);
		const { decls, mentions } = entityTargets(ent.key);
		if (!mentions.length) return undefined;
		const md = new vscode.MarkdownString();
		md.appendMarkdown(`**${ent.text}** — ${decls.length ? 'déclaré' : 'non déclaré'}, ${mentions.length} mention${mentions.length > 1 ? 's' : ''}\n\n`);
		decls.slice(0, 2).forEach((d) => md.appendMarkdown(`${whereE(d)}${d.def ? ' : ' + d.def : ''}\n\n`));
		if (mentions.length) md.appendMarkdown('Mentions : ' + mentions.slice(0, 8).map(whereE).join(', ') + (mentions.length > 8 ? ` … (+${mentions.length - 8})` : ''));
		return new vscode.Hover(md, originRange(ent));
	},
	}));

	// plan du fichier (Outline, fil d'Ariane, Ctrl+Shift+O)
	sub(vscode.languages.registerDocumentSymbolProvider(SEL, {
	provideDocumentSymbols(document) { return toSymbols(buildTree(parseStructure(linesOf(document.getText())))); },
	}));

	// aller à un titre dans tous les fichiers (Ctrl+T)
	sub(vscode.languages.registerWorkspaceSymbolProvider({
	async provideWorkspaceSymbols(query) {
		await ready;
		const q = norm(query || ''), out = [], kinds = KINDS();
		for (const e of index.values()) for (const it of e.items)
		if (!q || it.keys.some((k) => k.includes(q)))
			out.push(new vscode.SymbolInformation(it.name, kinds[it.kind], path.parse(e.uri.fsPath).name,
			new vscode.Location(e.uri, new vscode.Range(it.line, it.start, it.line, it.end))));
		return out;
	},
	}));

	// commande de génération de classe (inchangée)
	sub(vscode.commands.registerCommand('noteLang.generateClassConstructor', async () => {
	const editor = vscode.window.activeTextEditor;
	if (!editor) { vscode.window.showErrorMessage('Aucun éditeur actif.'); return; }
	const selection = editor.selection;
	const text = editor.document.getText(selection);
	if (!text.trim()) { vscode.window.showErrorMessage('Sélectionne d\'abord les lignes "modifier type variable" (une par ligne).'); return; }
	const attributes = [], invalid = [];
	for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
		const p = parseAttributeLine(line);
		if (p) attributes.push(p); else invalid.push(line);
	}
	if (invalid.length) vscode.window.showWarningMessage(`Ligne(s) ignorée(s), format attendu "[modifier] type variable" : ${invalid.join(' | ')}`);
	if (!attributes.length) { vscode.window.showErrorMessage('Aucune ligne valide trouvée.'); return; }
	const className = await vscode.window.showInputBox({ prompt: 'Nom de la classe', value: 'MaClasse' });
	if (!className) return;
	await editor.edit((b) => b.replace(selection, generateClass(className, attributes)));
	}));
}

function deactivate() {}

module.exports = { activate, deactivate, _pickEntityTargets: pickEntityTargets, _blockSnippetContext: blockSnippetContext, _colorSettingsFor: colorSettingsFor, _FIXED_COLORS: FIXED_COLORS, _symbolAt: symbolAt, _listSymbols: listSymbols, _maskBlocks2: maskBlocks, _resolveFile: resolveFile, _openersFor: openersFor, _shortPath: shortPath, _isAscii: isAscii, _fileRef: fileRef, _looksLikeFile: looksLikeFile, _relRef: relRef, _checkTitles: checkTitles, _checkOutsideBlocks: checkOutsideBlocks, _parseStructure: parseStructure, _extractRefs: extractRefs, _norm: norm,
					_resolveRef: resolveRef, _chainAt: chainAt, _pathOf: pathOf, _buildTree: buildTree, _maskBlocks: maskBlocks, _parseEntities: parseEntities, _mentionContext: mentionContext, _refContext: refContext };