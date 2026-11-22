'use strict';

/**
 * Integración con Kommo CRM (API v4, token de larga duración).
 *
 * - Cada lead del embudo se crea en Kommo como contacto + lead dentro del pipeline configurado.
 * - Las etapas de Sofía se reflejan como etapas (statuses) del pipeline.
 * - Si un asesor mueve el lead de etapa en Kommo, el bot lo detecta y Sofía cambia su objetivo.
 */

const store = require('./db');
const logger = require('./logger');

const SUBDOMAIN = (process.env.KOMMO_SUBDOMAIN || '').trim();
const TOKEN = (process.env.KOMMO_ACCESS_TOKEN || '').trim();
const BASE_URL = (process.env.KOMMO_BASE_URL || (SUBDOMAIN ? `https://${SUBDOMAIN}.kommo.com` : '')).replace(/\/$/, '');
const PIPELINE_NAME = process.env.KOMMO_PIPELINE_NAME || 'Moné Gardens · Sofía';
const LEAD_SUFFIX = process.env.KOMMO_LEAD_SUFFIX || 'Moné Gardens';
const RESPONSIBLES = (process.env.KOMMO_RESPONSIBLE_USER_IDS || '')
  .split(',')
  .map((n) => parseInt(n.trim(), 10))
  .filter(Boolean);

const WON = 142;
const LOST = 143;

// Etapas de Kommo que crea el script de configuración, en orden.
// "vendido" y "perdido" usan las etapas de sistema 142 (ganado) y 143 (perdido).
const KOMMO_STAGES = [
  { key: 'nuevo', name: 'Nuevo', color: '#d6eaff' },
  { key: 'en_conversacion', name: 'En conversación', color: '#c1e0ff' },
  { key: 'calificado', name: 'Calificado', color: '#fffd7f' },
  { key: 'visita_agendada', name: 'Visita agendada', color: '#ffce5a' },
  { key: 'visita_confirmada', name: 'Visita confirmada', color: '#ffdc7f' },
  { key: 'visito', name: 'Visitó', color: '#deff81' },
  { key: 'negociacion', name: 'Negociación', color: '#87f2c0' },
  { key: 'reserva', name: 'Reserva', color: '#ebffb1' },
  { key: 'sin_respuesta', name: 'Sin respuesta', color: '#e6e8ea' },
  { key: 'descalificado', name: 'Descalificado', color: '#f2f3f4' },
];

// Campos personalizados del lead que usa el bot.
const LEAD_FIELDS = [
  { key: 'presupuesto', name: 'Presupuesto', type: 'text' },
  { key: 'tipo_credito', name: 'Forma de pago', type: 'text' },
  { key: 'fecha_visita', name: 'Fecha de visita', type: 'text' },
  { key: 'temperatura', name: 'Temperatura', type: 'text' },
  { key: 'interes', name: 'Interés', type: 'text' },
  { key: 'calificacion', name: 'Calificación IA', type: 'text' },
];

function isConfigured() {
  return Boolean(BASE_URL && TOKEN);
}

function leadUrl(id) {
  return id && BASE_URL ? `${BASE_URL}/leads/detail/${id}` : null;
}

// ---------------------------------------------------------------------------
// Cliente HTTP con límite de ritmo (Kommo permite 7 req/s; usamos ~4 req/s)
// ---------------------------------------------------------------------------
const MIN_GAP_MS = 250;
let lastRequestAt = 0;
let queue = Promise.resolve();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class KommoError extends Error {
  constructor(status, body, path) {
    super(`Kommo ${status} en ${path}: ${typeof body === 'string' ? body : JSON.stringify(body)}`.slice(0, 800));
    this.status = status;
    this.body = body;
  }
}

async function rawRequest(method, path, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastRequestAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();

    let res;
    try {
      res = await fetch(`${BASE_URL}/api/v4${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30 * 1000),
      });
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(1000 * 2 ** attempt);
      continue;
    }

    if (res.status === 204) return null;
    const text = await res.text();
    let data = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      /* respuesta no JSON */
    }
    if (res.ok) return data;
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(1500 * 2 ** attempt);
      continue;
    }
    throw new KommoError(res.status, data, path);
  }
  throw new Error('Kommo: reintentos agotados');
}

/** Serializa las llamadas para respetar el límite de Kommo. */
function request(method, path, body) {
  const task = queue.then(() => rawRequest(method, path, body));
  queue = task.catch(() => {});
  return task;
}

const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body),
  patch: (path, body) => request('PATCH', path, body),
};

// ---------------------------------------------------------------------------
// Configuración de la cuenta (pipeline, etapas y campos)
// ---------------------------------------------------------------------------
let config = null; // { pipelineId, statusByKey, keyByStatus, fieldIds }

function normalize(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

async function listPipelines() {
  const data = await api.get('/leads/pipelines');
  return (data && data._embedded && data._embedded.pipelines) || [];
}

async function listLeadFields() {
  const out = [];
  for (let page = 1; page < 20; page++) {
    const data = await api.get(`/leads/custom_fields?limit=250&page=${page}`);
    const fields = (data && data._embedded && data._embedded.custom_fields) || [];
    out.push(...fields);
    if (fields.length < 250) break;
  }
  return out;
}

function findPipeline(pipelines) {
  const byId = parseInt(process.env.KOMMO_PIPELINE_ID || '', 10);
  if (byId) return pipelines.find((p) => p.id === byId) || null;
  return pipelines.find((p) => normalize(p.name) === normalize(PIPELINE_NAME)) || null;
}

/** Lee el pipeline, sus etapas y los campos del lead. No crea nada. */
async function loadConfig() {
  const pipelines = await listPipelines();
  const pipeline = findPipeline(pipelines);
  if (!pipeline) {
    throw new Error(
      `No encuentro el pipeline "${process.env.KOMMO_PIPELINE_ID || PIPELINE_NAME}" en Kommo. Ejecuta: npm run kommo:setup`
    );
  }
  const statuses = (pipeline._embedded && pipeline._embedded.statuses) || [];

  let custom = {};
  try {
    custom = JSON.parse(process.env.KOMMO_STAGE_MAP || '{}');
  } catch (_) {
    logger.warn('KOMMO_STAGE_MAP no es JSON válido; se ignora');
  }

  const statusByKey = { vendido: WON, perdido: LOST };
  for (const st of KOMMO_STAGES) {
    const match = statuses.find((s) => normalize(s.name) === normalize(st.name));
    if (match) statusByKey[st.key] = match.id;
  }
  for (const [key, id] of Object.entries(custom)) statusByKey[key] = Number(id);

  const missing = KOMMO_STAGES.filter((s) => !statusByKey[s.key]).map((s) => s.name);
  if (missing.length) {
    logger.warn(`Etapas sin equivalente en Kommo (se usará la más cercana): ${missing.join(', ')}`);
  }

  const keyByStatus = {};
  for (const [key, id] of Object.entries(statusByKey)) if (!keyByStatus[id]) keyByStatus[id] = key;

  const fields = await listLeadFields();
  const fieldIds = {};
  for (const f of LEAD_FIELDS) {
    const match = fields.find((x) => normalize(x.name) === normalize(f.name));
    if (match) fieldIds[f.key] = match.id;
  }

  config = { pipelineId: pipeline.id, pipelineName: pipeline.name, statusByKey, keyByStatus, fieldIds };
  logger.info('Kommo conectado', {
    pipeline: pipeline.name,
    pipelineId: pipeline.id,
    etapas: Object.keys(statusByKey).length,
    campos: Object.keys(fieldIds).length,
  });
  return config;
}

/**
 * Crea (si faltan) el pipeline, sus etapas y los campos personalizados.
 * Requiere un token de un usuario administrador.
 */
async function setupAccount() {
  const pipelines = await listPipelines();
  let pipeline = findPipeline(pipelines);
  const created = { pipeline: false, etapas: [], campos: [] };

  if (!pipeline) {
    const res = await api.post('/leads/pipelines', [
      {
        name: PIPELINE_NAME,
        sort: (pipelines.length + 1) * 10,
        is_main: false,
        is_unsorted_on: false,
        _embedded: {
          statuses: [
            ...KOMMO_STAGES.map((s, i) => ({ name: s.name, sort: (i + 1) * 10, color: s.color })),
            { id: WON, name: 'Vendido' },
            { id: LOST, name: 'Perdido' },
          ],
        },
      },
    ]);
    pipeline = res._embedded.pipelines[0];
    created.pipeline = true;
    created.etapas = KOMMO_STAGES.map((s) => s.name);
  } else {
    const existing = ((pipeline._embedded && pipeline._embedded.statuses) || []).map((s) => normalize(s.name));
    const toAdd = KOMMO_STAGES.filter((s) => !existing.includes(normalize(s.name)));
    if (toAdd.length) {
      await api.post(
        `/leads/pipelines/${pipeline.id}/statuses`,
        toAdd.map((s) => ({ name: s.name, sort: (KOMMO_STAGES.indexOf(s) + 1) * 10, color: s.color }))
      );
      created.etapas = toAdd.map((s) => s.name);
    }
  }

  const fields = await listLeadFields();
  const toCreate = LEAD_FIELDS.filter((f) => !fields.some((x) => normalize(x.name) === normalize(f.name)));
  if (toCreate.length) {
    await api.post('/leads/custom_fields', toCreate.map((f) => ({ name: f.name, type: f.type })));
    created.campos = toCreate.map((f) => f.name);
  }

  await loadConfig();
  return { ...created, pipelineId: config.pipelineId, pipelineName: config.pipelineName };
}

async function listUsers() {
  const data = await api.get('/users?limit=250');
  return ((data && data._embedded && data._embedded.users) || []).map((u) => ({ id: u.id, name: u.name, email: u.email }));
}

// ---------------------------------------------------------------------------
// Conversión de un lead local al formato de Kommo
// ---------------------------------------------------------------------------
function statusFor(etapa) {
  const map = config.statusByKey;
  if (map[etapa]) return map[etapa];
  // Etapas sin equivalente: se usa la etapa anterior más cercana que exista.
  const order = KOMMO_STAGES.map((s) => s.key);
  for (let i = order.indexOf(etapa); i >= 0; i--) if (map[order[i]]) return map[order[i]];
  return map.nuevo || null;
}

function parseBudget(text) {
  const m = String(text || '')
    .toLowerCase()
    .replace(/,/g, '')
    .match(/(\d+(?:\.\d+)?)\s*(k|mil)?/);
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (m[2]) n *= 1000;
  return n >= 10000 ? Math.round(n) : null;
}

function leadName(lead) {
  return `${lead.nombre || lead.profile_name || `+${lead.phone}`} · ${LEAD_SUFFIX}`;
}

function customFields(lead) {
  const out = [];
  for (const f of LEAD_FIELDS) {
    const id = config.fieldIds[f.key];
    const value = lead[f.key];
    if (id && value) out.push({ field_id: id, values: [{ value: String(value).slice(0, 250) }] });
  }
  return out;
}

function tagsFor(lead) {
  const tags = [{ name: 'Sofía IA' }, { name: 'WhatsApp' }];
  if (lead.temperatura) tags.push({ name: lead.temperatura });
  if (lead.etapa === 'descalificado') tags.push({ name: 'Descalificado' });
  return tags;
}

function noteFor(lead) {
  const lines = [
    `🤖 Sofía · Etapa: ${lead.etapa}`,
    lead.temperatura ? `Temperatura: ${lead.temperatura}` : null,
    lead.presupuesto || lead.tipo_credito ? `Presupuesto / pago: ${[lead.presupuesto, lead.tipo_credito].filter(Boolean).join(' · ')}` : null,
    lead.fecha_visita ? `Visita: ${lead.fecha_visita}` : null,
    lead.notas ? `Resumen: ${lead.notas}` : null,
  ].filter(Boolean);
  return lines.join('\n');
}

function hash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return String(h);
}

function nextResponsible() {
  if (!RESPONSIBLES.length) return undefined;
  const n = parseInt(store.kvGet('kommo_rr') || '0', 10);
  store.kvSet('kommo_rr', n + 1);
  return RESPONSIBLES[n % RESPONSIBLES.length];
}

async function findContactByPhone(phone) {
  const data = await api.get(`/contacts?query=${encodeURIComponent(phone)}&limit=5`);
  const contacts = (data && data._embedded && data._embedded.contacts) || [];
  const digits = (v) => String(v || '').replace(/\D/g, '');
  return (
    contacts.find((c) =>
      (c.custom_fields_values || []).some(
        (f) => f.field_code === 'PHONE' && (f.values || []).some((v) => digits(v.value).endsWith(phone.slice(-9)))
      )
    ) || null
  );
}

async function createInKommo(lead) {
  const status_id = statusFor(lead.etapa);
  const base = {
    name: leadName(lead),
    pipeline_id: config.pipelineId,
    status_id,
    custom_fields_values: customFields(lead),
    tags_to_add: tagsFor(lead),
  };
  const price = parseBudget(lead.presupuesto);
  if (price) base.price = price;
  const responsible = nextResponsible();
  if (responsible) base.responsible_user_id = responsible;

  const existing = await findContactByPhone(lead.phone);
  if (existing) {
    // Contacto ya existente en Kommo: se crea el lead y se vincula al contacto.
    const res = await api.post('/leads', [base]);
    const leadId = res._embedded.leads[0].id;
    await api.post(`/leads/${leadId}/link`, [{ to_entity_id: existing.id, to_entity_type: 'contacts' }]);
    return { leadId, contactId: existing.id, status_id };
  }

  const contact = {
    first_name: lead.nombre || lead.profile_name || `+${lead.phone}`,
    custom_fields_values: [{ field_code: 'PHONE', values: [{ value: `+${lead.phone}`, enum_code: 'MOB' }] }],
  };
  if (responsible) contact.responsible_user_id = responsible;
  const res = await api.post('/leads/complex', [{ ...base, _embedded: { contacts: [contact] } }]);
  return { leadId: res[0].id, contactId: res[0].contact_id, status_id };
}

async function updateInKommo(lead) {
  const status_id = statusFor(lead.etapa);
  const body = {
    name: leadName(lead),
    custom_fields_values: customFields(lead),
    tags_to_add: tagsFor(lead),
  };
  const price = parseBudget(lead.presupuesto);
  if (price) body.price = price;
  if (status_id && status_id !== lead.kommo_status_id) {
    body.status_id = status_id;
    body.pipeline_id = config.pipelineId;
  }
  if (!body.custom_fields_values.length) delete body.custom_fields_values;
  await api.patch(`/leads/${lead.kommo_lead_id}`, body);
  return { status_id: body.status_id || lead.kommo_status_id };
}

// ---------------------------------------------------------------------------
// Sincronización
// ---------------------------------------------------------------------------
async function pushLead(lead) {
  let kommoLeadId = lead.kommo_lead_id;
  let status_id;
  if (!kommoLeadId) {
    const res = await createInKommo(lead);
    kommoLeadId = res.leadId;
    status_id = res.status_id;
    store.updateLead(lead.phone, { kommo_lead_id: res.leadId, kommo_contact_id: res.contactId });
    logger.info('Lead creado en Kommo', { phone: lead.phone, kommoLeadId });
  } else {
    ({ status_id } = await updateInKommo(lead));
  }

  // Nota con el resumen solo si cambió algo relevante.
  const note = noteFor(lead);
  const noteHash = hash(note);
  if (noteHash !== lead.kommo_note_hash && (lead.notas || lead.etapa !== 'nuevo')) {
    await api.post('/leads/notes', [{ entity_id: kommoLeadId, note_type: 'common', params: { text: note } }]);
  }

  const fresh = store.getLead(lead.phone);
  store.updateLead(lead.phone, {
    kommo_status_id: status_id,
    kommo_note_hash: noteHash,
    kommo_error: null,
    // Si el lead cambió mientras se sincronizaba, queda pendiente para la próxima vuelta.
    kommo_dirty: fresh.updated_at === lead.updated_at && fresh.etapa === lead.etapa ? 0 : 1,
  });
}

/**
 * @param {object} deps
 * @param {(phone: string, etapa: string, por: string) => void} deps.setEtapa
 */
function startSync({ setEtapa, pushMs = 20 * 1000, pullMs = 2 * 60 * 1000 }) {
  if (!isConfigured()) {
    logger.warn('Kommo no configurado (KOMMO_SUBDOMAIN / KOMMO_ACCESS_TOKEN): los leads no se enviarán al CRM');
    return { push: async () => {}, pull: async () => {}, ready: Promise.resolve(false) };
  }

  let pushing = false;
  let pulling = false;
  let ready = false;

  async function ensureConfig() {
    if (config) return true;
    try {
      await loadConfig();
      ready = true;
      return true;
    } catch (err) {
      logger.error(`Kommo: ${err.message}`);
      return false;
    }
  }

  async function push() {
    if (pushing || !(await ensureConfig())) return;
    pushing = true;
    try {
      for (const lead of store.kommoDirtyLeads()) {
        try {
          await pushLead(lead);
        } catch (err) {
          logger.error('Error sincronizando lead con Kommo', { phone: lead.phone, error: err.message });
          store.updateLead(lead.phone, { kommo_error: err.message.slice(0, 300) });
          if (err.status === 401 || err.status === 403) break; // token inválido: no insistir
        }
      }
    } finally {
      pushing = false;
    }
  }

  async function pull() {
    if (pulling || !(await ensureConfig())) return;
    pulling = true;
    try {
      const since = parseInt(store.kvGet('kommo_pull_from') || '0', 10) || Math.floor(Date.now() / 1000) - 3600;
      const startedAt = Math.floor(Date.now() / 1000);
      for (let page = 1; page < 40; page++) {
        const data = await api.get(
          `/leads?filter[pipeline_id][]=${config.pipelineId}&filter[updated_at][from]=${since - 60}&order[updated_at]=asc&limit=250&page=${page}`
        );
        const leads = (data && data._embedded && data._embedded.leads) || [];
        for (const k of leads) {
          const local = store.leadByKommoId(k.id);
          if (!local || k.status_id === local.kommo_status_id) continue;
          const key = config.keyByStatus[k.status_id];
          store.updateLead(local.phone, { kommo_status_id: k.status_id });
          if (!key) {
            logger.warn('Etapa de Kommo sin equivalente en el embudo', { phone: local.phone, status_id: k.status_id });
            continue;
          }
          // Un lead descalificado se guarda como "perdido" (143) en Kommo: no lo convertimos en perdido.
          if (key === 'perdido' && local.etapa === 'descalificado') continue;
          if (key !== local.etapa) {
            setEtapa(local.phone, key, 'crm');
            store.updateLead(local.phone, { kommo_dirty: 0, kommo_status_id: k.status_id });
          }
        }
        if (leads.length < 250) break;
      }
      store.kvSet('kommo_pull_from', startedAt);
    } catch (err) {
      logger.error('Error leyendo cambios desde Kommo', { error: err.message });
    } finally {
      pulling = false;
    }
  }

  setInterval(push, pushMs).unref();
  setInterval(pull, pullMs).unref();
  setTimeout(push, 3 * 1000).unref();
  setTimeout(pull, 15 * 1000).unref();
  return { push, pull, ready: ensureConfig(), isReady: () => ready };
}

async function healthCheck() {
  if (!isConfigured()) return 'not_configured';
  try {
    await api.get('/account');
    return config ? `ok (${config.pipelineName})` : 'ok (pipeline sin cargar)';
  } catch (err) {
    return `error: ${err.message}`;
  }
}

module.exports = {
  isConfigured,
  setupAccount,
  loadConfig,
  listUsers,
  startSync,
  healthCheck,
  leadUrl,
  KOMMO_STAGES,
  LEAD_FIELDS,
  _api: api,
};
