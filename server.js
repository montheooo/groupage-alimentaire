// Groupage alimentaire : serveur MVP (Node.js >= 22.13, Express, SQLite intégré à Node)
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PHONE = (process.env.ADMIN_PHONE || '').replace(/\D/g, '');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'groupage.db'));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE,
  pass TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, cat TEXT NOT NULL DEFAULT 'carton', unit TEXT NOT NULL, u TEXT NOT NULL,
  price REAL NOT NULL, share INTEGER NOT NULL DEFAULT 1, target INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  date TEXT, time TEXT, place TEXT, note TEXT, rank INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user_id, product_id));
`);

// Produits d'exemple au premier démarrage, seulement si SEED_EXAMPLES=1
if (process.env.SEED_EXAMPLES === '1' && db.prepare('SELECT COUNT(*) n FROM products').get().n === 0) {
  const ins = db.prepare('INSERT INTO products(name,cat,unit,u,price,share,target,rank) VALUES(?,?,?,?,?,?,?,?)');
  [['Riz parfumé', 'sac', 'Sac de 25 kg', 'sacs', 32, 4, 40], ['Huile de tournesol', 'bidon', 'Bidon de 5 L', 'bidons', 9.5, 2, 60],
   ['Farine T55', 'sac', 'Sac de 25 kg', 'sacs', 17, 3, 30], ['Sucre en poudre', 'sac', 'Sac de 10 kg', 'sacs', 8.9, 2, 50],
   ['Tomates pelées', 'carton', 'Carton de 12 boîtes de 400 g', 'cartons', 11, 3, 40]].forEach((r, i) => ins.run(...r, i + 1));
}

// ---------- utilitaires ----------
const CATS = ['sac', 'bidon', 'carton'];
const now = () => Date.now();
const digits = s => String(s || '').replace(/\D/g, '');
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = msg => { throw new HttpError(400, msg); };
const str = (v, max, label, required = true) => {
  const s = String(v ?? '').trim();
  if (required && !s) bad(`${label} est obligatoire.`);
  if (s.length > max) bad(`${label} : ${max} caractères au maximum.`);
  return s;
};
const int = (v, min, max, label) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < min || n > max) bad(`${label} doit être entre ${min} et ${max}.`);
  return n;
};
const hash = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const check = (pw, stored) => {
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const SESSION_DAYS = 90;

// limite simple des tentatives de connexion (par IP)
const tries = new Map();
const limit = req => {
  const k = req.ip, t = now(), list = (tries.get(k) || []).filter(x => t - x < 15 * 60e3);
  if (list.length >= 20) throw new HttpError(429, 'Trop de tentatives, réessayez dans 15 minutes.');
  list.push(t); tries.set(k, list);
};

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' });
  const tok = cookies(req).sid;
  req.user = tok ? db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.created>?')
    .get(tok, now() - SESSION_DAYS * 864e5) : undefined;
  next();
});
const login = (req, res, userId) => {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token,user_id,created) VALUES(?,?,?)').run(token, userId, now());
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_DAYS * 864e5, path: '/' });
};
const needUser = req => { if (!req.user) throw new HttpError(401, 'Connectez-vous pour continuer.'); };
const needAdmin = req => { needUser(req); if (!req.user.is_admin) throw new HttpError(403, 'Réservé à l’administrateur.'); };
const h = fn => (req, res) => { try { const r = fn(req, res); res.json(r ?? { ok: true }); } catch (e) {
  if (e instanceof HttpError) res.status(e.status).json({ error: e.message });
  else { console.error(e); res.status(500).json({ error: 'Erreur du serveur.' }); }
} };
const product = id => { const p = db.prepare('SELECT * FROM products WHERE id=?').get(Number(id)); if (!p) throw new HttpError(404, 'Produit introuvable.'); return p; };
const units = p => db.prepare('SELECT COALESCE(SUM(qty),0) n FROM orders WHERE product_id=?').get(p.id).n / p.share;

// ---------- comptes ----------
app.post('/api/register', h((req, res) => {
  limit(req);
  const name = str(req.body.name, 60, 'Le nom'), phone = digits(req.body.phone), pw = String(req.body.password || '');
  if (phone.length < 7 || phone.length > 15) bad('Numéro de téléphone invalide.');
  if (pw.length < 6) bad('Le mot de passe doit faire au moins 6 caractères.');
  if (db.prepare('SELECT 1 FROM users WHERE phone=?').get(phone)) throw new HttpError(409, 'Ce numéro a déjà un compte : connectez-vous.');
  const first = db.prepare('SELECT COUNT(*) n FROM users').get().n === 0;
  const admin = ADMIN_PHONE ? phone === ADMIN_PHONE : first;
  const r = db.prepare('INSERT INTO users(name,phone,pass,is_admin,created) VALUES(?,?,?,?,?)').run(name, phone, hash(pw), admin ? 1 : 0, now());
  login(req, res, Number(r.lastInsertRowid));
}));
app.post('/api/login', h((req, res) => {
  limit(req);
  const u = db.prepare('SELECT * FROM users WHERE phone=?').get(digits(req.body.phone));
  if (!u || !check(String(req.body.password || ''), u.pass)) throw new HttpError(401, 'Téléphone ou mot de passe incorrect.');
  if (ADMIN_PHONE && !u.is_admin && u.phone === ADMIN_PHONE) db.prepare('UPDATE users SET is_admin=1 WHERE id=?').run(u.id);
  login(req, res, u.id);
}));
app.post('/api/logout', h((req, res) => {
  const tok = cookies(req).sid; if (tok) db.prepare('DELETE FROM sessions WHERE token=?').run(tok);
  res.clearCookie('sid', { path: '/' });
}));
app.put('/api/me', h(req => {
  needUser(req);
  const name = str(req.body.name, 60, 'Le nom'), phone = digits(req.body.phone);
  if (phone.length < 7 || phone.length > 15) bad('Numéro de téléphone invalide.');
  const other = db.prepare('SELECT id FROM users WHERE phone=?').get(phone);
  if (other && other.id !== req.user.id) throw new HttpError(409, 'Ce numéro est déjà utilisé.');
  db.prepare('UPDATE users SET name=?, phone=? WHERE id=?').run(name, phone, req.user.id);
}));

// ---------- état ----------
app.get('/api/state', h(req => {
  const u = req.user;
  const products = db.prepare('SELECT * FROM products ORDER BY rank, id').all();
  const orders = {};
  for (const r of db.prepare('SELECT user_id, product_id, qty, at FROM orders').all()) {
    const k = 'u' + r.user_id, o = orders[k] ||= { items: {}, at: {} };
    o.items[r.product_id] = r.qty; o.at[r.product_id] = r.at;
  }
  let contacts;
  if (u?.is_admin) {
    contacts = {};
    for (const x of db.prepare('SELECT id, name, phone FROM users').all()) contacts['u' + x.id] = { name: x.name, phone: x.phone };
  }
  return { me: u ? { uid: 'u' + u.id, name: u.name, phone: u.phone, admin: !!u.is_admin } : null, products, orders, contacts };
}));

// ---------- commandes des membres ----------
app.put('/api/orders/:pid', h(req => {
  needUser(req);
  const p = product(req.params.pid);
  if (p.status !== 'open') bad('Les réservations sont clôturées pour ce produit.');
  const qty = int(req.body.qty, 0, 999, 'La quantité');
  if (qty === 0) db.prepare('DELETE FROM orders WHERE user_id=? AND product_id=?').run(req.user.id, p.id);
  else db.prepare(`INSERT INTO orders(user_id,product_id,qty,at) VALUES(?,?,?,?)
    ON CONFLICT(user_id,product_id) DO UPDATE SET qty=excluded.qty`).run(req.user.id, p.id, qty, now());
}));

// ---------- administration ----------
const productBody = (b, old) => {
  const share = int(b.share ?? 1, 1, 20, 'Le nombre de places par unité');
  if (old && share !== old.share && db.prepare('SELECT 1 FROM orders WHERE product_id=?').get(old.id))
    bad('Des réservations existent : lancez une nouvelle campagne avant de changer le nombre de places.');
  const price = Number(b.price);
  if (!Number.isFinite(price) || price < 0 || price > 100000) bad('Prix invalide.');
  return { name: str(b.name, 60, 'Le nom'), cat: CATS.includes(b.cat) ? b.cat : 'carton', unit: str(b.unit, 60, 'La description de l’unité'),
    u: str(b.u, 20, 'L’unité au pluriel'), price: Math.round(price * 100) / 100, share, target: int(b.target, 1, 100000, 'La quantité cible') };
};
app.post('/api/products', h(req => {
  needAdmin(req);
  const x = productBody(req.body), rank = db.prepare('SELECT COALESCE(MAX(rank),0)+1 r FROM products').get().r;
  db.prepare('INSERT INTO products(name,cat,unit,u,price,share,target,rank) VALUES(?,?,?,?,?,?,?,?)')
    .run(x.name, x.cat, x.unit, x.u, x.price, x.share, x.target, rank);
}));
app.put('/api/products/:id', h(req => {
  needAdmin(req);
  const p = product(req.params.id), x = productBody(req.body, p);
  db.prepare('UPDATE products SET name=?,cat=?,unit=?,u=?,price=?,share=?,target=? WHERE id=?')
    .run(x.name, x.cat, x.unit, x.u, x.price, x.share, x.target, p.id);
}));
app.delete('/api/products/:id', h(req => { needAdmin(req); db.prepare('DELETE FROM products WHERE id=?').run(product(req.params.id).id); }));
app.post('/api/products/:id/schedule', h(req => {
  needAdmin(req);
  const p = product(req.params.id);
  if (units(p) + 1e-9 < p.target) bad('Le seuil n’est pas encore atteint.');
  const date = String(req.body.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) bad('Date invalide.');
  db.prepare('UPDATE products SET status=?, date=?, time=?, place=?, note=? WHERE id=?')
    .run('scheduled', date, str(req.body.time, 40, 'L’horaire', false), str(req.body.place, 120, 'Le lieu'), str(req.body.note, 200, 'Le message', false), p.id);
}));
app.post('/api/products/:id/status', h(req => {
  needAdmin(req);
  const p = product(req.params.id), st = req.body.status;
  if (!['open', 'delivered'].includes(st)) bad('Statut invalide.');
  db.prepare('UPDATE products SET status=? WHERE id=?').run(st, p.id);
}));
app.post('/api/products/:id/new-campaign', h(req => {
  needAdmin(req);
  const p = product(req.params.id);
  db.prepare('DELETE FROM orders WHERE product_id=?').run(p.id);
  db.prepare("UPDATE products SET status='open', date=NULL, time=NULL, place=NULL, note=NULL WHERE id=?").run(p.id);
}));

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m' }));
app.listen(PORT, () => console.log(`Groupage alimentaire : http://localhost:${PORT}`));
