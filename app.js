'use strict';

/* =========================================================
   Fatti Conti – Pesate e Pro Forma
   Tutti i dati sono salvati nel browser (localStorage).
   ========================================================= */

const KEY = 'fatticonti_v1';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = n => Math.round((n + Number.EPSILON) * 1000) / 1000;
const fmtKg = n => n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const fmtEur = n => n.toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
const pdfTxt = s => String(s ?? '').replace(/[\u00a0\u202f]/g, ' ');
const fmtDate = iso => { if (!iso) return ''; const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const nowTime = () => new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

/** Accetta "12,5", "12.5", "1.250,5" */
function parseNum(s) {
  s = String(s ?? '').trim().replace(/\s/g, '');
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

/* ---------------- Stato ---------------- */

function defaultState() {
  return {
    azienda: { ragioneSociale: '', indirizzo: '', piva: '', cf: '', telefono: '', email: '', notaPdf: '' },
    fornitori: [],   // {id, nome, indirizzo, piva, telefono, email}
    merci: [],       // {id, nome, prezzo, storico:[{dal, prezzo}]}
    ritiri: [],      // {id, numero, anno, data, fornitoreId, fornitoreSnap, righe:{merceId:{nome,prezzo}}, pesate:[{id,merceId,peso,ora}], note, chiuso, generaleId, pdfSalvato, creato}
    generali: [],    // {id, numero, anno, fornitoreId, fornitoreSnap, creata, acconti:[{id,data,importo,note}], saldo:{data,importo,note}|null, chiusa, pdfSalvato, driveFileId, driveLink}
    contatori: {},   // {anno: ultimoNumero} pro forma
    contatoriGen: {},// {anno: ultimoNumero} fatture generali
    ultimoFornitore: null,
    drive: { clientId: '', cartella: 'Fatti Conti - Pro Forma', perFornitore: true },
    cloud: { url: 'https://oootjrpsuypjgejfyjli.supabase.co', anonKey: 'sb_publishable_2mlq3_DGPfrrHacxnM-Lww_A2o-9YRM', email: '', token: null, ultimoSync: null, autoSync: true },
    sicurezza: { bloccoAttivo: false, tipo: 'nessuno', credentialId: null, pinHash: null }
  };
}

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s) {
      const def = defaultState();
      const cloud = { ...def.cloud, ...(s.cloud || {}) };
      if (!cloud.url) cloud.url = def.cloud.url;
      if (!cloud.anonKey) cloud.anonKey = def.cloud.anonKey;
      return {
        ...def,
        ...s,
        azienda: { ...def.azienda, ...(s.azienda || {}) },
        drive: { ...def.drive, ...(s.drive || {}) },
        cloud,
        sicurezza: { ...def.sicurezza, ...(s.sicurezza || {}) }
      };
    }
  } catch (e) { console.error(e); }
  return defaultState();
}

let S = load();
function save(skipCloud = false) {
  try { localStorage.setItem(KEY, JSON.stringify(S)); }
  catch (e) { alert('Errore nel salvataggio dei dati: ' + e.message); }
  if (!skipCloud && S.cloud?.autoSync && S.cloud?.url && S.cloud?.token?.access_token && navigator.onLine) {
    programmaSyncCloud();
  }
}

const getMerce = id => S.merci.find(m => m.id === id);
const getRitiro = id => S.ritiri.find(r => r.id === id);
const getGenerale = id => S.generali.find(g => g.id === id);
function fornitoreDi(r) {
  return S.fornitori.find(f => f.id === r.fornitoreId) || r.fornitoreSnap || { nome: '(fornitore eliminato)' };
}

/* ---------------- Fatture generali ---------------- */

const numGen = g => `G${g.numero}/${g.anno}`;

/** Crea una nuova fattura generale per il fornitore */
function creaNuovaGenerale(fornitoreId) {
  const anno = today().slice(0, 4);
  S.contatoriGen[anno] = (S.contatoriGen[anno] || 0) + 1;
  const f = S.fornitori.find(x => x.id === fornitoreId);
  const g = {
    id: uid(), numero: S.contatoriGen[anno], anno, fornitoreId, fornitoreSnap: f ? { ...f } : null,
    creata: today(), acconti: [], saldo: null, chiusa: false, pdfSalvato: null, driveFileId: null, driveLink: null
  };
  S.generali.push(g);
  return g;
}

/** Restituisce la prima fattura generale aperta del fornitore (se crea=true ne crea una se manca) */
function generaleAperta(fornitoreId, crea = false) {
  let g = S.generali.find(x => x.fornitoreId === fornitoreId && !x.chiusa);
  if (!g && crea) g = creaNuovaGenerale(fornitoreId);
  return g || null;
}

const ritiriDi = g => S.ritiri.filter(r => r.generaleId === g.id)
  .sort((a, b) => a.data.localeCompare(b.data) || a.numero - b.numero);

/** Ritiro saldato = appartiene a una generale chiusa (bloccato) */
function generaleSaldata(r) {
  const g = r.generaleId && getGenerale(r.generaleId);
  return g && g.chiusa ? g : null;
}

/** Elimina una generale aperta vuota (senza pro forma né acconti) */
function rimuoviSeVuota(g) {
  if (g && !g.chiusa && !ritiriDi(g).length && !g.acconti.length) S.generali = S.generali.filter(x => x !== g);
}

function calcolaGenerale(g) {
  const ritiri = ritiriDi(g).map(r => ({ r, c: calcola(r) }));
  const perMerce = new Map();
  let totale = 0, colli = 0, kg = 0, iva = 0;
  for (const { c } of ritiri) {
    totale += c.totale; colli += c.colli; kg += c.kg; iva += c.iva;
    for (const riga of c.righe) {
      const k = riga.nome + '|' + riga.prezzo;
      const m = perMerce.get(k) || { nome: riga.nome, prezzo: riga.prezzo, colli: 0, kg: 0 };
      m.colli += riga.pesate.length; m.kg += riga.kg;
      perMerce.set(k, m);
    }
  }
  const merci = [...perMerce.values()].sort((a, b) => a.nome.localeCompare(b.nome) || a.prezzo - b.prezzo);
  merci.forEach(m => { m.kg = round3(m.kg); m.importo = round2(m.kg * m.prezzo); });
  const acconti = [...g.acconti].sort((a, b) => a.data.localeCompare(b.data));
  const totAcconti = round2(acconti.reduce((s, a) => s + a.importo, 0));
  totale = round2(totale);
  iva = round2(iva);
  const imponibile = round2(totale - iva);
  const saldo = g.saldo ? round2(g.saldo.importo) : 0;
  return { ritiri, merci, acconti, imponibile, iva, totale, colli, kg: round3(kg), totAcconti, saldo, residuo: round2(totale - totAcconti - saldo) };
}

/** Collega alla generale aperta tutte le pro forma che non ne hanno una (dati vecchi / import) */
function migra() {
  S.generali = S.generali || [];
  S.contatoriGen = S.contatoriGen || {};
  let cambiato = false;
  for (const r of [...S.ritiri].sort((a, b) => a.data.localeCompare(b.data))) {
    if (!r.generaleId || !getGenerale(r.generaleId)) {
      r.generaleId = generaleAperta(r.fornitoreId, true).id;
      cambiato = true;
    }
  }
  if (cambiato) save();
}
migra();

/** Calcola righe (per merce), totali e colli di un ritiro */
function calcola(r) {
  const map = new Map();
  for (const p of r.pesate) {
    if (!map.has(p.merceId)) {
      const info = r.righe[p.merceId] || { nome: getMerce(p.merceId)?.nome || '?', prezzo: 0 };
      map.set(p.merceId, { merceId: p.merceId, nome: info.nome, prezzo: Number(info.prezzo) || 0, pesate: [], kg: 0 });
    }
    const riga = map.get(p.merceId);
    riga.pesate.push(p);
    riga.kg += p.peso;
  }
  const righe = [...map.values()];
  let imponibile = 0, kg = 0;
  for (const riga of righe) {
    riga.kg = round3(riga.kg);
    riga.importo = round2(riga.kg * riga.prezzo);
    imponibile += riga.importo;
    kg += riga.kg;
  }
  imponibile = round2(imponibile);
  const iva = round2(Number(r.iva) || 0);
  const totale = round2(imponibile + iva);
  return { righe, imponibile, iva, totale, kg: round3(kg), colli: r.pesate.length };
}

/* ---------------- UI helpers ---------------- */

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2200);
}

/**
 * Apre una finestra con un form. onOk(dati) -> ritorna false per non chiudere.
 * opts: { okLabel, onDelete }
 */
function dialogForm(inner, onOk, opts = {}) {
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog">${inner}
    <div class="btn-row">
      ${opts.onDelete ? '<button value="delete" class="btn danger" formnovalidate>Elimina</button>' : ''}
      <button value="cancel" class="btn" formnovalidate>Annulla</button>
      <button value="ok" class="btn primary">${esc(opts.okLabel || 'Salva')}</button>
    </div></form>`;
  const form = $('form', dlg);
  form.addEventListener('submit', e => {
    const v = e.submitter?.value;
    if (v === 'delete') { if (opts.onDelete() === false) e.preventDefault(); return; }
    if (v !== 'ok') return;
    const data = Object.fromEntries(new FormData(form));
    if (onOk(data) === false) e.preventDefault();
  });
  dlg.showModal();
  const first = $('input:not([type=hidden]), select, textarea', dlg);
  if (first && !opts.noFocus) setTimeout(() => first.focus(), 50);
  return dlg;
}

function scarica(blob, nome) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nome;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Condivide un file (es. verso Google Drive). Ritorna true se condiviso. */
async function condividiFile(blob, nome, tipo) {
  const file = new File([blob], nome, { type: tipo });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: nome });
      return true;
    } catch (e) {
      if (e.name === 'AbortError') return false;
      console.warn(e);
    }
  }
  scarica(blob, nome);
  toast('File scaricato: caricalo su Google Drive');
  return 'download';
}

function opzioniGenPerFornitore(fornitoreId) {
  const aperte = S.generali.filter(g => g.fornitoreId === fornitoreId && !g.chiusa);
  let h = '';
  if (aperte.length) {
    h += aperte.map(g => `<option value="${g.id}">Includi in n. ${numGen(g)} (aperta)</option>`).join('');
    h += `<option value="__new__">+ Crea nuova fattura generale separata</option>`;
  } else {
    h += `<option value="__new__">Crea nuova fattura generale</option>`;
  }
  return h;
}

function spostaRitiroDialog(r) {
  const gAttuale = r.generaleId ? getGenerale(r.generaleId) : null;
  if (gAttuale && gAttuale.chiusa) {
    alert('Questa pro forma appartiene a una fattura generale già saldata e bloccata.');
    return;
  }
  const altreAperte = S.generali.filter(g => g.fornitoreId === r.fornitoreId && !g.chiusa && g.id !== r.generaleId);
  const opzioni = [
    '<option value="__new__">+ Crea una NUOVA fattura generale separata</option>',
    ...altreAperte.map(g => `<option value="${g.id}">Sposta in n. ${numGen(g)} (aperta)</option>`)
  ];
  dialogForm(`<h2>Sposta fattura pro forma</h2>
    <p class="muted">Pro forma <b>N. ${r.numero}/${r.anno}</b> del ${fmtDate(r.data)} · ${esc(fornitoreDi(r).nome)}</p>
    <p style="margin:.4rem 0">Attualmente inclusa in: <b>${gAttuale ? 'n. ' + numGen(gAttuale) : 'nessuna'}</b></p>
    <label>Destinazione</label>
    <select name="destinazione" required>
      ${opzioni.join('')}
    </select>`,
    d => {
      let nuovaG;
      if (d.destinazione === '__new__') {
        nuovaG = creaNuovaGenerale(r.fornitoreId);
      } else {
        nuovaG = getGenerale(d.destinazione);
      }
      if (!nuovaG) return false;
      const vecchiaG = gAttuale;
      r.generaleId = nuovaG.id;
      rimuoviSeVuota(vecchiaG);
      save(); render();
      toast(`Pro forma N. ${r.numero}/${r.anno} spostata in ${numGen(nuovaG)}`);
    }, { okLabel: 'Sposta', noFocus: true });
}

/* ---------------- Cloud & Sincronizzazione (Supabase) ---------------- */

let syncTimer = null;
function programmaSyncCloud() {
  clearTimeout(syncTimer);
  aggiornaBadgeSync('syncing');
  syncTimer = setTimeout(async () => {
    try {
      await sbSalvaDati();
    } catch (e) {
      console.warn('Errore sync cloud:', e);
      aggiornaBadgeSync('error');
    }
  }, 1500);
}

function sbHeaders(conToken = true) {
  const h = {
    'apikey': S.cloud.anonKey,
    'Content-Type': 'application/json'
  };
  if (conToken && S.cloud.token?.access_token) {
    h['Authorization'] = `Bearer ${S.cloud.token.access_token}`;
  }
  return h;
}

function sbBaseUrl() {
  return String(S.cloud?.url || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1\/?$/, '');
}

async function sbFetch(path, opts = {}, conToken = true) {
  if (!S.cloud.url || !S.cloud.anonKey) throw new Error('Supabase non configurato.');
  const base = sbBaseUrl();
  const url = base + path;
  const headers = Object.assign(sbHeaders(conToken), opts.headers || {});
  let res = await fetch(url, { ...opts, headers });
  if (res.status === 401 && conToken && S.cloud.token?.refresh_token) {
    const ok = await sbRinnovaToken();
    if (ok) {
      headers['Authorization'] = `Bearer ${S.cloud.token.access_token}`;
      res = await fetch(url, { ...opts, headers });
    }
  }
  return res;
}

async function sbRinnovaToken() {
  if (!S.cloud.token?.refresh_token) return false;
  try {
    const res = await fetch(`${sbBaseUrl()}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: sbHeaders(false),
      body: JSON.stringify({ refresh_token: S.cloud.token.refresh_token })
    });
    if (!res.ok) return false;
    const j = await res.json();
    S.cloud.token = {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: Date.now() + (j.expires_in || 3600) * 1000,
      user: j.user || S.cloud.token.user
    };
    save(true);
    return true;
  } catch (e) {
    return false;
  }
}

async function sbRegistrazione(email, password) {
  const res = await sbFetch('/auth/v1/signup', {
    method: 'POST',
    body: JSON.stringify({ email, password })
  }, false);
  const j = await res.json();
  if (!res.ok) throw new Error(j.msg || j.error_description || j.message || 'Errore nella registrazione');
  if (j.access_token) {
    S.cloud.token = {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: Date.now() + (j.expires_in || 3600) * 1000,
      user: j.user
    };
    S.cloud.email = email;
    save(true);
  }
  return j;
}

async function sbLogin(email, password) {
  const res = await sbFetch('/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: JSON.stringify({ email, password })
  }, false);
  const j = await res.json();
  if (!res.ok) throw new Error(j.error_description || j.msg || j.message || 'Credenziali non valide');
  S.cloud.token = {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    expires_at: Date.now() + (j.expires_in || 3600) * 1000,
    user: j.user
  };
  S.cloud.email = email;
  save(true);
  return j;
}

function sbLogout() {
  S.cloud.token = null;
  save(true);
  aggiornaBadgeSync();
  render();
}

async function sbCaricaDati(silenzioso = false) {
  if (!S.cloud.token?.access_token) return;
  aggiornaBadgeSync('syncing');
  const res = await sbFetch('/rest/v1/app_state?select=data,updated_at', { method: 'GET' });
  if (!res.ok) {
    const errText = await res.text();
    aggiornaBadgeSync('error');
    if (res.status === 404 || errText.includes('relation "app_state" does not exist')) {
      throw new Error('Tabella app_state non trovata su Supabase. Crea la tabella nell\'editor SQL come indicato.');
    }
    throw new Error('Errore nel caricamento dal cloud: ' + res.status);
  }
  const rows = await res.json();
  if (!rows || !rows.length) {
    await sbSalvaDati();
    return;
  }
  const rem = rows[0];
  const localCloud = { ...S.cloud, ultimoSync: rem.updated_at };
  const localSicurezza = { ...S.sicurezza };
  
  S = Object.assign(defaultState(), rem.data);
  S.cloud = localCloud;
  S.sicurezza = localSicurezza;
  save(true);
  render();
  aggiornaBadgeSync('ok');
  if (!silenzioso) toast('Dati sincronizzati dal cloud ✔');
}

async function sbSalvaDati() {
  if (!S.cloud.token?.access_token || !S.cloud.token?.user?.id) return;
  aggiornaBadgeSync('syncing');
  const copia = JSON.parse(JSON.stringify(S));
  copia.cloud = { url: S.cloud.url, anonKey: S.cloud.anonKey, email: S.cloud.email, autoSync: S.cloud.autoSync };
  copia.sicurezza = { bloccoAttivo: false, tipo: 'nessuno', credentialId: null, pinHash: null };

  const now = new Date().toISOString();
  const body = {
    user_id: S.cloud.token.user.id,
    data: copia,
    updated_at: now
  };

  const res = await sbFetch('/rest/v1/app_state', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const err = await res.text();
    aggiornaBadgeSync('error');
    throw new Error('Errore nel salvataggio su Supabase: ' + err);
  }
  S.cloud.ultimoSync = now;
  save(true);
  aggiornaBadgeSync('ok');
}

function aggiornaBadgeSync(stato) {
  const b = $('#syncBadge');
  if (!b) return;
  if (!S.cloud?.url || !S.cloud?.token?.access_token) {
    b.classList.add('hidden');
    return;
  }
  b.classList.remove('hidden');
  if (stato === 'syncing') {
    b.style.background = '#fff8e6'; b.style.color = '#8a5a12';
    b.textContent = '☁ sincronizzo…';
  } else if (stato === 'error') {
    b.style.background = '#fde8e8'; b.style.color = '#9b1c1c';
    b.textContent = '⚠ sync errore';
  } else {
    b.style.background = '#e3f4ea'; b.style.color = '#1e6340';
    b.textContent = '☁ sincronizzato';
  }
}

/* ---------------- Sicurezza & Blocco Biometrico ---------------- */

async function sha256Hex(str) {
  const enc = new TextEncoder().encode(str);
  const buf = await crypto.subtle.digest('SHA-256', enc);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function supportoBiometria() {
  if (!window.PublicKeyCredential) return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch (e) {
    return false;
  }
}

async function registraBiometria(email) {
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const userId = new Uint8Array(16);
  crypto.getRandomValues(userId);

  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Fatti Conti' },
      user: {
        id: userId,
        name: email || 'utente',
        displayName: 'Fatti Conti'
      },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required'
      },
      timeout: 60000
    }
  });
  if (!cred) throw new Error('Biometria annullata');
  return Array.from(new Uint8Array(cred.rawId)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verificaBiometria(credHex) {
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const rawId = new Uint8Array(credHex.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));
  const assert = await navigator.credentials.get({
    publicKey: {
      challenge,
      allowCredentials: [{ id: rawId, type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000
    }
  });
  return !!assert;
}

let appSbloccata = false;

function setupLockScreenListeners() {
  $('#btnBioUnlock')?.addEventListener('click', tentaSbloccoBiometrico);
  $('#btnPinUnlock')?.addEventListener('click', () => {
    const val = $('#inputPin')?.value || '';
    sbloccaConPin(val);
  });
  $('#inputPin')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sbloccaConPin($('#inputPin').value);
    }
  });
}

function verificaBloccoAllAvvio() {
  const sc = $('#lockScreen');
  if (!sc) return;
  if (!S.sicurezza?.bloccoAttivo || appSbloccata) {
    sc.classList.add('hidden');
    return;
  }
  sc.classList.remove('hidden');
  const btnBio = $('#btnBioUnlock');
  if (S.sicurezza.credentialId) {
    btnBio?.classList.remove('hidden');
    tentaSbloccoBiometrico();
  } else {
    btnBio?.classList.add('hidden');
  }

  const rowPin = $('#pinUnlockRow');
  if (S.sicurezza.pinHash) {
    rowPin?.classList.remove('hidden');
  } else if (!S.sicurezza.credentialId) {
    sc.classList.add('hidden');
    appSbloccata = true;
  }
}

async function tentaSbloccoBiometrico() {
  if (!S.sicurezza.credentialId) return;
  try {
    const ok = await verificaBiometria(S.sicurezza.credentialId);
    if (ok) {
      sbloccaApp();
      toast('Sbloccato con biometria ✔');
    }
  } catch (e) {
    console.warn('Verifica biometrica annullata o fallita:', e);
  }
}

async function sbloccaConPin(pin) {
  if (!S.sicurezza.pinHash) return false;
  const hash = await sha256Hex(pin);
  if (hash === S.sicurezza.pinHash) {
    sbloccaApp();
    toast('Sbloccato ✔');
    return true;
  }
  alert('PIN o password errati');
  return false;
}

function sbloccaApp() {
  appSbloccata = true;
  $('#lockScreen')?.classList.add('hidden');
  if (S.cloud?.token?.access_token && S.cloud?.url && navigator.onLine) {
    sbCaricaDati(true).catch(e => console.warn(e));
  }
}

/* ---------------- Navigazione ---------------- */

const nav = { tab: 'ritiri', stack: [], filtroForn: '', filtroPeriodo: 'tutto', filtroDal: '', filtroAl: '' };
let selMerce = null;
let mostraTutteMerci = false;

function intervalloFiltroLista() {
  if (nav.filtroPeriodo === 'tutto') return null;
  if (nav.filtroPeriodo === 'custom') {
    const y = new Date().getFullYear();
    return { dal: nav.filtroDal || `${y}-01-01`, al: nav.filtroAl || today() };
  }
  return calcolaIntervalloStats(nav.filtroPeriodo);
}

function renderBarraFiltri() {
  const attivo = nav.filtroForn || nav.filtroPeriodo !== 'tutto';
  const inv = nav.filtroPeriodo === 'custom' ? intervalloFiltroLista() : null;
  return `<div class="card" style="padding:.6rem .75rem;margin-bottom:.75rem">
    <div style="display:flex;gap:.5rem;flex-wrap:wrap">
      ${S.fornitori.length ? `
        <select id="filtro" style="flex:1;min-width:140px;margin:0">
          <option value="">Tutti i fornitori</option>
          ${[...S.fornitori].sort((a, b) => a.nome.localeCompare(b.nome)).map(f => `<option value="${f.id}" ${f.id === nav.filtroForn ? 'selected' : ''}>${esc(f.nome)}</option>`).join('')}
        </select>
      ` : ''}
      <select id="filtroPeriodo" style="flex:1;min-width:130px;margin:0">
        <option value="tutto" ${nav.filtroPeriodo === 'tutto' ? 'selected' : ''}>Tutti i periodi</option>
        <option value="mese_corrente" ${nav.filtroPeriodo === 'mese_corrente' ? 'selected' : ''}>Questo mese</option>
        <option value="mese_scorso" ${nav.filtroPeriodo === 'mese_scorso' ? 'selected' : ''}>Mese scorso</option>
        <option value="anno_corrente" ${nav.filtroPeriodo === 'anno_corrente' ? 'selected' : ''}>Anno in corso</option>
        <option value="custom" ${nav.filtroPeriodo === 'custom' ? 'selected' : ''}>Periodo personalizzato…</option>
      </select>
    </div>
    ${nav.filtroPeriodo === 'custom' ? `
      <div style="display:flex;gap:.5rem;margin-top:.5rem">
        <div style="flex:1"><label style="margin:0;font-size:.75rem">Dal</label><input type="date" id="filtroDal" value="${esc(inv.dal)}" style="margin:0"></div>
        <div style="flex:1"><label style="margin:0;font-size:.75rem">Al</label><input type="date" id="filtroAl" value="${esc(inv.al)}" style="margin:0"></div>
      </div>
    ` : ''}
    ${attivo ? `<div style="text-align:right;margin-top:.35rem"><button type="button" class="btn small" id="btnResetFiltri" style="padding:.15rem .5rem;font-size:.75rem">Azzera filtri</button></div>` : ''}
  </div>`;
}

function bindBarraFiltri() {
  $('#filtro')?.addEventListener('change', e => { nav.filtroForn = e.target.value; render(); });
  $('#filtroPeriodo')?.addEventListener('change', e => {
    nav.filtroPeriodo = e.target.value;
    if (nav.filtroPeriodo === 'custom' && !nav.filtroDal) {
      const d = new Date();
      nav.filtroDal = `${d.getFullYear()}-01-01`;
      nav.filtroAl = today();
    }
    render();
  });
  $('#filtroDal')?.addEventListener('change', e => { nav.filtroDal = e.target.value; render(); });
  $('#filtroAl')?.addEventListener('change', e => { nav.filtroAl = e.target.value; render(); });
  $('#btnResetFiltri')?.addEventListener('click', () => {
    nav.filtroForn = '';
    nav.filtroPeriodo = 'tutto';
    render();
  });
}

function merciPerFornitore(fornitoreId) {
  return S.merci.filter(m => !m.fornitoriIds?.length || m.fornitoriIds.includes(fornitoreId));
}

function setTitle(t) { $('#title').textContent = t; }

function apri(tipo, id) {
  nav.stack.push({ tipo, id });
  history.pushState({ livello: nav.stack.length }, '');
  render();
  window.scrollTo(0, 0);
}

function apriRitiro(id) {
  const r = getRitiro(id);
  mostraTutteMerci = false;
  const last = r.pesate[r.pesate.length - 1];
  const disp = merciPerFornitore(r.fornitoreId);
  selMerce = (last && disp.some(m => m.id === last.merceId)) ? last.merceId : (disp[0]?.id || S.merci[0]?.id || null);
  apri('ritiro', id);
}

const apriGenerale = id => apri('generale', id);

/** Cambia scheda chiudendo eventuali dettagli aperti */
function vaiTab(tab) {
  const n = nav.stack.length;
  nav.stack = [];
  nav.tab = tab;
  if (n) history.go(-n);
  render();
  window.scrollTo(0, 0);
}

window.addEventListener('popstate', () => { if (nav.stack.length) { nav.stack.pop(); render(); } });
$('#btnBack').addEventListener('click', () => history.back());

$$('.tabbar button').forEach(b => b.addEventListener('click', () => vaiTab(b.dataset.tab)));

function render() {
  $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === nav.tab));
  $('#btnBack').classList.toggle('hidden', !nav.stack.length);
  const v = $('#view');
  while (nav.stack.length) {
    const top = nav.stack[nav.stack.length - 1];
    if (top.tipo === 'ritiro') { const r = getRitiro(top.id); if (r) return viewRitiro(v, r); }
    if (top.tipo === 'generale') { const g = getGenerale(top.id); if (g) return viewGenerale(v, g); }
    nav.stack.pop();
  }
  ({ ritiri: viewRitiri, conti: viewConti, stats: viewStats, merci: viewMerci, fornitori: viewFornitori, impostazioni: viewImpostazioni })[nav.tab](v);
}

/* ---------------- Vista: elenco ritiri ---------------- */

function viewRitiri(v) {
  setTitle('Ritiri');
  let list = [...S.ritiri].sort((a, b) => b.data.localeCompare(a.data) || b.creato - a.creato);
  if (nav.filtroForn) list = list.filter(r => r.fornitoreId === nav.filtroForn);
  const inv = intervalloFiltroLista();
  if (inv) list = list.filter(r => (!inv.dal || r.data >= inv.dal) && (!inv.al || r.data <= inv.al));

  let h = '';
  if (!S.azienda.ragioneSociale) {
    h += `<div class="card"><b>Benvenuto!</b><p class="muted">Per iniziare:<br>1. imposta la tua <b>ragione sociale</b> in Impostazioni<br>2. aggiungi i tuoi <b>fornitori</b><br>3. aggiungi le <b>merci</b> con il prezzo al kg<br>4. crea un nuovo ritiro con il tasto <b>+</b></p></div>`;
  }
  if (S.ritiri.length || S.fornitori.length) {
    h += renderBarraFiltri();
  }
  h += `<div style="margin-bottom:.75rem">
    <button class="btn block" id="btnImportaFattura">&#128229; Importa Fattura (PDF / XML)</button>
    <input type="file" id="inpImportFattura" accept=".pdf,.xml,.p7m,application/pdf,text/xml,application/xml" multiple class="hidden">
  </div>`;
  if (!list.length) {
    h += `<div class="empty">Nessun ritiro.<br>Tocca <b>+</b> per iniziare a pesare oppure importa una fattura PDF/XML.</div>`;
  } else {
    let totLista = 0;
    h += list.map(r => {
      const c = calcola(r);
      totLista += c.totale;
      const gs = generaleSaldata(r);
      return `<div class="list-item" data-id="${r.id}">
        <div class="main">
          <div class="title">${esc(fornitoreDi(r).nome)}
            ${gs ? `<span class="badge closed">&#128274; saldata</span>`
              : `<span class="badge ${r.chiuso ? 'closed' : 'open'}">${r.chiuso ? 'chiuso' : 'aperto'}</span>`}
            ${r.driveFileId || r.driveLink ? '<span class="badge" style="background:#e3f4ea;color:#1e6340;border:1px solid #a3d9b8">&#9729; Su Drive</span>'
              : (r.pdfSalvato ? '<span class="badge">PDF</span>' : '')}</div>
          <div class="sub">N. ${r.numero}/${r.anno} · ${fmtDate(r.data)} · ${c.colli} colli · ${fmtKg(c.kg)} kg</div>
        </div>
        <div class="right">${fmtEur(c.totale)}</div>
      </div>`;
    }).join('');
    h += `<p class="muted" style="text-align:right">${list.length} ritiri · totale ${fmtEur(round2(totLista))}</p>`;
  }
  h += `<button class="fab" id="nuovo" aria-label="Nuovo ritiro">+</button>`;
  v.innerHTML = h;

  bindBarraFiltri();
  $('#btnImportaFattura')?.addEventListener('click', () => $('#inpImportFattura').click());
  $('#inpImportFattura')?.addEventListener('change', e => {
    if (e.target.files?.length) importaFileFatture([...e.target.files]);
    e.target.value = '';
  });
  $$('.list-item', v).forEach(el => el.addEventListener('click', () => apriRitiro(el.dataset.id)));
  $('#nuovo').addEventListener('click', nuovoRitiro);
}

function nuovoRitiro() {
  if (!S.fornitori.length) { toast('Prima aggiungi almeno un fornitore'); nav.tab = 'fornitori'; return render(); }
  if (!S.merci.length) { toast('Prima aggiungi almeno una merce'); nav.tab = 'merci'; return render(); }
  const def = S.ultimoFornitore && S.fornitori.some(f => f.id === S.ultimoFornitore) ? S.ultimoFornitore : S.fornitori[0].id;
  const dlg = dialogForm(`<h2>Nuovo ritiro</h2>
    <label>Fornitore</label>
    <select name="fornitoreId" id="selFornRitiro" required>
      ${S.fornitori.map(f => `<option value="${f.id}" ${f.id === def ? 'selected' : ''}>${esc(f.nome)}</option>`).join('')}
    </select>
    <label>Fattura generale</label>
    <select name="generaleDest" id="selGenDest" required>
      ${opzioniGenPerFornitore(def)}
    </select>
    <label>Data</label>
    <input type="date" name="data" value="${today()}" required>`,
    d => {
      const anno = d.data.slice(0, 4);
      S.contatori[anno] = (S.contatori[anno] || 0) + 1;
      const f = S.fornitori.find(x => x.id === d.fornitoreId);
      const r = {
        id: uid(), numero: S.contatori[anno], anno, data: d.data,
        fornitoreId: d.fornitoreId, fornitoreSnap: { ...f },
        righe: {}, pesate: [], note: '', chiuso: false, pdfSalvato: null, creato: Date.now()
      };
      if (d.generaleDest === '__new__') {
        r.generaleId = creaNuovaGenerale(d.fornitoreId).id;
      } else {
        let g = getGenerale(d.generaleDest);
        if (!g || g.chiusa) g = generaleAperta(d.fornitoreId, true);
        r.generaleId = g.id;
      }
      S.ritiri.push(r);
      S.ultimoFornitore = d.fornitoreId;
      save();
      setTimeout(() => apriRitiro(r.id), 0);
    }, { okLabel: 'Crea', noFocus: true });

  const selF = $('#selFornRitiro', dlg);
  const selG = $('#selGenDest', dlg);
  if (selF && selG) {
    selF.addEventListener('change', () => {
      selG.innerHTML = opzioniGenPerFornitore(selF.value);
    });
  }
}

/* ---------------- Vista: dettaglio ritiro ---------------- */

function viewRitiro(v, r) {
  const f = fornitoreDi(r);
  const c = calcola(r);
  const g = r.generaleId ? getGenerale(r.generaleId) : null;
  const saldata = g && g.chiusa;
  setTitle(`Pro forma ${r.numero}/${r.anno}`);
  const merciFiltrate = merciPerFornitore(r.fornitoreId);
  const listaChips = (mostraTutteMerci || !merciFiltrate.length) ? S.merci : merciFiltrate;
  if (!getMerce(selMerce) || !listaChips.some(m => m.id === selMerce)) {
    selMerce = listaChips[0]?.id || null;
  }

  let h = '';
  if (g) {
    h += saldata
      ? `<div class="card banner-ok" id="vaiGen">&#128274; <b>Saldata</b> con la fattura generale <b>n. ${numGen(g)}</b> del <b>${fmtDate(g.saldo.data)}</b> &rsaquo;</div>`
      : `<div class="card banner-open" style="display:flex;justify-content:space-between;align-items:center;gap:.5rem;flex-wrap:wrap">
          <div id="vaiGen" style="flex:1;cursor:pointer">&#128203; Inclusa nella fattura generale <b>n. ${numGen(g)}</b> (aperta) &rsaquo;</div>
          <button class="btn small" id="btnSpostaGen" style="margin:0;white-space:nowrap">Separa / Sposta</button>
        </div>`;
  }
  h += `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:.5rem">
      <div><h2>${esc(f.nome)}</h2>
        <div class="muted">N. ${r.numero}/${r.anno} · ${fmtDate(r.data)}</div>
        ${r.pdfSalvato ? `<div class="muted">PDF salvato il ${new Date(r.pdfSalvato).toLocaleString('it-IT')}</div>` : ''}
      </div>
      <div>
        ${saldata ? '<span class="badge closed">&#128274; saldata</span>'
          : `<span class="badge ${r.chiuso ? 'closed' : 'open'}">${r.chiuso ? 'chiuso' : 'aperto'}</span>`}
        ${!r.chiuso ? '<button class="btn small" id="modTest" style="margin-top:.4rem;display:block">Modifica</button>' : ''}
      </div>
    </div>
  </div>`;

  if (!r.chiuso) {
    h += `<div class="card">
      <h3>Aggiungi collo</h3>
      ${!merciFiltrate.length && S.merci.length ? `<p class="muted" style="margin-bottom:.4rem">Nessun articolo associato a questo fornitore: mostro tutte le merci.</p>` : ''}
      <div class="chips">
        ${listaChips.map(m => `<button class="chip ${m.id === selMerce ? 'active' : ''}" data-merce="${m.id}">${esc(m.nome)}</button>`).join('')}
      </div>
      ${merciFiltrate.length && merciFiltrate.length < S.merci.length ? `
        <div style="margin-bottom:.5rem">
          <button type="button" class="btn small" id="btnToggleTutteMerci">${mostraTutteMerci ? 'Mostra solo articoli del fornitore' : `Mostra tutte le merci (${S.merci.length})`}</button>
        </div>` : ''}
      <form id="fPeso" class="weigh-row" autocomplete="off">
        <input id="peso" inputmode="decimal" placeholder="0,00" aria-label="Peso in kg">
        <span class="unit">kg</span>
        <button class="btn primary" type="submit">Aggiungi</button>
      </form>
      ${r.pesate.length ? '<div class="btn-row"><button class="btn small" id="undo">&#8630; Annulla ultima pesata</button></div>' : ''}
    </div>`;
  }

  // Dettaglio pesate
  h += `<div class="card"><h3>Pesate</h3>`;
  if (!c.righe.length) h += `<div class="muted">Nessuna pesata inserita.</div>`;
  for (const riga of c.righe) {
    h += `<div style="margin:.6rem 0 .3rem"><b>${esc(riga.nome)}</b>
      <span class="muted">· ${riga.pesate.length} colli · ${fmtKg(riga.kg)} kg</span></div>
      <div class="weights">
        ${riga.pesate.map((p, i) => `<span class="weight" data-p="${p.id}"><small>${i + 1})</small>${fmtKg(p.peso)}</span>`).join('')}
      </div>`;
  }
  if (c.righe.length && !r.chiuso) h += `<p class="muted">Tocca una pesata per correggerla o eliminarla.</p>`;
  h += `</div>`;

  // Riepilogo
  h += `<div class="card"><h3>Riepilogo</h3>`;
  if (c.righe.length) {
    h += `<table class="summary">
      <thead><tr><th>Merce</th><th>Colli</th><th>Kg</th><th>€/kg</th><th>Importo</th></tr></thead>
      <tbody>
        ${c.righe.map(riga => `<tr>
          <td>${esc(riga.nome)}</td>
          <td>${riga.pesate.length}</td>
          <td>${fmtKg(riga.kg)}</td>
          <td>${r.chiuso ? fmtEur(riga.prezzo)
            : `<input class="price-input" inputmode="decimal" data-prezzo="${riga.merceId}" value="${riga.prezzo.toLocaleString('it-IT', { minimumFractionDigits: 2 })}">`}</td>
          <td>${fmtEur(riga.importo)}</td>
        </tr>`).join('')}
      </tbody>
      <tfoot><tr><td>Totale</td><td>${c.colli}</td><td>${fmtKg(c.kg)}</td><td></td><td>${c.iva > 0 ? fmtEur(c.imponibile) : ''}</td></tr></tfoot>
    </table>
    ${c.iva > 0 || !r.chiuso ? `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.4rem;margin-top:.6rem;padding-top:.5rem;border-top:1px dashed var(--border);font-size:.9rem">
        <div>
          <span class="muted">IVA (€)</span>
          ${!r.chiuso ? `<span style="display:inline-flex;gap:.25rem;margin-left:.4rem">
            <button type="button" class="btn small iva-pct" data-pct="0" style="padding:.15rem .4rem;font-size:.75rem">0%</button>
            <button type="button" class="btn small iva-pct" data-pct="4" style="padding:.15rem .4rem;font-size:.75rem">4%</button>
            <button type="button" class="btn small iva-pct" data-pct="10" style="padding:.15rem .4rem;font-size:.75rem">10%</button>
            <button type="button" class="btn small iva-pct" data-pct="22" style="padding:.15rem .4rem;font-size:.75rem">22%</button>
          </span>` : ''}
        </div>
        ${r.chiuso ? `<span>${fmtEur(c.iva)}</span>`
          : `<input class="price-input" id="inpIvaRitiro" inputmode="decimal" value="${(Number(r.iva) || 0).toLocaleString('it-IT', { minimumFractionDigits: 2 })}">`}
      </div>
    ` : ''}
    <div class="total-big" style="margin-top:.5rem">${fmtEur(c.totale)}</div>`;
  } else {
    h += `<div class="muted">Il riepilogo apparirà dopo la prima pesata.</div>`;
  }
  h += `</div>`;

  // Note
  h += `<div class="card"><h3>Note (compaiono sul PDF)</h3>
    <textarea id="note" ${r.chiuso ? 'disabled' : ''} placeholder="Facoltative">${esc(r.note)}</textarea></div>`;

  // Azioni
  const giaSuDrive = !!(r.driveFileId || r.driveLink);
  h += `<div class="card">
    ${giaSuDrive ? `
      <div style="background:#e3f4ea;border:1px solid #a3d9b8;border-radius:8px;padding:.7rem .85rem;color:#1e6340;margin-bottom:.8rem">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.4rem">
          <div>
            <b>&#9989; Già salvato su Google Drive</b><br>
            <small style="color:#2f855a">${r.pdfSalvato ? 'Ultima copia: ' + new Date(r.pdfSalvato).toLocaleString('it-IT') : 'Presente su Drive'}</small>
          </div>
          ${r.driveLink ? `<a href="${esc(r.driveLink)}" target="_blank" rel="noopener" class="btn small" style="background:#fff;color:#1e6340;border:1px solid #a3d9b8;text-decoration:none">&#128065; Apri file</a>` : ''}
        </div>
      </div>
      <button class="btn block" id="drive">&#9729; Aggiorna copia su Google Drive</button>
    ` : `
      <button class="btn primary block" id="drive">&#9729; Salva PDF su Google Drive</button>
    `}
    <div class="btn-row" style="margin-top:.6rem">
      <button class="btn" id="pdfShare">&#128228; Condividi</button>
      <button class="btn" id="pdfDown">&#11015; Scarica</button>
      <button class="btn" id="pdfView">&#128065; Anteprima</button>
    </div>
    ${saldata ? '' : `<div class="btn-row">
      <button class="btn" id="toggleChiuso">${r.chiuso ? '&#128275; Riapri ritiro' : '&#10004; Chiudi ritiro'}</button>
      <button class="btn danger" id="elimina">Elimina</button>
    </div>`}
  </div>`;

  v.innerHTML = h;

  // --- eventi ---
  $('#vaiGen')?.addEventListener('click', () => {
    const prev = nav.stack[nav.stack.length - 2];
    if (prev && prev.tipo === 'generale' && prev.id === g.id) history.back();
    else apriGenerale(g.id);
  });
  $('#btnSpostaGen')?.addEventListener('click', e => {
    e.stopPropagation();
    spostaRitiroDialog(r);
  });
  $('#modTest')?.addEventListener('click', () => modificaTestata(r));

  $$('.chip', v).forEach(ch => ch.addEventListener('click', () => {
    selMerce = ch.dataset.merce;
    $$('.chip', v).forEach(x => x.classList.toggle('active', x === ch));
    $('#peso').focus();
  }));
  $('#btnToggleTutteMerci')?.addEventListener('click', () => {
    mostraTutteMerci = !mostraTutteMerci;
    render();
  });

  $('#fPeso')?.addEventListener('submit', e => {
    e.preventDefault();
    const inp = $('#peso');
    const peso = parseNum(inp.value);
    if (!selMerce) return toast('Seleziona una merce');
    if (!(peso > 0)) { toast('Peso non valido'); inp.select(); return; }
    if (peso > 1000 && !confirm(`Confermi un collo da ${fmtKg(peso)} kg?`)) return;
    const m = getMerce(selMerce);
    if (!r.righe[selMerce]) r.righe[selMerce] = { nome: m.nome, prezzo: m.prezzo };
    r.pesate.push({ id: uid(), merceId: selMerce, peso: round3(peso), ora: nowTime() });
    save();
    const n = r.pesate.filter(p => p.merceId === selMerce).length;
    render();
    $('#peso')?.focus();
    toast(`${m.nome} – collo ${n}: ${fmtKg(peso)} kg`);
  });

  $('#undo')?.addEventListener('click', () => {
    const p = r.pesate[r.pesate.length - 1];
    if (!p) return;
    if (!confirm(`Eliminare l'ultima pesata (${r.righe[p.merceId]?.nome} ${fmtKg(p.peso)} kg)?`)) return;
    r.pesate.pop();
    pulisciRighe(r);
    save(); render();
  });

  if (!r.chiuso) $$('.weight', v).forEach(el => el.addEventListener('click', () => modificaPesata(r, el.dataset.p)));

  $$('[data-prezzo]', v).forEach(inp => inp.addEventListener('change', () => {
    const id = inp.dataset.prezzo;
    const prezzo = parseNum(inp.value);
    if (!(prezzo >= 0)) { toast('Prezzo non valido'); return render(); }
    r.righe[id].prezzo = round2(prezzo) === prezzo ? prezzo : Math.round(prezzo * 10000) / 10000;
    const m = getMerce(id);
    if (m && m.prezzo !== r.righe[id].prezzo &&
        confirm(`Aggiornare anche il prezzo di listino di "${m.nome}" a ${fmtEur(r.righe[id].prezzo)}/kg?`)) {
      cambiaPrezzoListino(m, r.righe[id].prezzo);
    }
    save(); render();
  }));

  $('#inpIvaRitiro')?.addEventListener('change', e => {
    const val = parseNum(e.target.value);
    if (!(val >= 0)) { toast('Importo IVA non valido'); return render(); }
    r.iva = round2(val);
    save(); render();
  });

  $$('.iva-pct', v).forEach(btn => btn.addEventListener('click', () => {
    const pct = Number(btn.dataset.pct) || 0;
    r.iva = pct > 0 ? round2(c.imponibile * pct / 100) : 0;
    save(); render();
    toast(pct > 0 ? `IVA ${pct}% applicata (${fmtEur(r.iva)})` : 'IVA azzerata');
  }));

  $('#note').addEventListener('change', e => { r.note = e.target.value; save(); });

  $('#drive').addEventListener('click', () => {
    if (!controllaPerPdf(r)) return;
    salvaSuDrive(r);
  });
  $('#pdfShare').addEventListener('click', async () => {
    if (!controllaPerPdf(r)) return;
    const { doc, nome } = creaPdf(r);
    const ok = await condividiFile(doc.output('blob'), nome, 'application/pdf');
    if (ok === true) toast('PDF condiviso');
  });
  $('#pdfDown').addEventListener('click', () => {
    if (!controllaPerPdf(r)) return;
    const { doc, nome } = creaPdf(r);
    doc.save(nome);
  });
  $('#pdfView').addEventListener('click', () => {
    if (!controllaPerPdf(r)) return;
    const { doc } = creaPdf(r);
    window.open(doc.output('bloburl'), '_blank');
  });

  $('#toggleChiuso')?.addEventListener('click', () => {
    r.chiuso = !r.chiuso;
    save(); render();
    toast(r.chiuso ? 'Ritiro chiuso: pesate bloccate' : 'Ritiro riaperto');
  });

  $('#elimina')?.addEventListener('click', () => {
    if (!confirm(`Eliminare definitivamente il ritiro N. ${r.numero}/${r.anno} con ${r.pesate.length} pesate?`)) return;
    S.ritiri = S.ritiri.filter(x => x !== r);
    rimuoviSeVuota(g);
    save();
    history.back();
  });
}

function pulisciRighe(r) {
  const usate = new Set(r.pesate.map(p => p.merceId));
  for (const k of Object.keys(r.righe)) if (!usate.has(k)) delete r.righe[k];
}

function modificaTestata(r) {
  dialogForm(`<h2>Modifica ritiro</h2>
    <label>Fornitore</label>
    <select name="fornitoreId">
      ${S.fornitori.map(f => `<option value="${f.id}" ${f.id === r.fornitoreId ? 'selected' : ''}>${esc(f.nome)}</option>`).join('')}
    </select>
    <label>Data</label>
    <input type="date" name="data" value="${r.data}" required>`,
    d => {
      if (d.fornitoreId !== r.fornitoreId) {
        const vecchia = getGenerale(r.generaleId);
        r.generaleId = generaleAperta(d.fornitoreId, true).id;
        r.fornitoreId = d.fornitoreId;
        rimuoviSeVuota(vecchia);
      }
      r.fornitoreSnap = { ...S.fornitori.find(f => f.id === d.fornitoreId) };
      r.data = d.data;
      save(); render();
    }, { noFocus: true });
}

function modificaPesata(r, pid) {
  const p = r.pesate.find(x => x.id === pid);
  if (!p) return;
  dialogForm(`<h2>Modifica pesata</h2>
    <p class="muted">Inserita alle ${esc(p.ora || '')}</p>
    <label>Merce</label>
    <select name="merceId">
      ${S.merci.map(m => `<option value="${m.id}" ${m.id === p.merceId ? 'selected' : ''}>${esc(m.nome)}</option>`).join('')}
      ${getMerce(p.merceId) ? '' : `<option value="${p.merceId}" selected>${esc(r.righe[p.merceId]?.nome)}</option>`}
    </select>
    <label>Peso (kg)</label>
    <input name="peso" inputmode="decimal" value="${p.peso.toLocaleString('it-IT', { maximumFractionDigits: 3 })}" required>`,
    d => {
      const peso = parseNum(d.peso);
      if (!(peso > 0)) { toast('Peso non valido'); return false; }
      p.peso = round3(peso);
      if (d.merceId !== p.merceId) {
        p.merceId = d.merceId;
        const m = getMerce(d.merceId);
        if (m && !r.righe[d.merceId]) r.righe[d.merceId] = { nome: m.nome, prezzo: m.prezzo };
        pulisciRighe(r);
      }
      save(); render();
    }, {
      onDelete: () => {
        if (!confirm('Eliminare questa pesata?')) return false;
        r.pesate = r.pesate.filter(x => x !== p);
        pulisciRighe(r);
        save(); render();
      }
    });
}

/* ---------------- Vista: conti (fatture generali) ---------------- */

function viewConti(v) {
  setTitle('Conti fornitori');
  const inv = intervalloFiltroLista();
  const inPeriodo = d => !inv || ((!inv.dal || d >= inv.dal) && (!inv.al || d <= inv.al));

  let aperte = S.generali.filter(g => !g.chiusa)
    .sort((a, b) => fornitoreDi(a).nome.localeCompare(fornitoreDi(b).nome));
  let chiuse = S.generali.filter(g => g.chiusa)
    .sort((a, b) => b.saldo.data.localeCompare(a.saldo.data) || b.numero - a.numero);

  if (nav.filtroForn) {
    aperte = aperte.filter(g => g.fornitoreId === nav.filtroForn);
    chiuse = chiuse.filter(g => g.fornitoreId === nav.filtroForn);
  }
  if (inv) {
    aperte = aperte.filter(g => inPeriodo(g.creata) || ritiriDi(g).some(r => inPeriodo(r.data)));
    chiuse = chiuse.filter(g => inPeriodo(g.saldo?.data || g.creata));
  }

  let h = (S.generali.length || S.fornitori.length) ? renderBarraFiltri() : '';
  h += `<h3 class="sez">Fatture generali aperte</h3>`;
  if (!aperte.length) {
    h += `<div class="empty">Nessun conto aperto.<br>Si apre da solo quando crei una pro forma.</div>`;
  } else {
    let totRes = 0;
    h += aperte.map(g => {
      const c = calcolaGenerale(g);
      totRes += c.residuo;
      return `<div class="list-item" data-g="${g.id}">
        <div class="main">
          <div class="title">${esc(fornitoreDi(g).nome)} <span class="badge open">aperta</span>
            ${g.driveFileId || g.driveLink ? '<span class="badge" style="background:#e3f4ea;color:#1e6340;border:1px solid #a3d9b8">&#9729; Su Drive</span>' : ''}</div>
          <div class="sub">n. ${numGen(g)} · ${c.ritiri.length} pro forma · merce ${fmtEur(c.totale)} · acconti ${fmtEur(c.totAcconti)}</div>
        </div>
        <div class="right"><div class="muted" style="font-weight:400;font-size:.75rem">da pagare</div>${fmtEur(c.residuo)}</div>
      </div>`;
    }).join('');
    if (aperte.length > 1) h += `<p class="muted" style="text-align:right">Totale da pagare: <b>${fmtEur(round2(totRes))}</b></p>`;
  }

  h += `<h3 class="sez">Fatture generali saldate</h3>`;
  if (!chiuse.length) h += `<div class="muted" style="text-align:center">Nessuna fattura generale saldata.</div>`;
  h += chiuse.map(g => {
    const c = calcolaGenerale(g);
    return `<div class="list-item" data-g="${g.id}">
      <div class="main">
        <div class="title">${esc(fornitoreDi(g).nome)} <span class="badge closed">&#128274; saldata</span>
          ${g.driveFileId || g.driveLink ? '<span class="badge" style="background:#e3f4ea;color:#1e6340;border:1px solid #a3d9b8">&#9729; Su Drive</span>' : ''}</div>
        <div class="sub">n. ${numGen(g)} del ${fmtDate(g.saldo.data)} · ${c.ritiri.length} pro forma</div>
      </div>
      <div class="right">${fmtEur(c.totale)}</div>
    </div>`;
  }).join('');

  h += `<button class="fab" id="nuovoConto" aria-label="Apri conto fornitore">+</button>`;
  v.innerHTML = h;

  bindBarraFiltri();
  $$('[data-g]', v).forEach(el => el.addEventListener('click', () => apriGenerale(el.dataset.g)));
  $('#nuovoConto').addEventListener('click', () => {
    if (!S.fornitori.length) { toast('Prima aggiungi almeno un fornitore'); return vaiTab('fornitori'); }
    dialogForm(`<h2>Nuova fattura generale</h2>
      <p class="muted">Crea una fattura generale separata per un fornitore (utile per gestire pagamenti in momenti diversi o registrare acconti).</p>
      <label>Fornitore</label>
      <select name="fornitoreId">${S.fornitori.map(f => `<option value="${f.id}">${esc(f.nome)}</option>`).join('')}</select>`,
      d => {
        const g = creaNuovaGenerale(d.fornitoreId);
        save();
        setTimeout(() => apriGenerale(g.id), 0);
      }, { okLabel: 'Crea', noFocus: true });
  });
}

function viewGenerale(v, g) {
  const c = calcolaGenerale(g);
  const f = fornitoreDi(g);
  setTitle(`Fattura generale ${numGen(g)}`);

  let h = '';
  if (g.chiusa) {
    h += `<div class="card banner-ok">&#128274; <b>Saldata il ${fmtDate(g.saldo.data)}</b>. La fattura generale e tutte le pro forma incluse sono bloccate.</div>`;
  }
  h += `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:.5rem">
      <div><h2>${esc(f.nome)}</h2>
        <div class="muted">Fattura generale n. ${numGen(g)}${g.chiusa ? ' del ' + fmtDate(g.saldo.data) : ' · aperta dal ' + fmtDate(g.creata)}</div>
        ${g.pdfSalvato ? `<div class="muted">PDF salvato il ${new Date(g.pdfSalvato).toLocaleString('it-IT')}</div>` : ''}
      </div>
      ${g.chiusa ? '<span class="badge closed">&#128274; saldata</span>' : '<span class="badge open">aperta</span>'}
    </div>
  </div>`;

  // Situazione
  h += `<div class="card"><h3>Situazione${g.chiusa ? '' : ' al ' + fmtDate(today())}</h3>
    <table class="summary">
      ${c.iva > 0
        ? `<tr><td>Imponibile merce (${c.ritiri.length} pro forma, ${fmtKg(c.kg)} kg)</td><td>${fmtEur(c.imponibile)}</td></tr>
           <tr><td>IVA</td><td>${fmtEur(c.iva)}</td></tr>
           <tr><td><b>Totale fattura</b></td><td><b>${fmtEur(c.totale)}</b></td></tr>`
        : `<tr><td>Totale merce (${c.ritiri.length} pro forma, ${fmtKg(c.kg)} kg)</td><td>${fmtEur(c.totale)}</td></tr>`}
      <tr><td>Acconti versati (${c.acconti.length})</td><td>&minus; ${fmtEur(c.totAcconti)}</td></tr>
      ${g.chiusa ? `<tr><td>Saldo versato il ${fmtDate(g.saldo.data)}</td><td>&minus; ${fmtEur(c.saldo)}</td></tr>` : ''}
    </table>
    <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:.5rem">
      <span class="muted">${g.chiusa ? (c.residuo ? 'Differenza non pagata' : 'Tutto saldato') : 'Residuo da pagare'}</span>
      <span class="total-big">${fmtEur(c.residuo)}</span>
    </div>
  </div>`;

  // Acconti
  h += `<div class="card"><h3>Acconti</h3>`;
  if (!c.acconti.length) h += `<div class="muted">Nessun acconto registrato.</div>`;
  h += c.acconti.map(a => `<div class="list-item" data-acc="${a.id}" style="padding:.6rem .8rem">
      <div class="main"><div class="title">${fmtDate(a.data)}</div><div class="sub">${esc(a.note || '')}</div></div>
      <div class="right">${fmtEur(a.importo)}</div>
    </div>`).join('');
  if (!g.chiusa) h += `<button class="btn block" id="nuovoAcc" style="margin-top:.5rem">+ Aggiungi acconto</button>`;
  h += `</div>`;

  if (g.chiusa) {
    h += `<div class="card"><h3>Saldo</h3>
      <div>Pagato il <b>${fmtDate(g.saldo.data)}</b>: <b>${fmtEur(g.saldo.importo)}</b></div>
      ${g.saldo.note ? `<div class="muted">${esc(g.saldo.note)}</div>` : ''}
    </div>`;
  }

  // Pro forma incluse
  h += `<div class="card"><h3>Pro forma incluse</h3>`;
  if (!c.ritiri.length) h += `<div class="muted">Nessuna pro forma inclusa.</div>`;
  h += c.ritiri.map(({ r, c: rc }) => `<div class="list-item" style="padding:.6rem .8rem;align-items:center">
      <div class="main" data-r="${r.id}" style="cursor:pointer">
        <div class="title">N. ${r.numero}/${r.anno} · ${fmtDate(r.data)}
          ${g.chiusa ? '' : `<span class="badge ${r.chiuso ? 'closed' : 'open'}">${r.chiuso ? 'chiusa' : 'in corso'}</span>`}
          ${r.driveFileId || r.driveLink ? '<span class="badge" style="background:#e3f4ea;color:#1e6340;border:1px solid #a3d9b8;font-size:.7rem">&#9729; Su Drive</span>' : ''}</div>
        <div class="sub">${rc.colli} colli · ${fmtKg(rc.kg)} kg</div>
      </div>
      <div class="right" style="text-align:right">
        <div>${fmtEur(rc.totale)}</div>
        ${!g.chiusa ? `<button class="btn small btn-sposta-r" data-sposta="${r.id}" style="margin-top:.35rem;padding:.2rem .55rem;font-size:.75rem;white-space:nowrap">Separa / Sposta</button>` : ''}
      </div>
    </div>`).join('');
  h += `</div>`;

  // Riepilogo per merce
  if (c.merci.length) {
    h += `<div class="card"><h3>Riepilogo per merce</h3>
      <table class="summary">
        <thead><tr><th>Merce</th><th>Colli</th><th>Kg</th><th>€/kg</th><th>Importo</th></tr></thead>
        <tbody>${c.merci.map(m => `<tr><td>${esc(m.nome)}</td><td>${m.colli}</td><td>${fmtKg(m.kg)}</td><td>${fmtEur(m.prezzo)}</td><td>${fmtEur(m.importo)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td>Totale</td><td>${c.colli}</td><td>${fmtKg(c.kg)}</td><td></td><td>${fmtEur(c.totale)}</td></tr></tfoot>
      </table>
      ${round2(c.merci.reduce((s, m) => s + m.importo, 0)) !== c.totale ? '<p class="muted">Piccole differenze di centesimi sono dovute agli arrotondamenti delle singole pro forma; fa fede il totale delle pro forma.</p>' : ''}
    </div>`;
  }

  // Dettaglio pesate di tutti i ritiri
  if (c.ritiri.some(({ r }) => r.pesate.length)) {
    h += `<div class="card"><h3>Dettaglio pesate dei ritiri</h3>`;
    for (const { r, c: rc } of c.ritiri) {
      if (!rc.righe.length) continue;
      h += `<div style="margin:.8rem 0 .3rem;padding-top:.4rem;border-top:1px solid var(--border)">
        <b>N. ${r.numero}/${r.anno} del ${fmtDate(r.data)}</b>
        <span class="muted">· ${rc.colli} colli · ${fmtKg(rc.kg)} kg · ${fmtEur(rc.totale)}</span>
      </div>`;
      for (const riga of rc.righe) {
        h += `<div style="margin:.4rem 0 .2rem;font-size:.9rem"><b>${esc(riga.nome)}</b>
          <span class="muted">· ${riga.pesate.length} colli · ${fmtKg(riga.kg)} kg</span></div>
          <div class="weights">
            ${riga.pesate.map((p, i) => `<span class="weight"><small>${i + 1})</small>${fmtKg(p.peso)}</span>`).join('')}
          </div>`;
      }
    }
    h += `</div>`;
  }

  // Azioni
  const gSuDrive = !!(g.driveFileId || g.driveLink);
  h += `<div class="card">
    ${gSuDrive ? `
      <div style="background:#e3f4ea;border:1px solid #a3d9b8;border-radius:8px;padding:.7rem .85rem;color:#1e6340;margin-bottom:.8rem">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.4rem">
          <div>
            <b>&#9989; Già salvato su Google Drive</b><br>
            <small style="color:#2f855a">${g.pdfSalvato ? 'Ultima copia: ' + new Date(g.pdfSalvato).toLocaleString('it-IT') : 'Presente su Drive'}</small>
          </div>
          ${g.driveLink ? `<a href="${esc(g.driveLink)}" target="_blank" rel="noopener" class="btn small" style="background:#fff;color:#1e6340;border:1px solid #a3d9b8;text-decoration:none">&#128065; Apri file</a>` : ''}
        </div>
      </div>
      <button class="btn block" id="gDrive">&#9729; Aggiorna copia su Google Drive</button>
    ` : `
      <button class="btn primary block" id="gDrive">&#9729; Salva PDF su Google Drive</button>
    `}
    <div class="btn-row" style="margin-top:.6rem">
      <button class="btn" id="gShare">&#128228; Condividi</button>
      <button class="btn" id="gDown">&#11015; Scarica</button>
      <button class="btn" id="gView">&#128065; Anteprima</button>
    </div>
    ${g.chiusa
      ? `<div class="btn-row"><button class="btn" id="gDriveTutti">&#9729; Aggiorna su Drive anche tutte le pro forma</button></div>
         <div class="btn-row"><button class="btn danger" id="gAnnulla">Annulla saldo</button></div>`
      : `<div class="btn-row"><button class="btn primary" id="gSaldo" style="background:var(--ok);border-color:var(--ok)">&#10004; Registra saldo e chiudi</button></div>
         ${!c.ritiri.length && !c.acconti.length ? `<div class="btn-row"><button class="btn danger" id="gElimina">Elimina fattura generale vuota</button></div>` : ''}`}
  </div>`;

  v.innerHTML = h;

  $$('[data-r]', v).forEach(el => el.addEventListener('click', () => apriRitiro(el.dataset.r)));
  $$('.btn-sposta-r', v).forEach(btn => btn.addEventListener('click', e => {
    e.stopPropagation();
    const r = getRitiro(btn.dataset.sposta);
    if (r) spostaRitiroDialog(r);
  }));
  $('#gElimina')?.addEventListener('click', () => {
    if (!confirm(`Eliminare la fattura generale ${numGen(g)}?`)) return;
    S.generali = S.generali.filter(x => x !== g);
    save();
    toast('Fattura generale eliminata');
    history.back();
  });
  if (!g.chiusa) $$('[data-acc]', v).forEach(el => el.addEventListener('click', () => formAcconto(g, g.acconti.find(a => a.id === el.dataset.acc))));
  $('#nuovoAcc')?.addEventListener('click', () => formAcconto(g, null));
  $('#gSaldo')?.addEventListener('click', () => formSaldo(g));
  $('#gAnnulla')?.addEventListener('click', () => annullaSaldo(g));

  const okPdf = () => {
    if (!S.azienda.ragioneSociale) { alert('Imposta prima la tua ragione sociale in Impostazioni.'); return false; }
    return true;
  };
  $('#gDrive').addEventListener('click', () => {
    if (!okPdf()) return;
    salvaSuDrive(g, () => creaPdfGenerale(g), $('#gDrive'));
  });
  $('#gShare').addEventListener('click', () => {
    if (!okPdf()) return;
    const { doc, nome } = creaPdfGenerale(g);
    condividiFile(doc.output('blob'), nome, 'application/pdf');
  });
  $('#gDown').addEventListener('click', () => { if (okPdf()) { const { doc, nome } = creaPdfGenerale(g); doc.save(nome); } });
  $('#gView').addEventListener('click', () => { if (okPdf()) window.open(creaPdfGenerale(g).doc.output('bloburl'), '_blank'); });
  $('#gDriveTutti')?.addEventListener('click', () => { if (okPdf()) salvaTuttiSuDrive(g, $('#gDriveTutti')); });
}

function formAcconto(g, a) {
  dialogForm(`<h2>${a ? 'Modifica acconto' : 'Nuovo acconto'}</h2>
    <p class="muted">${esc(fornitoreDi(g).nome)} · fattura generale ${numGen(g)}</p>
    <label>Data</label>
    <input type="date" name="data" value="${a ? a.data : today()}" required>
    <label>Importo (€)</label>
    <input name="importo" inputmode="decimal" value="${a ? a.importo.toLocaleString('it-IT', { minimumFractionDigits: 2 }) : ''}" placeholder="0,00" required>
    <label>Note</label>
    <input name="note" value="${esc(a?.note)}" placeholder="es. contanti, bonifico, assegno">`,
    d => {
      const importo = parseNum(d.importo);
      if (!(importo > 0)) { toast('Importo non valido'); return false; }
      const dati = { data: d.data, importo: round2(importo), note: d.note.trim() };
      if (a) Object.assign(a, dati);
      else g.acconti.push({ id: uid(), ...dati });
      save(); render();
      toast(a ? 'Acconto modificato' : 'Acconto registrato');
    }, {
      noFocus: true,
      onDelete: a ? () => {
        if (!confirm(`Eliminare l'acconto del ${fmtDate(a.data)} di ${fmtEur(a.importo)}?`)) return false;
        g.acconti = g.acconti.filter(x => x !== a);
        save(); render();
      } : null
    });
}

function formSaldo(g) {
  const rit = ritiriDi(g);
  if (!rit.length) return alert('Questa fattura generale non contiene pro forma da saldare.');
  const ultima = rit[rit.length - 1].data;
  dialogForm(`<h2>Registra saldo</h2>
    <p class="muted">${esc(fornitoreDi(g).nome)} · fattura generale ${numGen(g)}</p>
    <label>Data del saldo *</label>
    <input type="date" name="data" value="${today()}" required>
    <label>Includi le pro forma fino al</label>
    <input type="date" name="fino" value="${ultima}" required>
    <label>Importo pagato a saldo (€)</label>
    <input name="importo" inputmode="decimal" placeholder="vuoto = tutto il residuo">
    <label>Note</label>
    <input name="note" placeholder="es. bonifico, assegno n. ...">
    <p class="muted">Le pro forma con data successiva passeranno automaticamente alla nuova fattura generale.</p>`,
    d => {
      const incl = rit.filter(r => r.data <= d.fino);
      const escl = rit.filter(r => r.data > d.fino);
      if (!incl.length) { alert('Nessuna pro forma fino a quella data.'); return false; }
      const tot = round2(incl.reduce((s, r) => s + calcola(r).totale, 0));
      const acc = round2(g.acconti.reduce((s, a) => s + a.importo, 0));
      const residuo = round2(tot - acc);
      const importo = d.importo.trim() ? parseNum(d.importo) : residuo;
      if (!Number.isFinite(importo)) { toast('Importo non valido'); return false; }
      const diff = round2(residuo - importo);
      const aperte = incl.filter(r => !r.chiuso).length;
      let msg = `SALDO fattura generale ${numGen(g)}\n${fornitoreDi(g).nome}\n\n` +
        `${incl.length} pro forma: ${fmtEur(tot)}\nAcconti: − ${fmtEur(acc)}\nSaldo del ${fmtDate(d.data)}: − ${fmtEur(importo)}`;
      if (diff) msg += `\n\n⚠ Differenza non pagata: ${fmtEur(diff)}`;
      if (aperte) msg += `\n\n${aperte} pro forma ancora aperte verranno chiuse.`;
      if (escl.length) msg += `\n\n${escl.length} pro forma successive al ${fmtDate(d.fino)} passeranno alla nuova fattura generale.`;
      msg += '\n\nDopo il saldo la fattura generale e tutte le pro forma incluse saranno BLOCCATE. Confermi?';
      if (!confirm(msg)) return false;

      g.saldo = { data: d.data, importo: round2(importo), note: d.note.trim(), fino: d.fino };
      g.chiusa = true;
      g.fornitoreSnap = { ...fornitoreDi(g) };
      incl.forEach(r => { r.chiuso = true; r.fornitoreSnap = { ...fornitoreDi(r) }; });
      if (escl.length) {
        const nuova = generaleAperta(g.fornitoreId, true);
        escl.forEach(r => { r.generaleId = nuova.id; });
      }
      save(); render();
      toast('Saldo registrato ✔');
    }, { okLabel: 'Registra saldo', noFocus: true });
}

function annullaSaldo(g) {
  const ultima = S.generali.filter(x => x.fornitoreId === g.fornitoreId && x.chiusa)
    .sort((a, b) => b.saldo.data.localeCompare(a.saldo.data) || b.numero - a.numero)[0];
  if (ultima !== g) return alert(`Si può annullare solo l'ultimo saldo di questo fornitore (fattura generale ${numGen(ultima)}).`);
  const aperta = generaleAperta(g.fornitoreId);
  let msg = `Annullare il saldo della fattura generale ${numGen(g)}?\nLa fattura generale e le sue pro forma torneranno modificabili.`;
  if (aperta) msg += `\n\nLa fattura generale aperta ${numGen(aperta)} (${ritiriDi(aperta).length} pro forma, ${aperta.acconti.length} acconti) verrà unita a questa.`;
  if (!confirm(msg)) return;
  if (aperta) {
    ritiriDi(aperta).forEach(r => { r.generaleId = g.id; });
    g.acconti.push(...aperta.acconti);
    S.generali = S.generali.filter(x => x !== aperta);
  }
  g.chiusa = false;
  g.saldo = null;
  save(); render();
  toast('Saldo annullato');
}

/* ---------------- Vista: Report e Statistiche ---------------- */

const statsState = {
  periodo: 'mese_corrente',
  dal: '',
  al: '',
  fornitoreId: '',
  merceId: '',
  metricaGrafico: 'kg' // 'kg' | 'speso'
};

const CHART_COLORS = ['#b7791f', '#2f855a', '#2b6cb0', '#c05621', '#805ad5', '#d69e2e', '#718096'];

const NOMI_MESI = ['Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno', 'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre'];
function fmtMeseAnno(ym) {
  if (!ym) return '';
  const [y, m] = ym.split('-');
  const idx = Number(m) - 1;
  return `${NOMI_MESI[idx] || m} ${y}`;
}

function calcolaIntervalloStats(periodo) {
  const d = new Date();
  const y = d.getFullYear();
  const m = d.getMonth();
  const pad = n => String(n).padStart(2, '0');
  if (periodo === 'mese_corrente') {
    const primo = `${y}-${pad(m + 1)}-01`;
    const ultimoGiorno = new Date(y, m + 1, 0).getDate();
    return { dal: primo, al: `${y}-${pad(m + 1)}-${pad(ultimoGiorno)}`, etichetta: `Questo mese (${pad(m + 1)}/${y})` };
  }
  if (periodo === 'mese_scorso') {
    const prev = new Date(y, m - 1, 1);
    const py = prev.getFullYear();
    const pm = prev.getMonth();
    const ultimoGiorno = new Date(py, pm + 1, 0).getDate();
    return {
      dal: `${py}-${pad(pm + 1)}-01`,
      al: `${py}-${pad(pm + 1)}-${pad(ultimoGiorno)}`,
      etichetta: `Mese scorso (${pad(pm + 1)}/${py})`
    };
  }
  if (periodo === 'anno_corrente') {
    return {
      dal: `${y}-01-01`,
      al: `${y}-12-31`,
      etichetta: `Anno ${y}`
    };
  }
  if (periodo === 'custom') {
    const dal = statsState.dal || `${y}-01-01`;
    const al = statsState.al || today();
    return {
      dal,
      al,
      etichetta: `Dal ${fmtDate(dal)} al ${fmtDate(al)}`
    };
  }
  // 'tutto'
  return { dal: '1970-01-01', al: '2099-12-31', etichetta: 'Tutto lo storico' };
}

function calcolaStatistiche(dal, al, fornitoreId, merceId = '') {
  const ritiriPeriodo = S.ritiri.filter(r => (!dal || r.data >= dal) && (!al || r.data <= al));

  let periodoSpeso = 0, periodoKg = 0, periodoColli = 0;
  for (const r of ritiriPeriodo) {
    const c = calcola(r);
    periodoSpeso += c.totale;
    periodoKg += c.kg;
    periodoColli += c.colli;
  }
  periodoSpeso = round2(periodoSpeso);
  periodoKg = round3(periodoKg);

  const ritiriForn = fornitoreId ? ritiriPeriodo.filter(r => r.fornitoreId === fornitoreId) : ritiriPeriodo;

  let totSpeso = 0, totKg = 0, totColli = 0, ritiriCount = 0;
  const perFornitore = new Map();
  const perMerce = new Map();
  const perMese = new Map();

  for (const r of ritiriForn) {
    const c = calcola(r);
    const righeTarget = merceId ? c.righe.filter(riga => riga.merceId === merceId) : c.righe;
    if (merceId && !righeTarget.length) continue;

    ritiriCount++;
    const rSpeso = merceId
      ? round2(righeTarget.reduce((s, x) => s + x.importo, 0))
      : c.totale;
    const rKg = merceId
      ? round3(righeTarget.reduce((s, x) => s + x.kg, 0))
      : c.kg;
    const rColli = merceId
      ? righeTarget.reduce((s, x) => s + x.pesate.length, 0)
      : c.colli;

    totSpeso += rSpeso;
    totKg += rKg;
    totColli += rColli;

    const fid = r.fornitoreId || 'anonimo';
    if (!perFornitore.has(fid)) {
      const fObj = fornitoreDi(r);
      perFornitore.set(fid, {
        id: fid,
        nome: fObj.nome || '(fornitore eliminato)',
        fornitore: fObj,
        ritiriCount: 0,
        colli: 0,
        kg: 0,
        speso: 0,
        merci: new Map()
      });
    }
    const fData = perFornitore.get(fid);
    fData.ritiriCount++;
    fData.colli += rColli;
    fData.kg += rKg;
    fData.speso += rSpeso;

    const ym = (r.data || '').slice(0, 7);
    if (ym && !perMese.has(ym)) {
      perMese.set(ym, { ym, ritiriCount: 0, colli: 0, kg: 0, speso: 0, merci: new Map() });
    }
    const ymData = ym ? perMese.get(ym) : null;
    if (ymData) {
      ymData.ritiriCount++;
      ymData.colli += rColli;
      ymData.kg += rKg;
      ymData.speso += rSpeso;
    }

    for (const riga of righeTarget) {
      if (!perMerce.has(riga.merceId)) {
        perMerce.set(riga.merceId, {
          id: riga.merceId,
          nome: riga.nome,
          colli: 0,
          kg: 0,
          speso: 0,
          fornitori: new Set()
        });
      }
      const mData = perMerce.get(riga.merceId);
      mData.colli += riga.pesate.length;
      mData.kg += riga.kg;
      mData.speso += riga.importo;
      if (r.fornitoreId) mData.fornitori.add(r.fornitoreId);

      if (!fData.merci.has(riga.merceId)) {
        fData.merci.set(riga.merceId, {
          id: riga.merceId,
          nome: riga.nome,
          colli: 0,
          kg: 0,
          speso: 0
        });
      }
      const fm = fData.merci.get(riga.merceId);
      fm.colli += riga.pesate.length;
      fm.kg += riga.kg;
      fm.speso += riga.importo;

      if (ymData) {
        if (!ymData.merci.has(riga.merceId)) {
          ymData.merci.set(riga.merceId, { id: riga.merceId, nome: riga.nome, kg: 0, speso: 0, colli: 0 });
        }
        const ymm = ymData.merci.get(riga.merceId);
        ymm.kg += riga.kg;
        ymm.speso += riga.importo;
        ymm.colli += riga.pesate.length;
      }
    }
  }

  totSpeso = round2(totSpeso);
  totKg = round3(totKg);

  const listaFornitori = [...perFornitore.values()].map(f => {
    f.kg = round3(f.kg);
    f.speso = round2(f.speso);
    f.percSpeso = totSpeso > 0 ? round2((f.speso / totSpeso) * 100) : 0;
    f.percKg = totKg > 0 ? round2((f.kg / totKg) * 100) : 0;
    f.percSuPeriodoTotale = periodoSpeso > 0 ? round2((f.speso / periodoSpeso) * 100) : 0;
    f.prezzoMedio = f.kg > 0 ? round2(f.speso / f.kg) : 0;
    f.listaMerci = [...f.merci.values()].map(m => {
      m.kg = round3(m.kg);
      m.speso = round2(m.speso);
      m.percKg = f.kg > 0 ? round2((m.kg / f.kg) * 100) : 0;
      m.percSpeso = f.speso > 0 ? round2((m.speso / f.speso) * 100) : 0;
      m.prezzoMedio = m.kg > 0 ? round2(m.speso / m.kg) : 0;
      return m;
    }).sort((a, b) => b.kg - a.kg);
    return f;
  }).sort((a, b) => b.speso - a.speso);

  const listaMerci = [...perMerce.values()].map(m => {
    m.kg = round3(m.kg);
    m.speso = round2(m.speso);
    m.percKg = totKg > 0 ? round2((m.kg / totKg) * 100) : 0;
    m.percSpeso = totSpeso > 0 ? round2((m.speso / totSpeso) * 100) : 0;
    m.prezzoMedio = m.kg > 0 ? round2(m.speso / m.kg) : 0;
    m.numFornitori = m.fornitori.size;
    return m;
  }).sort((a, b) => b.kg - a.kg);

  const listaMesi = [...perMese.values()].map(m => {
    m.kg = round3(m.kg);
    m.speso = round2(m.speso);
    m.prezzoMedio = m.kg > 0 ? round2(m.speso / m.kg) : 0;
    m.listaMerci = [...m.merci.values()].map(mm => {
      mm.kg = round3(mm.kg);
      mm.speso = round2(mm.speso);
      return mm;
    }).sort((a, b) => b.kg - a.kg);
    m.topMerce = m.listaMerci[0] || null;
    return m;
  }).sort((a, b) => a.ym.localeCompare(b.ym));

  const prezzoMedioGenerale = totKg > 0 ? round2(totSpeso / totKg) : 0;

  return {
    ritiriCount,
    totSpeso,
    totKg,
    totColli,
    prezzoMedioGenerale,
    periodoSpeso,
    periodoKg,
    periodoColli,
    fornitori: listaFornitori,
    merci: listaMerci,
    mesi: listaMesi
  };
}

function renderGraficoMensile(st) {
  if (!st.mesi.length) return '';
  const metrica = statsState.metricaGrafico === 'speso' ? 'speso' : 'kg';
  const topMerci = st.merci.slice(0, 6);
  const topIds = new Set(topMerci.map(m => m.id));
  const serie = topMerci.map((m, i) => ({
    id: m.id,
    nome: m.nome,
    color: CHART_COLORS[i % CHART_COLORS.length]
  }));
  if (st.merci.length > 6) {
    serie.push({ id: '__altre__', nome: 'Altre merci', color: CHART_COLORS[6] });
  }

  const maxVal = Math.max(1, ...st.mesi.map(m => (metrica === 'speso' ? m.speso : m.kg)));
  const mesiBrevi = ['Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu', 'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'];

  let h = `<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.4rem;margin:.4rem 0 .6rem">
    <span class="muted" style="font-size:.82rem">Turnover mensile per merce:</span>
    <div style="display:inline-flex;gap:.25rem">
      <button type="button" class="btn small ${metrica === 'kg' ? 'primary' : ''}" data-metrica="kg" style="padding:.2rem .55rem;font-size:.78rem">Peso (kg)</button>
      <button type="button" class="btn small ${metrica === 'speso' ? 'primary' : ''}" data-metrica="speso" style="padding:.2rem .55rem;font-size:.78rem">Spesa (€)</button>
    </div>
  </div>`;

  h += `<div style="overflow-x:auto;padding-bottom:.25rem">
    <div style="display:flex;align-items:flex-end;gap:8px;min-width:${Math.max(260, st.mesi.length * 46)}px;height:155px;padding:18px 4px 4px;border-bottom:1px solid var(--border);background:linear-gradient(to top, rgba(0,0,0,0.02) 1px, transparent 1px);background-size:100% 34px">`;

  st.mesi.forEach(m => {
    const valTot = metrica === 'speso' ? m.speso : m.kg;
    const hPct = Math.max(2, Math.round((valTot / maxVal) * 100));
    const [yy, mm] = m.ym.split('-');
    const lblMese = `${mesiBrevi[Number(mm) - 1] || mm} '${yy.slice(2)}`;
    const lblVal = metrica === 'speso' ? `${Math.round(valTot)}€` : `${Math.round(valTot)}kg`;

    // Calcola segmenti per merce
    let segs = [];
    let altreVal = 0;
    for (const mmItem of m.listaMerci) {
      const v = metrica === 'speso' ? mmItem.speso : mmItem.kg;
      if (topIds.has(mmItem.id)) {
        const sIdx = serie.findIndex(s => s.id === mmItem.id);
        segs.push({ nome: mmItem.nome, val: v, color: serie[sIdx].color });
      } else {
        altreVal += v;
      }
    }
    if (altreVal > 0) segs.push({ nome: 'Altre merci', val: altreVal, color: CHART_COLORS[6] });

    const sumSeg = segs.reduce((s, x) => s + x.val, 0) || valTot || 1;
    h += `<div style="flex:1;min-width:34px;display:flex;flex-direction:column;align-items:center;height:100%;justify-content:flex-end">
      <div style="font-size:.68rem;color:var(--muted);margin-bottom:2px;white-space:nowrap">${lblVal}</div>
      <div style="width:100%;max-width:32px;height:${hPct}%;display:flex;flex-direction:column-reverse;border-radius:4px 4px 0 0;overflow:hidden;background:#eee" title="${esc(fmtMeseAnno(m.ym))}: ${metrica === 'speso' ? fmtEur(valTot) : fmtKg(valTot) + ' kg'}">
        ${segs.map(seg => {
          const segPct = (seg.val / sumSeg) * 100;
          return `<div style="height:${segPct}%;background:${seg.color};width:100%" title="${esc(seg.nome)}: ${metrica === 'speso' ? fmtEur(seg.val) : fmtKg(seg.val) + ' kg'}"></div>`;
        }).join('')}
      </div>
    </div>`;
  });

  h += `</div><div style="display:flex;gap:8px;min-width:${Math.max(260, st.mesi.length * 46)}px;padding:4px 4px 0">`;
  st.mesi.forEach(m => {
    const [yy, mm] = m.ym.split('-');
    const lblMese = `${mesiBrevi[Number(mm) - 1] || mm} '${yy.slice(2)}`;
    h += `<div style="flex:1;min-width:34px;text-align:center;font-size:.7rem;color:var(--muted)">${lblMese}</div>`;
  });
  h += `</div></div>`;

  // Legenda colori
  if (serie.length) {
    h += `<div style="display:flex;flex-wrap:wrap;gap:.45rem .8rem;margin-top:.6rem;font-size:.76rem;color:var(--muted)">
      ${serie.map(s => `<span style="display:inline-flex;align-items:center;gap:.3rem">
        <span style="width:10px;height:10px;border-radius:2px;background:${s.color};display:inline-block"></span>
        ${esc(s.nome)}
      </span>`).join('')}
    </div>`;
  }
  return h;
}

function viewStats(v) {
  setTitle('Report & Statistiche');
  const intervallo = calcolaIntervalloStats(statsState.periodo);
  const st = calcolaStatistiche(intervallo.dal, intervallo.al, statsState.fornitoreId, statsState.merceId);
  const fornitoreSelezionato = statsState.fornitoreId ? S.fornitori.find(f => f.id === statsState.fornitoreId) : null;
  const merceSelezionata = statsState.merceId ? getMerce(statsState.merceId) : null;
  const merciDisponibili = fornitoreSelezionato
    ? S.merci.filter(m => !m.fornitoriIds?.length || m.fornitoriIds.includes(fornitoreSelezionato.id) || m.id === statsState.merceId)
    : S.merci;

  let h = '';

  // Filtri periodo, fornitore e merce
  h += `<div class="card">
    <div style="display:flex;gap:.5rem;flex-wrap:wrap;align-items:flex-end">
      <div style="flex:1;min-width:130px">
        <label>Periodo</label>
        <select id="selPeriodoStats">
          <option value="mese_corrente" ${statsState.periodo === 'mese_corrente' ? 'selected' : ''}>Questo mese</option>
          <option value="mese_scorso" ${statsState.periodo === 'mese_scorso' ? 'selected' : ''}>Mese scorso</option>
          <option value="anno_corrente" ${statsState.periodo === 'anno_corrente' ? 'selected' : ''}>Anno in corso</option>
          <option value="tutto" ${statsState.periodo === 'tutto' ? 'selected' : ''}>Tutto lo storico</option>
          <option value="custom" ${statsState.periodo === 'custom' ? 'selected' : ''}>Personalizzato…</option>
        </select>
      </div>
      <div style="flex:1;min-width:140px">
        <label>Filtra Fornitore</label>
        <select id="selFornitoreStats">
          <option value="">Tutti i fornitori</option>
          ${[...S.fornitori].sort((a, b) => a.nome.localeCompare(b.nome)).map(f => `<option value="${f.id}" ${statsState.fornitoreId === f.id ? 'selected' : ''}>${esc(f.nome)}</option>`).join('')}
        </select>
      </div>
      <div style="flex:1;min-width:140px">
        <label>Filtra Merce</label>
        <select id="selMerceStats">
          <option value="">Tutte le merci</option>
          ${[...merciDisponibili].sort((a, b) => a.nome.localeCompare(b.nome)).map(m => `<option value="${m.id}" ${statsState.merceId === m.id ? 'selected' : ''}>${esc(m.nome)}</option>`).join('')}
        </select>
      </div>
    </div>`;

  if (statsState.periodo === 'custom') {
    h += `<div style="display:flex;gap:.5rem;margin-top:.6rem">
      <div style="flex:1"><label>Dal</label><input type="date" id="inpDalStats" value="${esc(intervallo.dal)}"></div>
      <div style="flex:1"><label>Al</label><input type="date" id="inpAlStats" value="${esc(intervallo.al)}"></div>
    </div>`;
  }
  if (statsState.fornitoreId || statsState.merceId) {
    h += `<div style="text-align:right;margin-top:.5rem"><button type="button" class="btn small" id="btnResetStats">Mostra tutti (azzera filtri)</button></div>`;
  }
  h += `</div>`;

  // KPI Grid
  h += `<div class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">Totale Speso</div>
      <div class="kpi-val">${fmtEur(st.totSpeso)}</div>
      <div class="kpi-sub">${st.ritiriCount} ritiri</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Totale Ritirato</div>
      <div class="kpi-val">${fmtKg(st.totKg)} <span style="font-size:.8rem;font-weight:normal">kg</span></div>
      <div class="kpi-sub">${st.totColli} colli pesati</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Prezzo Medio</div>
      <div class="kpi-val">${fmtEur(st.prezzoMedioGenerale)}</div>
      <div class="kpi-sub">al kg ponderato</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Periodo</div>
      <div class="kpi-val" style="font-size:1.05rem;padding-top:.15rem">${esc(intervallo.etichetta)}</div>
      <div class="kpi-sub">${fornitoreSelezionato ? esc(fornitoreSelezionato.nome) : 'Tutti i fornitori'}${merceSelezionata ? ' · ' + esc(merceSelezionata.nome) : ''}</div>
    </div>
  </div>`;

  if (!st.ritiriCount) {
    h += `<div class="empty">Nessun ritiro registrato per questo periodo e filtro.<br>Seleziona un periodo differente o rimuovi i filtri.</div>`;
    v.innerHTML = h;
    bindStatsEvents(v, intervallo, st, fornitoreSelezionato, merceSelezionata);
    return;
  }

  // 1. Quadro Fornitori
  if (!fornitoreSelezionato) {
    h += `<div class="card">
      <h2>&#128666; Quadro Fornitori (${st.fornitori.length})</h2>
      <p class="muted" style="margin-bottom:.8rem">Totale pagato, quantità di merce ritirata e quota percentuale sul totale (tocca un fornitore per filtrarlo):</p>`;

    st.fornitori.forEach(f => {
      h += `<div class="stat-item" data-stat-forn="${f.id}" style="cursor:pointer">
        <div class="stat-item-header">
          <span>${esc(f.nome)}</span>
          <span style="color:var(--primary-dark)">${fmtEur(f.speso)} <span style="font-size:.8rem;color:var(--muted)">(${f.percSpeso}%)</span></span>
        </div>
        <div class="stat-bar-bg"><div class="stat-bar-fill" style="width:${f.percSpeso}%"></div></div>
        <div class="stat-item-sub">
          <span>${fmtKg(f.kg)} kg (${f.percKg}% peso) · ${f.colli} colli · ${f.ritiriCount} ritiri</span>
          <span>Medio: ${fmtEur(f.prezzoMedio)}/kg</span>
        </div>
        ${f.listaMerci.length ? `
          <div style="margin-top:.45rem;padding-top:.4rem;border-top:1px dashed #e5e5e5;font-size:.78rem;color:var(--muted)">
            <b>Merci fornite:</b> ${f.listaMerci.map(m => `${esc(m.nome)}: ${fmtKg(m.kg)} kg (${fmtEur(m.speso)})`).join(' · ')}
          </div>
        ` : ''}
      </div>`;
    });
    h += `</div>`;
  } else {
    // Singolo fornitore selezionato
    const fData = st.fornitori[0];
    h += `<div class="card">
      <h2>&#128666; Dettaglio Fornitore: ${esc(fornitoreSelezionato.nome)}</h2>
      <div style="background:var(--bg);padding:.7rem;border-radius:8px;margin-bottom:.2rem;font-size:.85rem">
        <b>Incidenza su spesa globale periodo:</b> ${fData ? fData.percSuPeriodoTotale : 0}% (${fmtEur(st.totSpeso)} su ${fmtEur(st.periodoSpeso)})<br>
        <b>Incidenza su peso globale periodo:</b> ${st.periodoKg > 0 ? round2((st.totKg / st.periodoKg) * 100) : 0}% (${fmtKg(st.totKg)} kg su ${fmtKg(st.periodoKg)} kg)
      </div>
    </div>`;
  }

  // 2. Quadro Merci / Formaggi
  h += `<div class="card">
    <h2>&#129472; ${fornitoreSelezionato ? 'Merci ritirate dal fornitore' : 'Ripartizione per Tipo di Merce'} (${st.merci.length})</h2>
    <p class="muted" style="margin-bottom:.8rem">Quantità ritirata per articolo e incidenza sul totale (tocca una merce per vedere il suo andamento):</p>`;

  st.merci.forEach(m => {
    h += `<div class="stat-item" data-stat-merce="${m.id}" style="cursor:pointer">
      <div class="stat-item-header">
        <span>${esc(m.nome)}</span>
        <span style="color:var(--primary-dark)">${fmtKg(m.kg)} kg <span style="font-size:.8rem;color:var(--muted)">(${m.percKg}%)</span></span>
      </div>
      <div class="stat-bar-bg"><div class="stat-bar-fill" style="width:${m.percKg}%;background:#2f855a"></div></div>
      <div class="stat-item-sub">
        <span>${fmtEur(m.speso)} (${m.percSpeso}% spesa) · ${m.colli} colli</span>
        <span>Medio: ${fmtEur(m.prezzoMedio)}/kg</span>
      </div>
    </div>`;
  });
  h += `</div>`;

  // 3. Grafico & Andamento Mensile
  if (st.mesi.length) {
    h += `<div class="card">
      <h2>&#128200; Grafico &amp; Andamento Mensile</h2>
      ${renderGraficoMensile(st)}
      <table class="table" style="margin-top:.8rem">
        <thead>
          <tr>
            <th>Mese</th>
            <th>Merce principale</th>
            <th style="text-align:right">Kg</th>
            <th style="text-align:right">Spesa</th>
          </tr>
        </thead>
        <tbody>
          ${st.mesi.map(m => `
            <tr>
              <td><b>${esc(fmtMeseAnno(m.ym))}</b><div class="muted" style="font-size:.72rem">${m.ritiriCount} ritiri · ${m.colli} colli</div></td>
              <td style="font-size:.8rem">${m.topMerce ? `${esc(m.topMerce.nome)}<div class="muted" style="font-size:.72rem">${fmtKg(m.topMerce.kg)} kg</div>` : '–'}</td>
              <td style="text-align:right">${fmtKg(m.kg)}</td>
              <td style="text-align:right"><b>${fmtEur(m.speso)}</b></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>`;
  }

  // Azioni PDF
  h += `<div class="card">
    <h2>&#128196; Esporta Report</h2>
    <p class="muted">Scarica o condividi il prospetto completo riassuntivo in formato PDF (tabella fornitori, merci e medie ponderate).</p>
    <div class="btn-row" style="margin-top:.8rem">
      <button class="btn primary" id="btnScaricaReport">&#11015; Scarica PDF</button>
      <button class="btn" id="btnCondividiReport">&#128228; Condividi</button>
      <button class="btn" id="btnAnteprimaReport">&#128065; Anteprima</button>
    </div>
  </div>`;

  v.innerHTML = h;
  bindStatsEvents(v, intervallo, st, fornitoreSelezionato, merceSelezionata);
}

function bindStatsEvents(v, intervallo, st, fornitoreSelezionato, merceSelezionata) {
  $('#selPeriodoStats')?.addEventListener('change', e => {
    statsState.periodo = e.target.value;
    if (statsState.periodo === 'custom') {
      const d = new Date();
      statsState.dal = `${d.getFullYear()}-01-01`;
      statsState.al = today();
    }
    render();
  });

  $('#selFornitoreStats')?.addEventListener('change', e => {
    statsState.fornitoreId = e.target.value;
    render();
  });

  $('#selMerceStats')?.addEventListener('change', e => {
    statsState.merceId = e.target.value;
    render();
  });

  $('#btnResetStats')?.addEventListener('click', () => {
    statsState.fornitoreId = '';
    statsState.merceId = '';
    render();
  });

  $$('[data-metrica]', v).forEach(btn => btn.addEventListener('click', () => {
    statsState.metricaGrafico = btn.dataset.metrica;
    render();
  }));

  $$('[data-stat-forn]', v).forEach(el => el.addEventListener('click', () => {
    statsState.fornitoreId = el.dataset.statForn;
    render();
  }));

  $$('[data-stat-merce]', v).forEach(el => el.addEventListener('click', () => {
    statsState.merceId = statsState.merceId === el.dataset.statMerce ? '' : el.dataset.statMerce;
    render();
  }));

  $('#inpDalStats')?.addEventListener('change', e => {
    statsState.dal = e.target.value;
    render();
  });

  $('#inpAlStats')?.addEventListener('change', e => {
    statsState.al = e.target.value;
    render();
  });

  $('#btnScaricaReport')?.addEventListener('click', () => {
    const { doc, nome } = creaPdfReport(intervallo, st, fornitoreSelezionato, merceSelezionata);
    doc.save(nome);
  });

  $('#btnCondividiReport')?.addEventListener('click', async () => {
    const { doc, nome } = creaPdfReport(intervallo, st, fornitoreSelezionato, merceSelezionata);
    const ok = await condividiFile(doc.output('blob'), nome, 'application/pdf');
    if (ok === true) toast('Report condiviso');
  });

  $('#btnAnteprimaReport')?.addEventListener('click', () => {
    const { doc } = creaPdfReport(intervallo, st, fornitoreSelezionato, merceSelezionata);
    window.open(doc.output('bloburl'), '_blank');
  });
}

/* ---------------- Vista: merci ---------------- */

function cambiaPrezzoListino(m, prezzo) {
  m.prezzo = prezzo;
  m.storico = m.storico || [];
  const t = today();
  const ultimo = m.storico[m.storico.length - 1];
  if (ultimo && ultimo.dal === t) ultimo.prezzo = prezzo;
  else m.storico.push({ dal: t, prezzo });
}

function viewMerci(v) {
  setTitle('Merci e prezzi');
  let h = '';
  if (!S.merci.length) h += `<div class="empty">Nessuna merce.<br>Tocca <b>+</b> per aggiungere un formaggio con il suo prezzo al kg.</div>`;
  h += [...S.merci].sort((a, b) => a.nome.localeCompare(b.nome)).map(m => {
    const prec = (m.storico || []).length > 1 ? m.storico[m.storico.length - 2] : null;
    const fornNomi = (m.fornitoriIds || []).map(id => S.fornitori.find(f => f.id === id)?.nome).filter(Boolean);
    return `<div class="list-item" data-id="${m.id}">
      <div class="main"><div class="title">${esc(m.nome)}</div>
        <div class="sub">${m.storico?.length ? 'dal ' + fmtDate(m.storico[m.storico.length - 1].dal) : ''}
        ${prec ? ` · prima ${fmtEur(prec.prezzo)}` : ''}
        ${fornNomi.length ? ` · Fornitori: ${esc(fornNomi.join(', '))}` : ' · Tutti i fornitori'}</div></div>
      <div class="right">${fmtEur(m.prezzo)}/kg</div>
    </div>`;
  }).join('');
  h += `<button class="fab" id="nuova" aria-label="Nuova merce">+</button>`;
  v.innerHTML = h;
  $$('.list-item', v).forEach(el => el.addEventListener('click', () => formMerce(getMerce(el.dataset.id))));
  $('#nuova').addEventListener('click', () => formMerce(null));
}

function formMerce(m) {
  const storico = (m?.storico || []).slice().reverse();
  const fornAss = new Set(m?.fornitoriIds || []);
  dialogForm(`<h2>${m ? 'Modifica merce' : 'Nuova merce'}</h2>
    <label>Nome</label>
    <input name="nome" value="${esc(m?.nome)}" required placeholder="es. Pecorino Romano">
    <label>Prezzo al kg (€)</label>
    <input name="prezzo" inputmode="decimal" value="${m ? m.prezzo.toLocaleString('it-IT', { minimumFractionDigits: 2 }) : ''}" required placeholder="0,00">
    ${S.fornitori.length ? `
      <label style="margin-top:.6rem">Fornitori associati <span class="muted" style="font-weight:normal">(lascia vuoto per tutti)</span></label>
      <div style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:.4rem .6rem;margin-bottom:.4rem">
        ${[...S.fornitori].sort((a, b) => a.nome.localeCompare(b.nome)).map(f => `
          <label style="display:flex;align-items:center;gap:.45rem;margin:.25rem 0;font-weight:normal;color:var(--text)">
            <input type="checkbox" name="forn_${f.id}" ${fornAss.has(f.id) ? 'checked' : ''} style="width:auto;margin:0">
            ${esc(f.nome)}
          </label>
        `).join('')}
      </div>
    ` : ''}
    ${storico.length ? `<label>Storico prezzi</label><div class="muted">${storico.map(s => `${fmtDate(s.dal)}: ${fmtEur(s.prezzo)}`).join('<br>')}</div>` : ''}`,
    d => {
      const prezzo = parseNum(d.prezzo);
      const nome = d.nome.trim();
      if (!nome) return false;
      if (!(prezzo >= 0)) { toast('Prezzo non valido'); return false; }
      const fornitoriIds = Object.keys(d).filter(k => k.startsWith('forn_')).map(k => k.slice(5));
      if (!m) {
        S.merci.push({ id: uid(), nome, prezzo, fornitoriIds, storico: [{ dal: today(), prezzo }] });
      } else {
        m.nome = nome;
        m.fornitoriIds = fornitoriIds;
        if (prezzo !== m.prezzo) {
          cambiaPrezzoListino(m, prezzo);
          const aperti = S.ritiri.filter(r => !r.chiuso && r.righe[m.id] && r.righe[m.id].prezzo !== prezzo);
          if (aperti.length && confirm(`Applicare il nuovo prezzo anche a ${aperti.length} ritiro/i ancora aperto/i?`)) {
            aperti.forEach(r => { r.righe[m.id].prezzo = prezzo; });
          }
        }
        // aggiorna il nome nei ritiri aperti
        S.ritiri.filter(r => !r.chiuso && r.righe[m.id]).forEach(r => { r.righe[m.id].nome = nome; });
      }
      save(); render();
    }, {
      onDelete: m ? () => {
        if (!confirm(`Eliminare "${m.nome}"? I ritiri già fatti restano invariati.`)) return false;
        S.merci = S.merci.filter(x => x !== m);
        save(); render();
      } : null
    });
}

/* ---------------- Vista: fornitori ---------------- */

function viewFornitori(v) {
  setTitle('Fornitori');
  let h = '';
  if (!S.fornitori.length) h += `<div class="empty">Nessun fornitore.<br>Tocca <b>+</b> per aggiungerne uno.</div>`;
  h += [...S.fornitori].sort((a, b) => a.nome.localeCompare(b.nome)).map(f => {
    const n = S.ritiri.filter(r => r.fornitoreId === f.id).length;
    return `<div class="list-item" data-id="${f.id}">
      <div class="main"><div class="title">${esc(f.nome)}</div>
        <div class="sub">${esc([f.indirizzo?.split('\n')[0], f.piva && 'P.IVA ' + f.piva].filter(Boolean).join(' · '))}</div></div>
      <div class="right muted">${n} ritiri</div>
    </div>`;
  }).join('');
  h += `<button class="fab" id="nuovo" aria-label="Nuovo fornitore">+</button>`;
  v.innerHTML = h;
  $$('.list-item', v).forEach(el => el.addEventListener('click', () => formFornitore(S.fornitori.find(f => f.id === el.dataset.id))));
  $('#nuovo').addEventListener('click', () => formFornitore(null));
}

function formFornitore(f) {
  dialogForm(`<h2>${f ? 'Modifica fornitore' : 'Nuovo fornitore'}</h2>
    <label>Ragione sociale / Nome</label>
    <input name="nome" value="${esc(f?.nome)}" required>
    <label>Indirizzo</label>
    <textarea name="indirizzo" placeholder="Via, CAP, Città">${esc(f?.indirizzo)}</textarea>
    <label>Partita IVA</label>
    <input name="piva" value="${esc(f?.piva)}">
    <label>Telefono</label>
    <input name="telefono" type="tel" value="${esc(f?.telefono)}">
    <label>Email</label>
    <input name="email" type="email" value="${esc(f?.email)}">
    ${S.merci.length ? `
      <label style="margin-top:.6rem">Articoli associati a questo fornitore</label>
      <div style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:.4rem .6rem;margin-bottom:.4rem">
        ${[...S.merci].sort((a, b) => a.nome.localeCompare(b.nome)).map(m => `
          <label style="display:flex;align-items:center;gap:.45rem;margin:.25rem 0;font-weight:normal;color:var(--text)">
            <input type="checkbox" name="merce_${m.id}" ${f && m.fornitoriIds?.includes(f.id) ? 'checked' : ''} style="width:auto;margin:0">
            ${esc(m.nome)} <span class="muted" style="font-size:.8rem">(${fmtEur(m.prezzo)}/kg)</span>
          </label>
        `).join('')}
      </div>
    ` : ''}`,
    d => {
      const dati = { nome: d.nome.trim(), indirizzo: d.indirizzo.trim(), piva: d.piva.trim(), telefono: d.telefono.trim(), email: d.email.trim() };
      if (!dati.nome) return false;
      let fid = f?.id;
      if (f) {
        Object.assign(f, dati);
        S.ritiri.filter(r => r.fornitoreId === f.id && !r.chiuso).forEach(r => { r.fornitoreSnap = { ...f }; });
        S.generali.filter(g => g.fornitoreId === f.id && !g.chiusa).forEach(g => { g.fornitoreSnap = { ...f }; });
      } else {
        fid = uid();
        S.fornitori.push({ id: fid, ...dati });
      }
      const scelteMerci = new Set(Object.keys(d).filter(k => k.startsWith('merce_')).map(k => k.slice(6)));
      for (const m of S.merci) {
        m.fornitoriIds = m.fornitoriIds || [];
        if (scelteMerci.has(m.id)) {
          if (!m.fornitoriIds.includes(fid)) m.fornitoriIds.push(fid);
        } else if (f) {
          m.fornitoriIds = m.fornitoriIds.filter(id => id !== fid);
        }
      }
      save(); render();
    }, {
      onDelete: f ? () => {
        if (!confirm(`Eliminare il fornitore "${f.nome}"? I ritiri già fatti restano nell'archivio.`)) return false;
        S.ritiri.filter(r => r.fornitoreId === f.id).forEach(r => { r.fornitoreSnap = { ...f }; });
        S.generali.filter(g => g.fornitoreId === f.id).forEach(g => { g.fornitoreSnap = { ...f }; });
        S.fornitori = S.fornitori.filter(x => x !== f);
        save(); render();
      } : null
    });
}

/* ---------------- Vista: impostazioni ---------------- */

function viewImpostazioni(v) {
  setTitle('Impostazioni');
  const A = S.azienda;
  const nPesate = S.ritiri.reduce((s, r) => s + r.pesate.length, 0);
  v.innerHTML = `
    <form class="card" id="fAzienda">
      <h2>I tuoi dati (intestazione PDF)</h2>
      <label>Ragione sociale</label>
      <input name="ragioneSociale" value="${esc(A.ragioneSociale)}" required>
      <label>Indirizzo</label>
      <textarea name="indirizzo" placeholder="Via, CAP, Città">${esc(A.indirizzo)}</textarea>
      <label>Partita IVA</label>
      <input name="piva" value="${esc(A.piva)}">
      <label>Codice fiscale</label>
      <input name="cf" value="${esc(A.cf)}">
      <label>Telefono</label>
      <input name="telefono" type="tel" value="${esc(A.telefono)}">
      <label>Email</label>
      <input name="email" type="email" value="${esc(A.email)}">
      <label>Nota a piè di pagina (facoltativa)</label>
      <textarea name="notaPdf" placeholder="es. IBAN, condizioni di pagamento...">${esc(A.notaPdf)}</textarea>
      <button class="btn primary block" style="margin-top:1rem">Salva dati</button>
    </form>

    <form class="card" id="fDrive">
      <h2>&#9729; Google Drive</h2>
      <p class="muted">${S.drive.clientId ? '&#9989; Configurato.' : '&#9888;&#65039; Non configurato: serve un "ID client" Google (gratuito, da creare una sola volta).'}</p>
      <label>ID client OAuth Google</label>
      <input name="clientId" value="${esc(S.drive.clientId)}" placeholder="123456-abc.apps.googleusercontent.com" autocomplete="off">
      <label>Nome cartella su Drive</label>
      <input name="cartella" value="${esc(S.drive.cartella)}" required>
      <label style="display:flex;gap:.5rem;align-items:center;color:var(--text)">
        <input type="checkbox" name="perFornitore" style="width:auto" ${S.drive.perFornitore ? 'checked' : ''}>
        Una sottocartella per ogni fornitore
      </label>
      <div class="btn-row">
        <button class="btn primary" type="submit">Salva</button>
        <button class="btn" type="button" id="provaDrive">Prova collegamento</button>
      </div>
      <details style="margin-top:1rem">
        <summary><b>Come ottenere l'ID client (5 minuti, una volta sola)</b></summary>
        <ol class="muted" style="padding-left:1.2rem">
          <li>Apri <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">console.cloud.google.com</a> con il tuo account Google e crea un progetto (es. "Fatti Conti").</li>
          <li>Vai su <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener">API Google Drive</a> e premi <b>Abilita</b>.</li>
          <li>Vai su <a href="https://console.cloud.google.com/auth/overview" target="_blank" rel="noopener">Google Auth Platform</a> &rarr; <b>Inizia</b>: nome app "Fatti Conti", la tua email, tipo <b>Esterno</b>.</li>
          <li>In <b>Pubblico / Audience</b> aggiungi la tua email come <b>utente di test</b> (oppure premi "Pubblica app").</li>
          <li>In <b>Client</b> &rarr; <b>Crea client</b> &rarr; tipo <b>Applicazione web</b>. In <b>Origini JavaScript autorizzate</b> aggiungi:<br>
            <code style="user-select:all">${esc(location.origin)}</code><br>
            (e anche l'indirizzo GitHub Pages, es. <code>https://tuonome.github.io</code>, quando la pubblichi).</li>
          <li>Copia l'<b>ID client</b> e incollalo qui sopra.</li>
        </ol>
        <p class="muted">L'app può vedere su Drive <b>solo i file che crea lei</b>, non il resto del tuo Drive.</p>
      </details>
    </form>

    <div class="card">
      <h2>Backup dei dati</h2>
      <p class="muted">I dati (${S.ritiri.length} ritiri, ${nPesate} pesate) sono salvati solo su questo dispositivo.
      Fai periodicamente un backup e salvalo su Google Drive.</p>
      ${S.drive.clientId ? '<button class="btn primary block" id="expDrive">&#9729; Backup su Google Drive</button>' : ''}
      <div class="btn-row">
        <button class="btn" id="exp">&#128228; Esporta backup</button>
        <button class="btn" id="imp">&#128229; Importa backup</button>
      </div>
      <input type="file" id="impFile" accept="application/json,.json" class="hidden">
    </div>

    <div class="card" id="cardCloud">
      <h2>&#9729; Sincronizzazione Cloud (PC & Smartphone)</h2>
      <p class="muted">Sincronizza in tempo reale i dati tra telefono e computer in modo completamente gratuito e privato (database protetto da crittografia e login).</p>

      ${!S.cloud.url || !S.cloud.anonKey ? `
        <form id="fCloudConfig">
          <label>URL Progetto Supabase</label>
          <input name="url" value="${esc(S.cloud.url)}" placeholder="https://abcdefgh.supabase.co" required autocomplete="off">
          <label>Chiave Anonima Pubblica (anon public key)</label>
          <input name="anonKey" value="${esc(S.cloud.anonKey)}" placeholder="eyJhbGciOiJIUzI1NiIsIn..." required autocomplete="off">
          <button class="btn primary block" style="margin-top:.8rem">Salva configurazione Cloud</button>
        </form>
        <details style="margin-top:1rem">
          <summary><b>Come creare il tuo database gratuito Supabase (3 minuti)</b></summary>
          <ol class="muted" style="padding-left:1.2rem;margin-top:.5rem">
            <li>Vai su <a href="https://supabase.com" target="_blank" rel="noopener">supabase.com</a> e crea un account gratuito.</li>
            <li>Crea un nuovo progetto (es. <b>fatti-conti</b>).</li>
            <li>In <b>Project Settings &rarr; API</b>, copia l'<b>URL</b> e la chiave <b>anon public</b> e incollali qui sopra.</li>
            <li>In <b>SQL Editor</b>, esegui il codice SQL fornito nella guida per proteggere la tabella con RLS.</li>
          </ol>
        </details>
      ` : S.cloud.token?.access_token ? `
        <div style="background:#e3f4ea;border:1px solid #a3d9b8;border-radius:8px;padding:.8rem;color:#1e6340;margin-bottom:.8rem">
          &#9989; Connesso come: <b>${esc(S.cloud.email)}</b><br>
          <small>Ultima sincronizzazione: ${S.cloud.ultimoSync ? new Date(S.cloud.ultimoSync).toLocaleString('it-IT') : 'in corso…'}</small>
        </div>
        <label style="display:flex;gap:.5rem;align-items:center;color:var(--text);margin-bottom:.8rem">
          <input type="checkbox" id="chkAutoSync" style="width:auto" ${S.cloud.autoSync ? 'checked' : ''}>
          Sincronizzazione automatica attiva (in tempo reale)
        </label>
        <div class="btn-row">
          <button class="btn primary" id="btnSyncNow">&#9729; Sincronizza ora</button>
          <button class="btn" id="btnLogoutCloud">Disconnetti account</button>
        </div>
        <details style="margin-top:1rem">
          <summary class="muted">Modifica parametri server Supabase</summary>
          <form id="fCloudConfig" style="margin-top:.6rem">
            <label>URL Progetto</label>
            <input name="url" value="${esc(S.cloud.url)}" required>
            <label>Anon Key</label>
            <input name="anonKey" value="${esc(S.cloud.anonKey)}" required>
            <button class="btn small" style="margin-top:.4rem">Aggiorna parametri</button>
          </form>
        </details>
      ` : `
        <p class="muted">Parametri server salvati. Accedi con le tue credenziali o crea un nuovo account:</p>
        <form id="fCloudAuth">
          <label>Email</label>
          <input name="email" type="email" value="${esc(S.cloud.email)}" required placeholder="tua@email.it" autocomplete="username">
          <label>Password</label>
          <input name="password" type="password" required placeholder="Minimo 6 caratteri" autocomplete="current-password">
          <div class="btn-row" style="margin-top:.8rem">
            <button class="btn primary" type="submit" id="btnAccedi">Accedi</button>
            <button class="btn" type="button" id="btnRegistrati">Crea account</button>
          </div>
        </form>
        <details style="margin-top:1rem">
          <summary class="muted">Modifica parametri server Supabase</summary>
          <form id="fCloudConfig" style="margin-top:.6rem">
            <label>URL Progetto</label>
            <input name="url" value="${esc(S.cloud.url)}" required>
            <label>Anon Key</label>
            <input name="anonKey" value="${esc(S.cloud.anonKey)}" required>
            <button class="btn small" style="margin-top:.4rem">Aggiorna parametri</button>
          </form>
        </details>
      `}
    </div>

    <div class="card" id="cardSicurezza">
      <h2>&#128274; Protezione & Blocco App</h2>
      <p class="muted">Proteggi l'apertura dell'applicazione con dati biometrici (impronta/viso) o PIN.</p>

      ${S.sicurezza.bloccoAttivo ? `
        <div style="background:#e3f4ea;border:1px solid #a3d9b8;border-radius:8px;padding:.8rem;color:#1e6340;margin-bottom:.8rem">
          &#128274; <b>Blocco app attivo</b>:
          ${S.sicurezza.credentialId ? ' Impronta / Viso' : ''}
          ${S.sicurezza.credentialId && S.sicurezza.pinHash ? ' +' : ''}
          ${S.sicurezza.pinHash ? ' PIN / Password' : ''}
        </div>
        <div class="btn-row">
          <button class="btn danger" id="btnDisattivaBlocco">Disattiva blocco</button>
          <button class="btn" id="btnTestBlocco">Blocca adesso</button>
        </div>
      ` : `
        <p class="muted">&#128275; L'app si apre liberamente senza richiesta di impronta o PIN.</p>
        <div class="btn-row">
          <button class="btn primary" id="btnAttivaBio">&#128070; Attiva con Impronta / Viso</button>
          <button class="btn" id="btnAttivaPin">&#128273; Attiva con PIN o Password</button>
        </div>
      `}
    </div>

    <div class="card">
      <h2>Uso senza internet</h2>
      <p class="muted" id="statoOffline">Verifica in corso…</p>
    </div>

    <div class="card">
      <h2>Installa sul telefono</h2>
      <p class="muted">Su Android (Chrome): menu &#8942; &rarr; <b>Installa app</b> / <b>Aggiungi a schermata Home</b>.<br>
      Su iPhone (Safari): tasto Condividi &rarr; <b>Aggiungi alla schermata Home</b>.</p>
    </div>`;

  $('#fAzienda').addEventListener('submit', e => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(e.target));
    for (const k in d) d[k] = d[k].trim();
    S.azienda = { ...S.azienda, ...d };
    save();
    toast('Dati salvati');
  });

  const leggiDrive = () => {
    const fd = new FormData($('#fDrive'));
    const nuovoId = String(fd.get('clientId') || '').trim();
    if (nuovoId !== S.drive.clientId) dimenticaToken();
    S.drive = { ...S.drive, clientId: nuovoId, cartella: String(fd.get('cartella') || '').trim() || 'Fatti Conti - Pro Forma', perFornitore: fd.get('perFornitore') === 'on' };
    save();
  };
  $('#fDrive').addEventListener('submit', e => {
    e.preventDefault();
    leggiDrive();
    toast('Impostazioni Drive salvate');
    render();
  });
  $('#provaDrive').addEventListener('click', async () => {
    leggiDrive();
    if (!S.drive.clientId) return alert('Inserisci prima l\'ID client.');
    try {
      await ottieniToken();
      await trovaOCreaCartella(S.drive.cartella);
      alert(`Collegamento riuscito! ✔\nI PDF verranno salvati nella cartella "${S.drive.cartella}" del tuo Google Drive.`);
      render();
    } catch (err) {
      alert(err.message + (/idpiframe|origin|invalid_client|redirect_uri/i.test(err.message)
        ? `\n\nControlla di aver aggiunto ${location.origin} tra le "Origini JavaScript autorizzate".` : ''));
    }
  });

  $('#expDrive')?.addEventListener('click', async () => {
    try {
      await ottieniToken();
      const btn = $('#expDrive');
      btn.disabled = true; btn.textContent = 'Caricamento…';
      const parent = await trovaOCreaCartella(S.drive.cartella || 'Fatti Conti - Pro Forma');
      const nome = `fatticonti_backup_${today()}.json`;
      const q = `name='${qEsc(nome)}' and trashed=false and '${parent}' in parents`;
      const j = await driveFetch(`${DRIVE_API}?fields=files(id)&q=${encodeURIComponent(q)}`);
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(j.files?.length ? { name: nome } : { name: nome, parents: [parent] })], { type: 'application/json' }));
      form.append('file', new Blob([JSON.stringify(S)], { type: 'application/json' }));
      const url = j.files?.length ? `${DRIVE_UPLOAD}/${j.files[0].id}?uploadType=multipart` : `${DRIVE_UPLOAD}?uploadType=multipart`;
      await driveFetch(url, { method: j.files?.length ? 'PATCH' : 'POST', body: form });
      toast('Backup salvato su Google Drive ✔');
    } catch (err) { alert(err.message); }
    render();
  });

  $('#exp').addEventListener('click', async () => {
    const blob = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
    await condividiFile(blob, `fatticonti_backup_${today()}.json`, 'application/json');
  });
  $('#imp').addEventListener('click', () => $('#impFile').click());
  $('#impFile').addEventListener('change', async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const dati = JSON.parse(await file.text());
      if (!dati || !Array.isArray(dati.ritiri) || !Array.isArray(dati.merci)) throw new Error('File non valido');
      if (!confirm(`Il backup contiene ${dati.ritiri.length} ritiri. Sostituire TUTTI i dati attuali?`)) return;
      S = Object.assign(defaultState(), dati);
      save(); render();
      toast('Backup importato');
    } catch (err) {
      alert('Impossibile importare: ' + err.message);
    }
  });

  // Cloud config
  $('#fCloudConfig')?.addEventListener('submit', e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    S.cloud.url = String(fd.get('url') || '').trim();
    S.cloud.anonKey = String(fd.get('anonKey') || '').trim();
    save(true);
    toast('Parametri Cloud salvati');
    render();
  });

  // Cloud Auth (Login)
  $('#fCloudAuth')?.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $('#btnAccedi');
    btn.disabled = true; btn.textContent = 'Accesso…';
    const fd = new FormData(e.target);
    const email = String(fd.get('email') || '').trim();
    const password = String(fd.get('password') || '');
    try {
      await sbLogin(email, password);
      toast('Accesso riuscito ✔');
      await sbCaricaDati(true);
      render();
    } catch (err) {
      alert(err.message);
      btn.disabled = false; btn.textContent = 'Accedi';
    }
  });

  // Cloud Auth (Registrati)
  $('#btnRegistrati')?.addEventListener('click', async () => {
    const f = $('#fCloudAuth');
    const email = String(f.email.value || '').trim();
    const password = String(f.password.value || '');
    if (!email || password.length < 6) return alert('Inserisci email e una password di almeno 6 caratteri.');
    const btn = $('#btnRegistrati');
    btn.disabled = true; btn.textContent = 'Creazione…';
    try {
      const res = await sbRegistrazione(email, password);
      if (res.user && !res.access_token) {
        alert('Account creato! Se Supabase richiede conferma email, controlla la tua casella postale, poi esegui l\'accesso.');
      } else {
        toast('Account creato e collegato ✔');
        await sbSalvaDati();
      }
      render();
    } catch (err) {
      alert(err.message);
      btn.disabled = false; btn.textContent = 'Crea account';
    }
  });

  $('#btnSyncNow')?.addEventListener('click', async () => {
    const btn = $('#btnSyncNow');
    btn.disabled = true; btn.textContent = 'Sincronizzazione…';
    try {
      await sbCaricaDati(false);
      await sbSalvaDati();
      toast('Sincronizzazione completata ✔');
    } catch (err) {
      alert(err.message);
    }
    render();
  });

  $('#btnLogoutCloud')?.addEventListener('click', () => {
    if (confirm('Disconnettere questo dispositivo dal cloud? I dati locali rimarranno comunque salvati sul dispositivo.')) {
      sbLogout();
    }
  });

  $('#chkAutoSync')?.addEventListener('change', e => {
    S.cloud.autoSync = e.target.checked;
    save(true);
    toast(S.cloud.autoSync ? 'Sincronizzazione automatica attiva' : 'Sincronizzazione automatica disattivata');
  });

  // Sicurezza (Biometria / PIN)
  $('#btnAttivaBio')?.addEventListener('click', async () => {
    const sup = await supportoBiometria();
    if (!sup) {
      if (!confirm('Il tuo browser o dispositivo non sembra supportare il sensore biometrico diretto (Face ID / Impronta). Vuoi impostare un PIN o password?')) return;
      return attivaPinDialog();
    }
    try {
      const credHex = await registraBiometria(S.cloud?.email || S.azienda?.email || 'utente');
      S.sicurezza.bloccoAttivo = true;
      S.sicurezza.tipo = 'biometrico';
      S.sicurezza.credentialId = credHex;
      // Chiedi anche PIN di riserva
      dialogForm(`<h2>PIN di riserva (consigliato)</h2>
        <p class="muted">Imposta un PIN o una password per sbloccare l'app se il sensore biometrico non dovesse funzionare.</p>
        <label>PIN o Password</label>
        <input name="pin" type="password" required placeholder="es. 1234">`,
        async d => {
          if (d.pin) S.sicurezza.pinHash = await sha256Hex(d.pin.trim());
          save(true); render();
          toast('Blocco con impronta/viso attivato ✔');
        }, { okLabel: 'Salva', noFocus: true });
    } catch (err) {
      alert('Impossibile attivare la biometria: ' + err.message);
    }
  });

  function attivaPinDialog() {
    dialogForm(`<h2>Imposta PIN o Password</h2>
      <p class="muted">Verrà richiesto all'apertura dell'app per visualizzare i tuoi dati.</p>
      <label>PIN o Password</label>
      <input name="pin" type="password" required placeholder="es. 1234">`,
      async d => {
        const pin = String(d.pin || '').trim();
        if (pin.length < 3) { toast('Inserisci almeno 3 caratteri'); return false; }
        S.sicurezza.bloccoAttivo = true;
        S.sicurezza.tipo = 'password';
        S.sicurezza.pinHash = await sha256Hex(pin);
        save(true); render();
        toast('Blocco con PIN attivato ✔');
      }, { okLabel: 'Attiva', noFocus: true });
  }

  $('#btnAttivaPin')?.addEventListener('click', attivaPinDialog);

  $('#btnDisattivaBlocco')?.addEventListener('click', async () => {
    if (S.sicurezza.pinHash) {
      const p = prompt('Inserisci il PIN o la password attuale per disattivare il blocco:');
      if (!p) return;
      const h = await sha256Hex(p.trim());
      if (h !== S.sicurezza.pinHash) return alert('PIN errato.');
    } else if (S.sicurezza.credentialId) {
      const ok = await verificaBiometria(S.sicurezza.credentialId);
      if (!ok) return alert('Verifica non superata.');
    }
    S.sicurezza.bloccoAttivo = false;
    S.sicurezza.tipo = 'nessuno';
    S.sicurezza.credentialId = null;
    S.sicurezza.pinHash = null;
    save(true); render();
    toast('Blocco disattivato');
  });

  $('#btnTestBlocco')?.addEventListener('click', () => {
    appSbloccata = false;
    verificaBloccoAllAvvio();
  });

  verificaOffline();
}

/* ---------------- PDF ---------------- */

function controllaPerPdf(r) {
  if (!S.azienda.ragioneSociale) {
    alert('Imposta prima la tua ragione sociale in Impostazioni.');
    return false;
  }
  if (!r.pesate.length) { toast('Nessuna pesata da stampare'); return false; }
  return true;
}

const PDF = { M: 15, W: 210, ORO: [183, 121, 31], CREMA: [245, 239, 226], VERDE: [47, 133, 90] };
const eurPdf = n => pdfTxt(fmtEur(n));
const nomeFilePulito = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');

/** Intestazione comune: dati azienda, titolo, numero/data, riquadro fornitore. Ritorna la y di partenza. */
function pdfIntestazione(doc, titolo, righeDx, f) {
  const { M, W, ORO } = PDF;
  const A = S.azienda;
  let y = 18;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
  doc.text(pdfTxt(A.ragioneSociale), M, y, { maxWidth: 100 });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
  y += 6;
  const aLines = [...(A.indirizzo || '').split('\n'), A.piva && 'P.IVA ' + A.piva, A.cf && 'C.F. ' + A.cf,
    A.telefono && 'Tel. ' + A.telefono, A.email].filter(Boolean);
  aLines.forEach(l => { doc.text(pdfTxt(l), M, y); y += 4.2; });

  doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.setTextColor(...ORO);
  doc.text(titolo, W - M, 18, { align: 'right' });
  doc.setTextColor(0); doc.setFontSize(10); doc.setFont('helvetica', 'normal');
  righeDx.forEach((t, i) => doc.text(pdfTxt(t), W - M, 25 + i * 5, { align: 'right' }));

  y = Math.max(y, 26 + righeDx.length * 5) + 4;
  const fLines = [...(f.indirizzo || '').split('\n'), f.piva && 'P.IVA ' + f.piva,
    f.telefono && 'Tel. ' + f.telefono, f.email].filter(Boolean);
  const boxH = 13 + fLines.length * 4.2;
  doc.setDrawColor(210); doc.roundedRect(110, y, W - M - 110, boxH, 2, 2);
  doc.setFontSize(8); doc.setTextColor(120); doc.text('FORNITORE', 114, y + 5);
  doc.setTextColor(0); doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
  doc.text(pdfTxt(f.nome), 114, y + 10, { maxWidth: W - M - 118 });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
  fLines.forEach((l, i) => doc.text(pdfTxt(l), 114, y + 14.5 + i * 4.2));
  return y + boxH + 8;
}

function pdfPiePagina(doc, testo) {
  const { M, W } = PDF;
  const A = S.azienda;
  const pagine = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pagine; i++) {
    doc.setPage(i);
    doc.setFontSize(8); doc.setTextColor(120); doc.setFont('helvetica', 'normal');
    const fy = 287;
    if (A.notaPdf) {
      const nl = doc.splitTextToSize(pdfTxt(A.notaPdf), W - 2 * M);
      doc.text(nl, M, fy - nl.length * 3.5);
    }
    doc.text(testo, M, fy);
    doc.text(`Pagina ${i} di ${pagine}`, W - M, fy, { align: 'right' });
  }
}

/** Riquadro colorato (es. timbro SALDATA) */
function pdfRiquadro(doc, y, testo, colore) {
  const { M, W } = PDF;
  doc.setDrawColor(...colore); doc.setFillColor(255, 255, 255); doc.setLineWidth(0.6);
  doc.roundedRect(M, y, W - 2 * M, 10, 2, 2, 'S');
  doc.setLineWidth(0.2);
  doc.setTextColor(...colore); doc.setFont('helvetica', 'bold'); doc.setFontSize(11);
  doc.text(pdfTxt(testo), W / 2, y + 6.6, { align: 'center' });
  doc.setTextColor(0); doc.setFont('helvetica', 'normal');
  return y + 15;
}

function creaPdf(r) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const { M, W, ORO, CREMA, VERDE } = PDF;
  const f = fornitoreDi(r);
  const c = calcola(r);
  const g = r.generaleId ? getGenerale(r.generaleId) : null;

  let y = pdfIntestazione(doc, 'FATTURA PRO FORMA', [`N. ${r.numero}/${r.anno}`, `Data: ${fmtDate(r.data)}`], f);

  if (g && g.chiusa) {
    y = pdfRiquadro(doc, y - 3, `SALDATA con fattura generale n. ${numGen(g)} del ${fmtDate(g.saldo.data)}`, VERDE);
  }

  // Riepilogo per merce
  doc.autoTable({
    startY: y,
    margin: { left: M, right: M },
    head: [['Merce', 'Colli', 'Peso totale (kg)', 'Prezzo (€/kg)', 'Importo']],
    body: c.righe.map(riga => [pdfTxt(riga.nome), riga.pesate.length, fmtKg(riga.kg), eurPdf(riga.prezzo), eurPdf(riga.importo)]),
    foot: [['Totale', c.colli, fmtKg(c.kg), '', eurPdf(c.imponibile)]],
    theme: 'grid',
    styles: { fontSize: 10, cellPadding: 2.5 },
    headStyles: { fillColor: ORO, textColor: 255 },
    footStyles: { fillColor: CREMA, textColor: 0, fontStyle: 'bold' },
    columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' } },
    didParseCell: d => { if (d.section !== 'body' && d.column.index > 0) d.cell.styles.halign = 'right'; }
  });
  y = doc.lastAutoTable.finalY + 8;

  if (c.iva > 0) {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text(`Imponibile: ${eurPdf(c.imponibile)}`, W - M, y, { align: 'right' }); y += 5;
    doc.text(`IVA: ${eurPdf(c.iva)}`, W - M, y, { align: 'right' }); y += 6;
  }
  doc.setFont('helvetica', 'bold'); doc.setFontSize(13);
  doc.text(`TOTALE DOCUMENTO: ${eurPdf(c.totale)}`, W - M, y, { align: 'right' });
  y += 6;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(110);
  if (!(c.iva > 0)) doc.text('Importi senza IVA.', W - M, y, { align: 'right' });
  if (g && !g.chiusa) doc.text(`Inclusa nella fattura generale n. ${numGen(g)}.`, M, y);
  doc.setTextColor(0);
  y += 6;

  if (r.note) {
    doc.setFontSize(9); doc.setFont('helvetica', 'bold'); doc.text('Note:', M, y);
    doc.setFont('helvetica', 'normal');
    const lines = doc.splitTextToSize(pdfTxt(r.note), W - 2 * M - 12);
    doc.text(lines, M + 12, y);
    y += lines.length * 4.2 + 4;
  }

  // Dettaglio pesate
  if (y > 250) { doc.addPage(); y = 20; }
  y += 4;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
  doc.text('Dettaglio pesate', M, y);
  y += 3;
  const COLS = 6;
  for (const riga of c.righe) {
    const celle = riga.pesate.map((p, i) => `${i + 1})  ${fmtKg(p.peso)}`);
    const body = [];
    for (let i = 0; i < celle.length; i += COLS) {
      const row = celle.slice(i, i + COLS);
      while (row.length < COLS) row.push('');
      body.push(row);
    }
    doc.autoTable({
      startY: y + 2,
      margin: { left: M, right: M },
      head: [[{ content: pdfTxt(`${riga.nome}  –  ${riga.pesate.length} colli  –  ${fmtKg(riga.kg)} kg  x  ${fmtEur(riga.prezzo)}/kg  =  ${fmtEur(riga.importo)}`), colSpan: COLS }]],
      body,
      theme: 'grid',
      styles: { fontSize: 9, cellPadding: 1.8 },
      headStyles: { fillColor: CREMA, textColor: 0, fontStyle: 'bold' },
      rowPageBreak: 'avoid'
    });
    y = doc.lastAutoTable.finalY + 4;
  }
  doc.setFontSize(8); doc.setTextColor(110);
  doc.text('Pesi espressi in kg.', M, y + 2);

  pdfPiePagina(doc, 'Documento pro forma privo di valore fiscale');

  const nome = `ProForma_${r.anno}-${String(r.numero).padStart(3, '0')}_${nomeFilePulito(f.nome)}_${r.data}.pdf`;
  return { doc, nome };
}

function creaPdfGenerale(g) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const { M, W, ORO, CREMA, VERDE } = PDF;
  const f = fornitoreDi(g);
  const c = calcolaGenerale(g);
  const tabella = (opts) => doc.autoTable({
    margin: { left: M, right: M }, theme: 'grid',
    styles: { fontSize: 9.5, cellPadding: 2.2 },
    headStyles: { fillColor: ORO, textColor: 255 },
    footStyles: { fillColor: CREMA, textColor: 0, fontStyle: 'bold' },
    didParseCell: d => { if (d.column.index > 0) d.cell.styles.halign = 'right'; },
    ...opts
  });
  const titoletto = (t, y) => {
    if (y > 255) { doc.addPage(); y = 20; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11.5); doc.text(pdfTxt(t), M, y);
    doc.setFont('helvetica', 'normal');
    return y + 2;
  };

  const righeDx = g.chiusa
    ? [`N. ${numGen(g)}`, `Data: ${fmtDate(g.saldo.data)}`]
    : [`N. ${numGen(g)}`, `Situazione al ${fmtDate(today())}`];
  let y = pdfIntestazione(doc, 'FATTURA GENERALE', righeDx, f);
  y = g.chiusa
    ? pdfRiquadro(doc, y - 3, `SALDATA il ${fmtDate(g.saldo.data)}`, VERDE)
    : pdfRiquadro(doc, y - 3, `APERTA – situazione provvisoria al ${fmtDate(today())}`, ORO);

  // Pro forma incluse
  y = titoletto('Pro forma incluse', y + 2);
  tabella({
    startY: y,
    head: [['Pro forma', 'Data', 'Colli', 'Peso (kg)', 'Importo']],
    body: c.ritiri.map(({ r, c: rc }) => [`N. ${r.numero}/${r.anno}`, fmtDate(r.data), rc.colli, fmtKg(rc.kg), eurPdf(rc.totale)]),
    foot: [['Totale', '', c.colli, fmtKg(c.kg), eurPdf(c.totale)]]
  });
  y = doc.lastAutoTable.finalY + 8;

  // Riepilogo per merce
  if (c.merci.length) {
    y = titoletto('Riepilogo per merce', y);
    tabella({
      startY: y,
      head: [['Merce', 'Colli', 'Peso (kg)', 'Prezzo (€/kg)', 'Importo']],
      body: c.merci.map(m => [pdfTxt(m.nome), m.colli, fmtKg(m.kg), eurPdf(m.prezzo), eurPdf(m.importo)])
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  // Acconti
  y = titoletto('Acconti versati', y);
  tabella({
    startY: y,
    head: [['Data', 'Note', 'Importo']],
    body: c.acconti.length ? c.acconti.map(a => [fmtDate(a.data), pdfTxt(a.note || ''), eurPdf(a.importo)]) : [['–', 'Nessun acconto', eurPdf(0)]],
    foot: [['Totale acconti', '', eurPdf(c.totAcconti)]],
    columnStyles: { 0: { cellWidth: 30 }, 2: { cellWidth: 40 } },
    didParseCell: d => { d.cell.styles.halign = d.column.index === 2 ? 'right' : 'left'; }
  });
  y = doc.lastAutoTable.finalY + 8;

  // Riepilogo finale
  const righe = c.iva > 0
    ? [
        ['Imponibile merce', eurPdf(c.imponibile)],
        ['IVA', eurPdf(c.iva)],
        ['Totale fattura', eurPdf(c.totale)],
        ['Acconti versati', '- ' + eurPdf(c.totAcconti)]
      ]
    : [
        ['Totale merce', eurPdf(c.totale)],
        ['Acconti versati', '- ' + eurPdf(c.totAcconti)]
      ];
  if (g.chiusa) righe.push([`Saldo versato il ${fmtDate(g.saldo.data)}${g.saldo.note ? ' (' + pdfTxt(g.saldo.note) + ')' : ''}`, '- ' + eurPdf(c.saldo)]);
  righe.push([g.chiusa ? (c.residuo ? 'DIFFERENZA NON PAGATA' : 'RESIDUO') : 'RESIDUO DA PAGARE', eurPdf(c.residuo)]);
  if (y > 240) { doc.addPage(); y = 20; }
  doc.autoTable({
    startY: y,
    margin: { left: 80, right: M },
    theme: 'plain',
    body: righe,
    styles: { fontSize: 10.5, cellPadding: 2 },
    columnStyles: { 0: { cellWidth: 'auto' }, 1: { halign: 'right', cellWidth: 38 } },
    didParseCell: d => {
      if (d.row.index === righe.length - 1) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fontSize = 12.5; d.cell.styles.fillColor = CREMA; }
    }
  });
  y = doc.lastAutoTable.finalY + 6;
  doc.setFontSize(8); doc.setTextColor(110);
  if (!(c.iva > 0)) { doc.text('Importi senza IVA.', M, y); y += 6; }

  // Dettaglio pesate di tutti i ritiri
  if (c.ritiri.some(({ r }) => r.pesate.length)) {
    if (y > 220) { doc.addPage(); y = 20; }
    y += 2;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(0);
    doc.text('Dettaglio pesate di tutti i ritiri', M, y);
    y += 4;
    const COLS = 6;
    for (const { r, c: rc } of c.ritiri) {
      if (!rc.righe.length) continue;
      if (y > 240) { doc.addPage(); y = 20; }
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
      doc.text(pdfTxt(`Pro forma N. ${r.numero}/${r.anno} del ${fmtDate(r.data)}  –  Totale: ${fmtKg(rc.kg)} kg, ${eurPdf(rc.totale)}`), M, y);
      doc.setFont('helvetica', 'normal');
      y += 2;
      for (const riga of rc.righe) {
        const celle = riga.pesate.map((p, i) => `${i + 1})  ${fmtKg(p.peso)}`);
        const body = [];
        for (let i = 0; i < celle.length; i += COLS) {
          const row = celle.slice(i, i + COLS);
          while (row.length < COLS) row.push('');
          body.push(row);
        }
        doc.autoTable({
          startY: y + 2,
          margin: { left: M, right: M },
          head: [[{ content: pdfTxt(`${riga.nome}  –  ${riga.pesate.length} colli  –  ${fmtKg(riga.kg)} kg  x  ${fmtEur(riga.prezzo)}/kg  =  ${fmtEur(riga.importo)}`), colSpan: COLS }]],
          body,
          theme: 'grid',
          styles: { fontSize: 8.5, cellPadding: 1.6 },
          headStyles: { fillColor: CREMA, textColor: 0, fontStyle: 'bold' },
          rowPageBreak: 'avoid'
        });
        y = doc.lastAutoTable.finalY + 4;
      }
    }
    doc.setFontSize(8); doc.setTextColor(110);
    doc.text('Pesi espressi in kg.', M, y + 2);
  }

  pdfPiePagina(doc, 'Documento riepilogativo privo di valore fiscale');

  const data = g.chiusa ? g.saldo.data : today();
  const nome = `FatturaGenerale_${g.anno}-G${String(g.numero).padStart(3, '0')}_${nomeFilePulito(f.nome)}_${g.chiusa ? 'saldata_' : 'aperta_'}${data}.pdf`;
  return { doc, nome };
}

function pdfIntestazioneReport(doc, titolo, righeDx, fornitore) {
  const { M, W, ORO } = PDF;
  const A = S.azienda;
  let y = 18;
  if (A.ragioneSociale) {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
    doc.text(pdfTxt(A.ragioneSociale), M, y, { maxWidth: 100 });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
    y += 6;
    const aLines = [...(A.indirizzo || '').split('\n'), A.piva && 'P.IVA ' + A.piva, A.cf && 'C.F. ' + A.cf,
      A.telefono && 'Tel. ' + A.telefono, A.email].filter(Boolean);
    aLines.forEach(l => { doc.text(pdfTxt(l), M, y); y += 4.2; });
  }

  doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...ORO);
  doc.text(titolo, W - M, 18, { align: 'right' });
  doc.setTextColor(0); doc.setFontSize(9.5); doc.setFont('helvetica', 'normal');
  righeDx.forEach((t, i) => doc.text(pdfTxt(t), W - M, 25 + i * 5, { align: 'right' }));

  y = Math.max(y, 25 + righeDx.length * 5) + 6;
  if (fornitore) {
    const fLines = [...(fornitore.indirizzo || '').split('\n'), fornitore.piva && 'P.IVA ' + fornitore.piva,
      fornitore.telefono && 'Tel. ' + fornitore.telefono, fornitore.email].filter(Boolean);
    const boxH = 13 + fLines.length * 4.2;
    doc.setDrawColor(210); doc.roundedRect(110, y, W - M - 110, boxH, 2, 2);
    doc.setFontSize(8); doc.setTextColor(120); doc.text('FORNITORE FILTRATO', 114, y + 5);
    doc.setTextColor(0); doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
    doc.text(pdfTxt(fornitore.nome), 114, y + 10, { maxWidth: W - M - 118 });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
    fLines.forEach((l, i) => doc.text(pdfTxt(l), 114, y + 14.5 + i * 4.2));
    y += boxH + 6;
  }
  return y;
}

function creaPdfReport(intervallo, st, fornitoreSelezionato, merceSelezionata = null) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const { M, W, ORO, CREMA } = PDF;

  const righeDx = [
    `Periodo: ${pdfTxt(intervallo.etichetta)}`,
    `Generato il: ${fmtDate(today())} ${nowTime()}`
  ];
  if (merceSelezionata) {
    righeDx.unshift(`Merce: ${pdfTxt(merceSelezionata.nome)}`);
  }
  if (fornitoreSelezionato) {
    righeDx.unshift(`Fornitore: ${pdfTxt(fornitoreSelezionato.nome)}`);
  }

  let y = pdfIntestazioneReport(doc, 'REPORT STATISTICO', righeDx, fornitoreSelezionato);

  const titoletto = (t, posY) => {
    if (posY > 255) { doc.addPage(); posY = 20; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11.5); doc.text(pdfTxt(t), M, posY);
    doc.setFont('helvetica', 'normal');
    return posY + 3;
  };

  // 1. Sintesi KPI
  y = titoletto('Sintesi del periodo', y);
  doc.autoTable({
    startY: y,
    margin: { left: M, right: M },
    theme: 'grid',
    styles: { fontSize: 9.5, cellPadding: 2.8, halign: 'center' },
    headStyles: { fillColor: ORO, textColor: 255, halign: 'center' },
    head: [['Totale Spesa', 'Totale Merce', 'Colli Pesati', 'Prezzo Medio']],
    body: [[
      eurPdf(st.totSpeso),
      fmtKg(st.totKg) + ' kg',
      String(st.totColli) + ` (${st.ritiriCount} ritiri)`,
      eurPdf(st.prezzoMedioGenerale) + ' /kg'
    ]]
  });
  y = doc.lastAutoTable.finalY + 8;

  // 2. Quadro Fornitori (se non filtrato per singolo fornitore)
  if (!fornitoreSelezionato && st.fornitori.length) {
    y = titoletto('Quadro per Fornitore', y);
    doc.autoTable({
      startY: y,
      margin: { left: M, right: M },
      theme: 'grid',
      styles: { fontSize: 8.5, cellPadding: 2 },
      headStyles: { fillColor: ORO, textColor: 255 },
      footStyles: { fillColor: CREMA, textColor: 0, fontStyle: 'bold' },
      head: [['Fornitore', 'Ritiri', 'Colli', 'Peso (kg)', '% Peso', 'Prezzo Med.', 'Totale Speso', '% Spesa']],
      body: st.fornitori.map(f => [
        pdfTxt(f.nome),
        String(f.ritiriCount),
        String(f.colli),
        fmtKg(f.kg),
        f.percKg + '%',
        eurPdf(f.prezzoMedio) + '/kg',
        eurPdf(f.speso),
        f.percSpeso + '%'
      ]),
      foot: [['Totale Fornitori', String(st.ritiriCount), String(st.totColli), fmtKg(st.totKg), '100%', eurPdf(st.prezzoMedioGenerale) + '/kg', eurPdf(st.totSpeso), '100%']],
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } },
      didParseCell: d => { if (d.section !== 'body' && d.column.index > 0) d.cell.styles.halign = 'right'; }
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  // 3. Quadro Merci / Formaggi
  if (st.merci.length) {
    y = titoletto(fornitoreSelezionato ? `Merci ritirate da ${fornitoreSelezionato.nome}` : 'Ripartizione per Tipo di Merce / Formaggio', y);
    doc.autoTable({
      startY: y,
      margin: { left: M, right: M },
      theme: 'grid',
      styles: { fontSize: 8.5, cellPadding: 2 },
      headStyles: { fillColor: ORO, textColor: 255 },
      footStyles: { fillColor: CREMA, textColor: 0, fontStyle: 'bold' },
      head: [['Merce / Formaggio', 'Colli', 'Peso (kg)', '% Peso', 'Prezzo Med.', 'Totale Speso', '% Spesa']],
      body: st.merci.map(m => [
        pdfTxt(m.nome),
        String(m.colli),
        fmtKg(m.kg),
        m.percKg + '%',
        eurPdf(m.prezzoMedio) + '/kg',
        eurPdf(m.speso),
        m.percSpeso + '%'
      ]),
      foot: [['Totale Merci', String(st.totColli), fmtKg(st.totKg), '100%', eurPdf(st.prezzoMedioGenerale) + '/kg', eurPdf(st.totSpeso), '100%']],
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } },
      didParseCell: d => { if (d.section !== 'body' && d.column.index > 0) d.cell.styles.halign = 'right'; }
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  // 4. Andamento Mensile (se più di 1 mese)
  if (st.mesi.length > 1) {
    y = titoletto('Andamento Mensile', y);
    doc.autoTable({
      startY: y,
      margin: { left: M, right: M },
      theme: 'grid',
      styles: { fontSize: 8.5, cellPadding: 2 },
      headStyles: { fillColor: ORO, textColor: 255 },
      head: [['Mese', 'Ritiri', 'Colli', 'Peso (kg)', 'Prezzo Med.', 'Totale Speso']],
      body: st.mesi.map(m => [
        fmtMeseAnno(m.ym),
        String(m.ritiriCount),
        String(m.colli),
        fmtKg(m.kg),
        eurPdf(m.prezzoMedio) + '/kg',
        eurPdf(m.speso)
      ]),
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
      didParseCell: d => { if (d.section !== 'body' && d.column.index > 0) d.cell.styles.halign = 'right'; }
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  pdfPiePagina(doc, 'Report statistico Fatti Conti');

  const fnForn = fornitoreSelezionato ? `_${nomeFilePulito(fornitoreSelezionato.nome)}` : '';
  const nome = `Report_Statistiche${fnForn}_${intervallo.dal}_al_${intervallo.al}.pdf`;
  return { doc, nome };
}

/* ---------------- Google Drive ---------------- */

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
let gToken = null, gTokenExp = 0, tokenClient = null, tokenClientId = null;
try {
  const t = JSON.parse(sessionStorage.getItem('gtok'));
  if (t && t.exp > Date.now()) { gToken = t.token; gTokenExp = t.exp; }
} catch (e) { /* ignora */ }

function getTokenClient() {
  if (!window.google?.accounts?.oauth2) return null;
  if (!tokenClient || tokenClientId !== S.drive.clientId) {
    tokenClient = google.accounts.oauth2.initTokenClient({ client_id: S.drive.clientId, scope: DRIVE_SCOPE, callback: () => {} });
    tokenClientId = S.drive.clientId;
  }
  return tokenClient;
}

/** Ottiene un token di accesso. Va chiamata direttamente dal click (apre il popup Google). */
function ottieniToken() {
  return new Promise((resolve, reject) => {
    if (gToken && Date.now() < gTokenExp - 60000) return resolve(gToken);
    const tc = getTokenClient();
    if (!tc) return reject(new Error('Servizi Google non caricati. Controlla la connessione a internet e ricarica la pagina.'));
    tc.callback = resp => {
      if (resp.error) return reject(new Error('Accesso Google non riuscito: ' + (resp.error_description || resp.error)));
      gToken = resp.access_token;
      gTokenExp = Date.now() + resp.expires_in * 1000;
      sessionStorage.setItem('gtok', JSON.stringify({ token: gToken, exp: gTokenExp }));
      resolve(gToken);
    };
    tc.error_callback = err => reject(new Error(err.type === 'popup_closed' ? 'Accesso a Google annullato.'
      : err.type === 'popup_failed_to_open' ? 'Il browser ha bloccato la finestra di accesso Google: consenti i popup per questo sito.'
      : 'Errore accesso Google: ' + (err.message || err.type)));
    tc.requestAccessToken({ prompt: '' });
  });
}

function dimenticaToken() {
  gToken = null; gTokenExp = 0;
  sessionStorage.removeItem('gtok');
}

async function driveFetch(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + gToken } });
  if (res.status === 401) { dimenticaToken(); throw new Error('Sessione Google scaduta: premi di nuovo il pulsante.'); }
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try { const j = await res.json(); msg = j.error?.message || msg; } catch (e) { /* ignora */ }
    const err = new Error('Errore Google Drive: ' + msg);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

const qEsc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function trovaOCreaCartella(nome, parentId = 'root') {
  const q = `mimeType='application/vnd.google-apps.folder' and name='${qEsc(nome)}' and trashed=false and '${parentId}' in parents`;
  const j = await driveFetch(`${DRIVE_API}?fields=files(id)&q=${encodeURIComponent(q)}`);
  if (j.files?.length) return j.files[0].id;
  const c = await driveFetch(`${DRIVE_API}?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: nome, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] })
  });
  return c.id;
}

async function caricaFile(blob, nome, parentId, esistenteId) {
  const meta = esistenteId ? { name: nome } : { name: nome, parents: [parentId], mimeType: 'application/pdf' };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
  form.append('file', blob);
  const url = esistenteId
    ? `${DRIVE_UPLOAD}/${esistenteId}?uploadType=multipart&fields=id,webViewLink`
    : `${DRIVE_UPLOAD}?uploadType=multipart&fields=id,webViewLink`;
  return driveFetch(url, { method: esistenteId ? 'PATCH' : 'POST', body: form });
}

async function cartellaDestinazione(obj) {
  let parent = await trovaOCreaCartella(S.drive.cartella || 'Fatti Conti - Pro Forma');
  if (S.drive.perFornitore) parent = await trovaOCreaCartella(fornitoreDi(obj).nome, parent);
  return parent;
}

/** Carica (o aggiorna) su Drive il PDF di obj (pro forma o fattura generale). */
async function caricaPdfSuDrive(obj, creaFn, parent) {
  const { doc, nome } = creaFn();
  let esistente = null;
  if (obj.driveFileId) {
    try {
      const f = await driveFetch(`${DRIVE_API}/${obj.driveFileId}?fields=id,trashed,parents`);
      if (!f.trashed && f.parents?.includes(parent)) esistente = f.id;
    } catch (e) { if (e.status !== 404) throw e; }
  }
  // Se non abbiamo l'ID o non è stato trovato, cerca su Drive se esiste già un file con lo stesso nome nella cartella
  if (!esistente) {
    try {
      const q = `name='${qEsc(nome)}' and '${parent}' in parents and trashed=false`;
      const j = await driveFetch(`${DRIVE_API}?fields=files(id,webViewLink)&q=${encodeURIComponent(q)}`);
      if (j.files?.length) {
        esistente = j.files[0].id;
      }
    } catch (e) { console.warn('Controllo duplicati Drive:', e); }
  }
  const res = await caricaFile(doc.output('blob'), nome, parent, esistente);
  obj.driveFileId = res.id;
  obj.driveLink = res.webViewLink;
  obj.pdfSalvato = Date.now();
  save();
  return esistente;
}

/** Controlli comuni prima di usare Drive. Ritorna true se si può procedere. */
async function prontoPerDrive(fallbackPdf) {
  if (!S.drive.clientId) {
    if (confirm('Il collegamento diretto a Google Drive non è ancora configurato.\n\nOK = vai alle Impostazioni per configurarlo\nAnnulla = usa la condivisione del telefono')) {
      vaiTab('impostazioni');
    } else if (fallbackPdf) {
      const { doc, nome } = fallbackPdf();
      condividiFile(doc.output('blob'), nome, 'application/pdf');
    }
    return false;
  }
  if (!navigator.onLine) { alert('Sei offline. I dati restano salvati: potrai inviare il PDF a Drive quando torni connesso.'); return false; }
  try { await ottieniToken(); } catch (e) { alert(e.message); return false; }
  return true;
}

async function salvaSuDrive(obj, creaFn = () => creaPdf(obj), btn = $('#drive')) {
  if (!(await prontoPerDrive(creaFn))) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Caricamento su Google Drive…'; }
  try {
    const parent = await cartellaDestinazione(obj);
    const esistente = await caricaPdfSuDrive(obj, creaFn, parent);
    toast(esistente ? 'Copia esistente aggiornata su Drive (nessun duplicato) ✔' : 'PDF salvato su Google Drive ✔');
  } catch (e) {
    console.error(e);
    alert(e.message);
  }
  render();
}

/** Carica su Drive la fattura generale e tutte le sue pro forma */
async function salvaTuttiSuDrive(g, btn) {
  if (!(await prontoPerDrive(null))) return;
  const ritiri = ritiriDi(g).filter(r => r.pesate.length);
  const tot = ritiri.length + 1;
  let fatti = 0;
  const avanza = () => { if (btn) { btn.disabled = true; btn.textContent = `Caricamento su Drive… ${fatti}/${tot}`; } };
  avanza();
  try {
    const parent = await cartellaDestinazione(g);
    await caricaPdfSuDrive(g, () => creaPdfGenerale(g), parent);
    fatti++; avanza();
    for (const r of ritiri) {
      await caricaPdfSuDrive(r, () => creaPdf(r), parent);
      fatti++; avanza();
    }
    toast(`${fatti} PDF salvati su Google Drive ✔`);
  } catch (e) {
    console.error(e);
    alert(`${e.message}\n\nCaricati ${fatti} PDF su ${tot}. Puoi riprovare: quelli già caricati verranno aggiornati, non duplicati.`);
  }
  render();
}

/* ---------------- Importazione Fatture (PDF & XML) ---------------- */

const MP_MAP = {
  MP01: 'Contanti', MP02: 'Assegno', MP03: 'Assegno circolare', MP04: 'Contanti presso Tesoreria',
  MP05: 'Bonifico', MP06: 'Vaglia cambiario', MP07: 'Bollettino bancario', MP08: 'Carta di pagamento',
  MP09: 'RID', MP10: 'RID utenze', MP11: 'RID veloce', MP12: 'RIBA', MP13: 'MAV',
  MP16: 'Domiciliazione bancaria', MP18: 'Bollettino c/c postale', MP19: 'SEPA Direct Debit',
  MP20: 'SEPA Direct Debit CORE', MP21: 'SEPA Direct Debit B2B', MP22: 'Trattenuta su somme', MP23: 'PagoPA'
};

function itDateToIso(s) {
  const m = String(s || '').match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}

function normStr(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

function normPiva(s) {
  return String(s || '').toUpperCase().replace(/^IT/i, '').replace(/[^A-Z0-9]/g, '');
}

function trovaFornitoreCorrispondente(fInfo) {
  const targetPiva = normPiva(fInfo.piva);
  if (targetPiva) {
    const byPiva = S.fornitori.find(f => normPiva(f.piva) === targetPiva);
    if (byPiva) return byPiva;
  }
  const targetNome = normStr(fInfo.nome);
  if (targetNome) {
    const byNome = S.fornitori.find(f => normStr(f.nome) === targetNome);
    if (byNome) return byNome;
    const partial = S.fornitori.find(f => normStr(f.nome).includes(targetNome) || targetNome.includes(normStr(f.nome)));
    if (partial) return partial;
  }
  return null;
}

function trovaMerceCorrispondente(nome) {
  const target = normStr(nome);
  if (!target) return null;
  return S.merci.find(m => normStr(m.nome) === target) || null;
}

function xmlEls(parent, tagName) {
  if (!parent) return [];
  const res = [];
  const walk = el => {
    for (const ch of el.children) {
      if (ch.localName === tagName) res.push(ch);
      walk(ch);
    }
  };
  walk(parent);
  return res;
}

function xmlVal(parent, tagName) {
  const el = xmlEls(parent, tagName)[0];
  return el ? el.textContent.trim() : '';
}

function parseFatturaXml(rawText, fileName) {
  let xmlText = rawText;
  // Supporta anche file .xml.p7m estraendo il blocco FatturaElettronica
  const mXml = rawText.match(/<\?xml[\s\S]*?<\/[a-zA-Z0-9_:]*FatturaElettronica>/i)
    || rawText.match(/<[a-zA-Z0-9_:]*FatturaElettronica[\s\S]*?<\/[a-zA-Z0-9_:]*FatturaElettronica>/i);
  if (mXml) xmlText = mXml[0];

  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error(`File XML non valido: ${fileName}`);

  const cedente = xmlEls(doc.documentElement, 'CedentePrestatore')[0];
  const anag = xmlEls(cedente, 'Anagrafica')[0];
  const nomeForn = xmlVal(anag, 'Denominazione')
    || [xmlVal(anag, 'Nome'), xmlVal(anag, 'Cognome')].filter(Boolean).join(' ')
    || 'Fornitore sconosciuto';

  const idPaese = xmlVal(cedente, 'IdPaese');
  const idCodice = xmlVal(cedente, 'IdCodice');
  const piva = idCodice ? (idPaese + idCodice) : xmlVal(cedente, 'CodiceFiscale');

  const sede = xmlEls(cedente, 'Sede')[0];
  const indirizzo = [
    xmlVal(sede, 'Indirizzo'),
    [xmlVal(sede, 'CAP'), xmlVal(sede, 'Comune'), xmlVal(sede, 'Provincia') ? `(${xmlVal(sede, 'Provincia')})` : ''].filter(Boolean).join(' ')
  ].filter(Boolean).join('\n');

  const datiDoc = xmlEls(doc.documentElement, 'DatiGeneraliDocumento')[0];
  const numero = xmlVal(datiDoc, 'Numero');
  const data = xmlVal(datiDoc, 'Data').slice(0, 10) || today();
  const totaleDoc = round2(Number(xmlVal(datiDoc, 'ImportoTotaleDocumento')) || 0);

  const righe = [];
  const lotti = [];
  for (const dl of xmlEls(doc.documentElement, 'DettaglioLinee')) {
    const desc = xmlVal(dl, 'Descrizione');
    const qta = Number(xmlVal(dl, 'Quantita')) || 0;
    const prezzo = Number(xmlVal(dl, 'PrezzoUnitario')) || 0;
    const importo = round2(Number(xmlVal(dl, 'PrezzoTotale')) || 0);
    if (qta > 0 && (importo > 0 || prezzo > 0)) {
      righe.push({ nome: desc, kg: round3(qta), prezzo, importo: importo || round2(qta * prezzo) });
    } else if (/lotto/i.test(desc)) {
      lotti.push(desc.trim());
    }
  }

  let imponibile = 0, iva = 0;
  for (const dr of xmlEls(doc.documentElement, 'DatiRiepilogo')) {
    imponibile += Number(xmlVal(dr, 'ImponibileImporto')) || 0;
    iva += Number(xmlVal(dr, 'Imposta')) || 0;
  }
  imponibile = round2(imponibile || righe.reduce((s, x) => s + x.importo, 0));
  iva = round2(iva);
  const totale = round2(totaleDoc || (imponibile + iva));

  const detPag = xmlEls(doc.documentElement, 'DettaglioPagamento')[0];
  const mpCode = xmlVal(detPag, 'ModalitaPagamento');
  const modalita = MP_MAP[mpCode] || mpCode || '';
  const dataPagamento = xmlVal(detPag, 'DataScadenzaPagamento').slice(0, 10) || data;
  const importoPagamento = round2(Number(xmlVal(detPag, 'ImportoPagamento')) || totale);

  return {
    fileName,
    fonte: 'XML',
    numero,
    data,
    fornitore: { nome: nomeForn, piva, indirizzo },
    righe,
    lotti,
    imponibile,
    iva,
    totale,
    pagamento: { modalita, data: dataPagamento, importo: importoPagamento }
  };
}

async function estraiRighePdf(arrayBuffer) {
  if (!window.pdfjsLib) throw new Error('Libreria PDF.js non caricata. Ricarica la pagina.');
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pagine = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const linesMap = [];
    for (const item of tc.items) {
      const str = item.str;
      if (!str || !str.trim()) continue;
      const x = item.transform[4];
      const y = item.transform[5];
      let line = linesMap.find(l => Math.abs(l.y - y) < 3.2);
      if (!line) {
        line = { y, items: [] };
        linesMap.push(line);
      }
      line.items.push({ x, str });
    }
    linesMap.sort((a, b) => b.y - a.y);
    linesMap.forEach(l => {
      l.items.sort((a, b) => a.x - b.x);
      l.text = l.items.map(i => i.str.trim()).filter(Boolean).join(' ');
    });
    pagine.push({ width: vp.width, lines: linesMap });
  }
  return pagine;
}

async function parseFatturaPdf(arrayBuffer, fileName) {
  const pagine = await estraiRighePdf(arrayBuffer);
  const tutteRighe = pagine.flatMap(p => p.lines);
  const fullText = tutteRighe.map(l => l.text).join('\n');

  // Numero e Data fattura
  let numero = '', data = '';
  const mNumData = fullText.match(/nr\.?\s*([A-Za-z0-9\/_-]+)\s+del\s+(\d{2}\/\d{2}\/\d{4})/i);
  if (mNumData) {
    numero = mNumData[1].trim();
    data = itDateToIso(mNumData[2]);
  }
  if (!data) data = today();

  // Fornitore (colonna sinistra tra FORNITORE e PRODOTTI E SERVIZI)
  const p1 = pagine[0];
  let inForn = false;
  const fornLines = [];
  for (const l of p1.lines) {
    const t = l.text;
    if (/^FORNITORE\b/i.test(t)) { inForn = true; continue; }
    if (/^PRODOTTI E SERVIZI/i.test(t) || /^METODO DI PAGAMENTO/i.test(t)) break;
    if (inForn) {
      const leftText = l.items.filter(i => i.x < p1.width * 0.48).map(i => i.str.trim()).filter(Boolean).join(' ');
      if (leftText && !/^FORNITORE$/i.test(leftText)) fornLines.push(leftText);
    }
  }
  let nomeForn = '', piva = '', addrLines = [];
  for (const fl of fornLines) {
    const mPiva = fl.match(/P\.?\s*IVA\s*:?\s*([A-Z0-9]+)/i);
    if (mPiva) { piva = mPiva[1].trim(); continue; }
    if (!nomeForn) nomeForn = fl;
    else addrLines.push(fl);
  }
  if (!nomeForn) nomeForn = 'Fornitore da verificare';
  const indirizzo = addrLines.join('\n');

  // Prodotti e servizi
  const righe = [];
  const lotti = [];
  let inProd = false;
  for (const l of tutteRighe) {
    const t = l.text.replace(/\s+/g, ' ').trim();
    if (/^PRODOTTI E SERVIZI/i.test(t)) { inProd = true; continue; }
    if (/^(METODO DI PAGAMENTO|REGIME FISCALE|RIEPILOGO IVA|CALCOLO FATTURA)/i.test(t)) { inProd = false; continue; }
    if (!inProd) continue;
    if (/^NR\s+DESCRIZIONE/i.test(t) || /^Cod\.tipo:/i.test(t)) continue;

    // Esempio riga: "1 PROSCIUTTO STAG. LINGOTTO 5,78 KG 11,50 € 66,47 € 10 % -"
    const mProd = t.match(/^\d+\s+(.+?)\s+(\d[\d.,]*)\s+(?:[A-Z]{1,4}\s+)?(\d[\d.,]*)\s*€\s*(\d[\d.,]*)\s*€/i);
    if (mProd) {
      const desc = mProd[1].trim();
      const qta = parseNum(mProd[2]);
      const prezzo = parseNum(mProd[3]);
      const importo = parseNum(mProd[4]);
      if (qta > 0 && (importo > 0 || prezzo > 0)) {
        righe.push({ nome: desc, kg: round3(qta), prezzo, importo: round2(importo) });
      } else if (/lotto/i.test(desc)) {
        lotti.push(desc);
      }
    } else if (/lotto\s*n/i.test(t)) {
      lotti.push(t.replace(/^\d+\s+/, '').replace(/\s+0,00.*$/, '').trim());
    }
  }

  // Imponibile, IVA e Totale documento
  const trovaImportoDopo = regex => {
    const m = fullText.match(regex);
    return m ? round2(parseNum(m[1])) : NaN;
  };
  let imponibile = trovaImportoDopo(/Totale imponibile\s+(\d[\d.,]*)\s*€/i);
  if (Number.isNaN(imponibile)) imponibile = trovaImportoDopo(/Importo prodotti o servizi\s+(\d[\d.,]*)\s*€/i);
  if (Number.isNaN(imponibile)) imponibile = round2(righe.reduce((s, x) => s + x.importo, 0));

  let iva = trovaImportoDopo(/Totale IVA\s+(\d[\d.,]*)\s*€/i);
  if (Number.isNaN(iva)) iva = 0;

  let totale = trovaImportoDopo(/Netto a pagare\s+(\d[\d.,]*)\s*€/i);
  if (Number.isNaN(totale)) totale = trovaImportoDopo(/Totale documento\s+(\d[\d.,]*)\s*€/i);
  if (Number.isNaN(totale)) totale = round2(imponibile + iva);

  // Metodo di pagamento
  let modalita = '', dataPagamento = data, importoPagamento = totale;
  const idxPag = tutteRighe.findIndex(l => /^METODO DI PAGAMENTO/i.test(l.text));
  if (idxPag >= 0) {
    const bloccoPag = tutteRighe.slice(idxPag, idxPag + 8).map(l => l.text).join(' ');
    const mMod = bloccoPag.match(/\b(Assegno(?:\s+circolare)?|Bonifico|Contanti|RIBA|Carta di pagamento|RID|MAV|Rimessa diretta)\b/i);
    if (mMod) modalita = mMod[1];
    const mScad = bloccoPag.match(/(\d{2}\/\d{2}\/\d{4})\s+(\d[\d.,]*)\s*€/);
    if (mScad) {
      dataPagamento = itDateToIso(mScad[1]) || data;
      const impPag = parseNum(mScad[2]);
      if (impPag > 0) importoPagamento = round2(impPag);
    }
  }

  return {
    fileName,
    fonte: 'PDF',
    numero,
    data,
    fornitore: { nome: nomeForn, piva, indirizzo },
    righe,
    lotti,
    imponibile,
    iva,
    totale,
    pagamento: { modalita, data: dataPagamento, importo: importoPagamento }
  };
}

async function importaFileFatture(files) {
  toast('Lettura fattura in corso…');
  const fatture = [];
  const errori = [];
  for (const file of files) {
    try {
      const low = file.name.toLowerCase();
      if (low.endsWith('.xml') || low.endsWith('.p7m')) {
        const text = await file.text();
        fatture.push(parseFatturaXml(text, file.name));
      } else if (low.endsWith('.pdf')) {
        const buf = await file.arrayBuffer();
        fatture.push(await parseFatturaPdf(buf, file.name));
      } else {
        errori.push(`${file.name}: formato non supportato (usa PDF o XML).`);
      }
    } catch (err) {
      console.error(err);
      errori.push(`${file.name}: ${err.message}`);
    }
  }
  if (errori.length && !fatture.length) {
    return alert('Impossibile leggere i file selezionati:\n\n' + errori.join('\n'));
  }
  if (errori.length) {
    alert('Alcuni file non sono stati letti:\n\n' + errori.join('\n'));
  }
  if (fatture.length) mostraAnteprimaImportazione(fatture);
}

function mostraAnteprimaImportazione(fatture) {
  const dlg = $('#dialog');
  const renderForm = () => {
    let h = `<form method="dialog">
      <h2>&#128229; Anteprima Importazione (${fatture.length})</h2>
      <p class="muted" style="margin-bottom:.75rem">Verifica i dati estratti prima di confermare. Ogni fattura verrà registrata e chiusa automaticamente.</p>`;

    fatture.forEach((f, idx) => {
      const fMatch = trovaFornitoreCorrispondente(f.fornitore);
      const giaPresente = f.numero && S.ritiri.some(r => (r.note || '').includes(f.numero));
      const noteDefault = [
        f.numero ? `Fatt. nr. ${f.numero}` : '',
        f.lotti?.length ? f.lotti.join(' · ') : ''
      ].filter(Boolean).join(' · ');
      const notePagDefault = [
        f.numero ? `Fatt. ${f.numero}` : '',
        f.pagamento.modalita
      ].filter(Boolean).join(' - ');

      h += `<div class="card" style="background:var(--bg);margin-bottom:.8rem;padding:.75rem">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:.4rem">
          <b>${esc(f.fileName)}</b>
          <span class="badge">${esc(f.fonte)}</span>
        </div>
        ${giaPresente ? `<div style="background:#fff3cd;border:1px solid #ffe69c;color:#8a5a12;padding:.4rem .6rem;border-radius:6px;font-size:.82rem;margin-bottom:.5rem">&#9888; Sembra già presente un ritiro con riferimento <b>${esc(f.numero)}</b>.</div>` : ''}

        <label>Fornitore (trovato: ${esc(f.fornitore.nome)}${f.fornitore.piva ? ' · ' + esc(f.fornitore.piva) : ''})</label>
        <select name="forn_${idx}" required>
          <option value="__new__" ${!fMatch ? 'selected' : ''}>+ Crea nuovo: ${esc(f.fornitore.nome)}</option>
          ${S.fornitori.map(x => `<option value="${x.id}" ${fMatch?.id === x.id ? 'selected' : ''}>${esc(x.nome)}</option>`).join('')}
        </select>

        <div style="display:flex;gap:.5rem;margin-top:.3rem">
          <div style="flex:1"><label>Data fattura</label><input type="date" name="data_${idx}" value="${esc(f.data)}" required></div>
          <div style="flex:1"><label>Nr. fattura</label><input name="num_${idx}" value="${esc(f.numero)}"></div>
        </div>

        <label style="margin-top:.5rem">Prodotti estratti (${f.righe.length})</label>
        ${f.righe.length ? `
          <div style="border:1px solid var(--border);border-radius:8px;background:#fff;padding:.4rem .6rem;margin-bottom:.4rem">
            ${f.righe.map((r, rIdx) => {
              const mMatch = trovaMerceCorrispondente(r.nome);
              return `<div style="padding:.35rem 0;${rIdx > 0 ? 'border-top:1px solid #eee;' : ''}font-size:.85rem">
                <div style="display:flex;justify-content:space-between;gap:.4rem;align-items:center">
                  <label style="display:flex;align-items:center;gap:.35rem;margin:0;color:var(--text);font-weight:600">
                    <input type="checkbox" name="use_${idx}_${rIdx}" checked style="width:auto;margin:0">
                    ${esc(r.nome)}
                  </label>
                  <span><b>${fmtKg(r.kg)} kg</b> × ${fmtEur(r.prezzo)} = <b>${fmtEur(r.importo)}</b></span>
                </div>
                <select name="merce_${idx}_${rIdx}" style="margin-top:.25rem;font-size:.82rem;padding:.3rem">
                  <option value="__new__" ${!mMatch ? 'selected' : ''}>+ Nuova merce in listino: ${esc(r.nome)} (${fmtEur(r.prezzo)}/kg)</option>
                  ${S.merci.map(m => `<option value="${m.id}" ${mMatch?.id === m.id ? 'selected' : ''}>Collega a: ${esc(m.nome)}</option>`).join('')}
                </select>
              </div>`;
            }).join('')}
          </div>
        ` : `<p class="muted" style="color:var(--danger)">Nessuna riga prodotto riconosciuta in questo file.</p>`}

        <div style="display:flex;gap:.5rem">
          <div style="flex:1"><label>Imponibile (€)</label><input name="imp_${idx}" inputmode="decimal" value="${f.imponibile.toLocaleString('it-IT', { minimumFractionDigits: 2 })}" readonly style="background:#eee"></div>
          <div style="flex:1"><label>IVA (€)</label><input name="iva_${idx}" inputmode="decimal" value="${f.iva.toLocaleString('it-IT', { minimumFractionDigits: 2 })}" required></div>
          <div style="flex:1"><label>Totale (€)</label><input name="tot_${idx}" inputmode="decimal" value="${f.totale.toLocaleString('it-IT', { minimumFractionDigits: 2 })}" required></div>
        </div>

        <label>Note ritiro</label>
        <input name="note_${idx}" value="${esc(noteDefault)}">

        <label style="display:flex;gap:.45rem;align-items:center;margin-top:.6rem;color:var(--text);font-weight:600">
          <input type="checkbox" name="chiudi_${idx}" checked style="width:auto;margin:0">
          Chiudi ritiro e registra saldo in Fattura Generale
        </label>
        <div style="display:flex;gap:.5rem;margin-top:.2rem">
          <div style="flex:1"><label>Data saldo</label><input type="date" name="pData_${idx}" value="${esc(f.pagamento.data || f.data)}"></div>
          <div style="flex:1"><label>Importo saldo (€)</label><input name="pImp_${idx}" inputmode="decimal" value="${f.pagamento.importo.toLocaleString('it-IT', { minimumFractionDigits: 2 })}"></div>
        </div>
        <label>Note pagamento</label>
        <input name="pNote_${idx}" value="${esc(notePagDefault)}">
      </div>`;
    });

    h += `<div class="btn-row">
      <button value="cancel" class="btn" formnovalidate>Annulla</button>
      <button value="ok" class="btn primary">Importa e Chiudi Fattura</button>
    </div></form>`;
    dlg.innerHTML = h;
  };

  renderForm();
  const form = $('form', dlg);
  form.addEventListener('submit', e => {
    if (e.submitter?.value !== 'ok') return;
    const fd = new FormData(form);
    let importati = 0;

    for (let idx = 0; idx < fatture.length; idx++) {
      const f = fatture[idx];
      let fornId = fd.get(`forn_${idx}`);
      if (fornId === '__new__') {
        const nuovoF = {
          id: uid(),
          nome: f.fornitore.nome,
          indirizzo: f.fornitore.indirizzo || '',
          piva: f.fornitore.piva || '',
          telefono: '',
          email: ''
        };
        S.fornitori.push(nuovoF);
        fornId = nuovoF.id;
      }
      const fornObj = S.fornitori.find(x => x.id === fornId);

      const dataR = String(fd.get(`data_${idx}`) || f.data || today());
      const anno = dataR.slice(0, 4);
      S.contatori[anno] = (S.contatori[anno] || 0) + 1;

      const ivaVal = round2(parseNum(fd.get(`iva_${idx}`)) || 0);
      const chiudiGen = fd.get(`chiudi_${idx}`) === 'on';

      const r = {
        id: uid(),
        numero: S.contatori[anno],
        anno,
        data: dataR,
        fornitoreId: fornId,
        fornitoreSnap: fornObj ? { ...fornObj } : null,
        righe: {},
        pesate: [],
        iva: ivaVal,
        note: String(fd.get(`note_${idx}`) || '').trim(),
        chiuso: chiudiGen,
        pdfSalvato: null,
        creato: Date.now()
      };

      f.righe.forEach((riga, rIdx) => {
        if (fd.get(`use_${idx}_${rIdx}`) !== 'on') return;
        let mId = fd.get(`merce_${idx}_${rIdx}`);
        if (mId === '__new__') {
          // Controlla se una precedente riga dello stesso import ha già creato questa merce
          const esistente = trovaMerceCorrispondente(riga.nome);
          if (esistente) {
            mId = esistente.id;
          } else {
            const nuovaM = {
              id: uid(),
              nome: riga.nome,
              prezzo: riga.prezzo,
              fornitoriIds: [fornId],
              storico: [{ dal: dataR, prezzo: riga.prezzo }]
            };
            S.merci.push(nuovaM);
            mId = nuovaM.id;
          }
        }
        const mObj = getMerce(mId);
        if (mObj && mObj.fornitoriIds?.length && !mObj.fornitoriIds.includes(fornId)) {
          mObj.fornitoriIds.push(fornId);
        }
        r.righe[mId] = { nome: mObj?.nome || riga.nome, prezzo: riga.prezzo };
        r.pesate.push({ id: uid(), merceId: mId, peso: riga.kg, ora: '' });
      });

      const g = creaNuovaGenerale(fornId);
      r.generaleId = g.id;
      if (chiudiGen) {
        const pData = String(fd.get(`pData_${idx}`) || dataR);
        const pImp = round2(parseNum(fd.get(`pImp_${idx}`)) || calcola(r).totale);
        const pNote = String(fd.get(`pNote_${idx}`) || '').trim();
        g.chiusa = true;
        g.saldo = { data: pData, importo: pImp, note: pNote };
      }

      S.ritiri.push(r);
      importati++;
    }

    save();
    render();
    toast(importati === 1 ? 'Fattura importata e chiusa ✔' : `${importati} fatture importate e chiuse ✔`);
  });

  dlg.showModal();
}

/* ---------------- Offline ---------------- */

const FILE_ESSENZIALI = ['index.html', 'app.js', 'style.css', 'lib/jspdf.umd.min.js', 'lib/jspdf.plugin.autotable.min.js', 'lib/pdf.min.js', 'lib/pdf.worker.min.js'];

async function verificaOffline() {
  const el = $('#statoOffline');
  if (!el) return;
  let msg;
  if (!('serviceWorker' in navigator) || !('caches' in window)) {
    msg = '&#10060; Questo browser non supporta l\'uso offline.';
  } else if (!location.protocol.startsWith('http')) {
    msg = '&#10060; L\'app è aperta come file: per l\'uso offline va aperta dal suo indirizzo web (es. GitHub Pages).';
  } else {
    const mancanti = [];
    for (const f of FILE_ESSENZIALI) {
      if (!(await caches.match(new URL(f, location.href).href, { ignoreSearch: true }))) mancanti.push(f);
    }
    const attivo = !!navigator.serviceWorker.controller;
    msg = !mancanti.length && attivo
      ? '&#9989; Pronta: l\'app funziona anche senza internet (solo il salvataggio su Google Drive richiede la connessione).'
      : !mancanti.length
        ? '&#9203; Quasi pronta: chiudi e riapri l\'app una volta con internet.'
        : '&#9888;&#65039; Copia offline non ancora completa: apri l\'app con internet e attendi qualche secondo, poi ricontrolla qui.';
  }
  el.innerHTML = msg;
}

function aggiornaBadgeOffline() {
  $('#offline').classList.toggle('hidden', navigator.onLine);
}
window.addEventListener('online', aggiornaBadgeOffline);
window.addEventListener('offline', aggiornaBadgeOffline);

/* ---------------- Avvio ---------------- */

history.replaceState({}, '');
setupLockScreenListeners();
verificaBloccoAllAvvio();
render();
aggiornaBadgeOffline();
aggiornaBadgeSync();

if (S.cloud?.url && S.cloud?.token?.access_token && navigator.onLine && (!S.sicurezza?.bloccoAttivo || appSbloccata)) {
  sbCaricaDati(true).catch(e => console.warn('Sync avvio:', e));
}

window.addEventListener('online', () => {
  aggiornaBadgeOffline();
  aggiornaBadgeSync();
  if (S.cloud?.autoSync && S.cloud?.url && S.cloud?.token?.access_token) {
    sbCaricaDati(true).catch(() => {});
  }
});
window.addEventListener('offline', () => {
  aggiornaBadgeOffline();
  aggiornaBadgeSync();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && navigator.onLine && S.cloud?.autoSync && S.cloud?.url && S.cloud?.token?.access_token && (!S.sicurezza?.bloccoAttivo || appSbloccata)) {
    sbCaricaDati(true).catch(() => {});
  }
});

$('#syncBadge')?.addEventListener('click', () => {
  vaiTab('impostazioni');
  setTimeout(() => $('#cardCloud')?.scrollIntoView({ behavior: 'smooth' }), 100);
});

if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  const avevaController = !!navigator.serviceWorker.controller;
  let ricaricandoSw = false;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then(reg => { if (navigator.onLine) reg.update().catch(() => {}); })
    .catch(console.warn);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    verificaOffline();
    if (avevaController && !ricaricandoSw) {
      ricaricandoSw = true;
      location.reload();
    }
  });
}
