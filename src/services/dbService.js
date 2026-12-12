'use strict';
const mysql = require('mysql2/promise');
const { config, isDbConfigured } = require('../config');
const kycStatusStore = require('./kycStatusStore');
const logger = require('../logger');

let pool = null;
const META_TTL_MS = 10 * 60 * 1000;
const STATS_TTL_MS = 60 * 1000;

let metaCache = { at: 0, doctors: [], docNameByIhs: new Map(), units: [] };
let statsCache = { at: 0, data: null };

function getPool() {
  if (pool) return pool;
  if (!isDbConfigured()) {
    const err = new Error('Konfigurasi database MySQL belum diisi di .env');
    err.status = 503;
    throw err;
  }
  pool = mysql.createPool({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    waitForConnections: true,
    connectionLimit: 10,
    connectTimeout: 5000,
    dateStrings: true,
  });
  return pool;
}

function setPool(customPool) {
  pool = customPool;
  metaCache = { at: 0, doctors: [], docNameByIhs: new Map(), units: [] };
  statsCache = { at: 0, data: null };
}

function invalidateStats() {
  statsCache = { at: 0, data: null };
}

async function pingDb() {
  if (!isDbConfigured() && !pool) return { configured: false, ok: false, message: 'DB belum dikonfigurasi' };
  try {
    await getPool().query('SELECT 1');
    return { configured: true, ok: true, host: config.db.host, database: config.db.database };
  } catch (e) {
    logger.warn('db_ping_failed', { message: e.message });
    return { configured: true, ok: false, message: e.message };
  }
}

async function ensureMeta() {
  if (metaCache.at && Date.now() - metaCache.at < META_TTL_MS) return metaCache;
  const p = getPool();
  const [docs] = await p.query(`
    SELECT
      ihs_id_dokter,
      MAX(NULLIF(TRIM(dokter_nama), '')) AS dokter_nama,
      MAX(NULLIF(TRIM(dokter_nik), '')) AS dokter_nik
    FROM kunjungan_billing
    WHERE ihs_id_dokter REGEXP '^[0-9]+$'
    GROUP BY ihs_id_dokter
    ORDER BY dokter_nama ASC
  `);
  const [unitRows] = await p.query(`
    SELECT DISTINCT TRIM(nama_unit) AS nama_unit
    FROM kunjungan_billing
    WHERE nama_unit IS NOT NULL AND TRIM(nama_unit) != ''
    ORDER BY nama_unit ASC
  `);

  const docNameByIhs = new Map();
  const docNameByNik = new Map();
  try {
    const [kunjDocs] = await p.query(`
      SELECT TRIM(dokter_id) AS dokter_nik, MAX(NULLIF(TRIM(dokter_nama), '')) AS dokter_nama
      FROM kunjungan
      WHERE dokter_id REGEXP '^[0-9]{16}$' AND dokter_nama IS NOT NULL AND TRIM(dokter_nama) != ''
      GROUP BY TRIM(dokter_id)
    `);
    for (const kd of kunjDocs) {
      if (kd.dokter_nik && kd.dokter_nama) docNameByNik.set(String(kd.dokter_nik), String(kd.dokter_nama).trim());
    }
  } catch (_) {
    /* tabel kunjungan opsional */
  }

  const doctors = [];
  const seenNiks = new Set();
  for (const d of docs) {
    const nik = d.dokter_nik ? String(d.dokter_nik).trim() : '';
    const name = (d.dokter_nama ? String(d.dokter_nama).trim() : '') || (nik && docNameByNik.get(nik)) || '';
    if (name) docNameByIhs.set(String(d.ihs_id_dokter), name);
    if (nik) seenNiks.add(nik);
    doctors.push({
      ihs_id_dokter: String(d.ihs_id_dokter),
      dokter_nama: name || `Dokter (${d.ihs_id_dokter})`,
      dokter_nik: nik,
    });
  }
  for (const [nik, name] of docNameByNik.entries()) {
    if (!seenNiks.has(nik)) {
      doctors.push({ ihs_id_dokter: '', dokter_nama: name, dokter_nik: nik });
    }
  }

  metaCache = {
    at: Date.now(),
    doctors,
    docNameByIhs,
    docNameByNik,
    units: unitRows.map((u) => u.nama_unit).filter(Boolean),
  };
  return metaCache;
}

function isValidPatientIhs(v) {
  return typeof v === 'string' && /^P[0-9A-Za-z]+$/.test(v.trim());
}

function isValidDoctorIhs(v) {
  return typeof v === 'string' && /^[0-9]+$/.test(v.trim());
}

async function listDoctors() {
  const meta = await ensureMeta();
  return meta.doctors;
}

/**
 * Daftar kunjungan untuk modul SSRME.
 * Memperkaya `dokter_nama` dari cache dokter ketika baris terbaru memiliki dokter_nama NULL.
 */
async function listSsrmeVisits({ q = '', unit = '', onlyReady = true, page = 1, limit = 20 } = {}) {
  const p = getPool();
  const meta = await ensureMeta();

  const cleanPage = Math.max(1, Number(page) || 1);
  const cleanLimit = Math.min(50, Math.max(5, Number(limit) || 20));
  const offset = (cleanPage - 1) * cleanLimit;

  const where = ["pasien_nama IS NOT NULL AND TRIM(pasien_nama) != ''"];
  const params = [];

  if (onlyReady) {
    where.push("ihs_id_pasien LIKE 'P%' AND ihs_id_dokter REGEXP '^[0-9]+$'");
  }

  const cleanUnit = String(unit || '').trim();
  if (cleanUnit) {
    where.push('nama_unit = ?');
    params.push(cleanUnit);
  }

  const cleanQ = String(q || '').trim();
  if (cleanQ) {
    const like = `%${cleanQ}%`;
    const matchedDocIds = meta.doctors
      .filter((d) => d.dokter_nama.toLowerCase().includes(cleanQ.toLowerCase()))
      .map((d) => d.ihs_id_dokter);

    if (matchedDocIds.length > 0 && matchedDocIds.length <= 20) {
      where.push(
        `(no_rm LIKE ? OR pasien_nama LIKE ? OR ihs_id_pasien LIKE ? OR nik_pasien LIKE ? OR dokter_nama LIKE ? OR ihs_id_dokter IN (${matchedDocIds.map(() => '?').join(',')}))`
      );
      params.push(like, like, like, like, like, ...matchedDocIds);
    } else {
      where.push('(no_rm LIKE ? OR pasien_nama LIKE ? OR ihs_id_pasien LIKE ? OR nik_pasien LIKE ? OR dokter_nama LIKE ?)');
      params.push(like, like, like, like, like);
    }
  }

  const whereSql = 'WHERE ' + where.join(' AND ');

  const [[countRow]] = await p.query(`SELECT COUNT(*) AS total FROM kunjungan_billing ${whereSql}`, params);
  const [rows] = await p.query(
    `SELECT
      id, kunjungan_id, pelayanan_id, no_rm,
      ihs_id_pasien, pasien_nama, nik_pasien,
      ihs_id_dokter, dokter_nik, dokter_nama, nama_unit,
      tgl_kunjungan, diagnosa_kode, diagnosa_nama
    FROM kunjungan_billing
    ${whereSql}
    ORDER BY id DESC
    LIMIT ? OFFSET ?`,
    [...params, cleanLimit, offset]
  );

  const normalized = rows.map((r) => {
    const pid = r.ihs_id_pasien ? String(r.ihs_id_pasien).trim() : '';
    const did = r.ihs_id_dokter ? String(r.ihs_id_dokter).trim() : '';
    const dNik = r.dokter_nik ? String(r.dokter_nik).trim() : '';
    const dNameRaw = r.dokter_nama ? String(r.dokter_nama).trim() : '';
    const dName = dNameRaw || meta.docNameByIhs.get(did) || (dNik && meta.docNameByNik.get(dNik)) || '';
    const ready = isValidPatientIhs(pid) && isValidDoctorIhs(did) && Boolean(dName);

    return {
      id: r.id,
      kunjungan_id: r.kunjungan_id,
      pelayanan_id: r.pelayanan_id,
      no_rm: r.no_rm || '',
      patient_id: isValidPatientIhs(pid) ? pid : '',
      patient_name: r.pasien_nama ? String(r.pasien_nama).trim() : '',
      nik_pasien: r.nik_pasien ? String(r.nik_pasien).trim() : '',
      practitioner_id: isValidDoctorIhs(did) ? did : '',
      practitioner_name: dName,
      nama_unit: r.nama_unit || '',
      tgl_kunjungan: r.tgl_kunjungan || '',
      diagnosa_kode: r.diagnosa_kode || '',
      diagnosa_nama: r.diagnosa_nama || '',
      ready,
    };
  });

  return {
    rows: normalized,
    total: Number(countRow.total) || 0,
    page: cleanPage,
    limit: cleanLimit,
    units: meta.units,
  };
}

async function getKycStats() {
  if (statsCache.data && Date.now() - statsCache.at < STATS_TTL_MS) {
    const validatedCount = kycStatusStore.countValidated();
    return {
      ...statsCache.data,
      validated: validatedCount,
      unvalidated: Math.max(0, statsCache.data.total - validatedCount),
    };
  }
  const p = getPool();
  const [rows] = await p.query(`
    SELECT
      COUNT(DISTINCT no_rm) AS total,
      COUNT(DISTINCT CASE WHEN ihs_id_pasien LIKE 'P%' THEN no_rm END) AS has_ihs
    FROM kunjungan_billing
    WHERE nik_pasien REGEXP '^[0-9]{16}$'
  `);
  const total = Number(rows[0].total) || 0;
  const hasIhs = Number(rows[0].has_ihs) || 0;
  statsCache = {
    at: Date.now(),
    data: {
      total,
      has_ihs: hasIhs,
      no_ihs: Math.max(0, total - hasIhs),
    },
  };
  const validatedCount = kycStatusStore.countValidated();
  return {
    ...statsCache.data,
    validated: validatedCount,
    unvalidated: Math.max(0, total - validatedCount),
  };
}

/**
 * Daftar pasien unik (deduplikasi per no_rm) untuk modul KYC,
 * dapat difilter berdasarkan status validasi KYC lokal maupun kepemilikan IHS ID.
 */
async function listKycPatients({ q = '', filter = 'all', page = 1, limit = 20 } = {}) {
  const p = getPool();
  const cleanPage = Math.max(1, Number(page) || 1);
  const cleanLimit = Math.min(50, Math.max(5, Number(limit) || 20));
  const offset = (cleanPage - 1) * cleanLimit;

  const stats = await getKycStats();
  const validatedNiks = kycStatusStore.getValidatedNiks();
  const validatedIhs = kycStatusStore.getValidatedIhsIds();

  const where = ["nik_pasien REGEXP '^[0-9]{16}$'", "pasien_nama IS NOT NULL AND TRIM(pasien_nama) != ''"];
  const params = [];

  if (filter === 'has_ihs') {
    where.push("ihs_id_pasien LIKE 'P%'");
  } else if (filter === 'no_ihs') {
    where.push("(ihs_id_pasien IS NULL OR ihs_id_pasien NOT LIKE 'P%')");
  } else if (filter === 'validated') {
    const conds = [];
    const onlyNiks = validatedNiks.filter((v) => /^\d{16}$/.test(v));
    if (onlyNiks.length) {
      conds.push(`nik_pasien IN (${onlyNiks.map(() => '?').join(',')})`);
      params.push(...onlyNiks);
    }
    if (validatedIhs.length) {
      conds.push(`ihs_id_pasien IN (${validatedIhs.map(() => '?').join(',')})`);
      params.push(...validatedIhs);
    }
    if (!conds.length) return { rows: [], total: 0, page: cleanPage, limit: cleanLimit, stats };
    where.push(`(${conds.join(' OR ')})`);
  } else if (filter === 'unvalidated') {
    const onlyNiks = validatedNiks.filter((v) => /^\d{16}$/.test(v));
    if (onlyNiks.length) {
      where.push(`nik_pasien NOT IN (${onlyNiks.map(() => '?').join(',')})`);
      params.push(...onlyNiks);
    }
    if (validatedIhs.length) {
      where.push(`(ihs_id_pasien IS NULL OR ihs_id_pasien NOT IN (${validatedIhs.map(() => '?').join(',')}))`);
      params.push(...validatedIhs);
    }
  }

  const cleanQ = String(q || '').trim();
  if (cleanQ) {
    const like = `%${cleanQ}%`;
    where.push('(no_rm LIKE ? OR pasien_nama LIKE ? OR nik_pasien LIKE ? OR ihs_id_pasien LIKE ?)');
    params.push(like, like, like, like);
  }

  const whereSql = 'WHERE ' + where.join(' AND ');

  const [[countRow]] = await p.query(
    `SELECT COUNT(DISTINCT no_rm) AS total FROM kunjungan_billing ${whereSql}`,
    params
  );

  const [rows] = await p.query(
    `SELECT kb.id, kb.no_rm, kb.nik_pasien, kb.pasien_nama, kb.ihs_id_pasien, kb.nama_unit, kb.tgl_kunjungan
     FROM kunjungan_billing kb
     INNER JOIN (
       SELECT no_rm, MAX(id) AS max_id
       FROM kunjungan_billing
       ${whereSql}
       GROUP BY no_rm
       ORDER BY max_id DESC
       LIMIT ? OFFSET ?
     ) t ON kb.id = t.max_id
     ORDER BY kb.id DESC`,
    [...params, cleanLimit, offset]
  );

  const normalized = rows.map((r) => {
    const nik = String(r.nik_pasien || '').trim();
    const pid = r.ihs_id_pasien ? String(r.ihs_id_pasien).trim() : '';
    const hasIhs = isValidPatientIhs(pid);
    const localKyc = kycStatusStore.getStatus(nik, hasIhs ? pid : '');

    return {
      id: r.id,
      no_rm: r.no_rm || '',
      nik,
      name: r.pasien_nama ? String(r.pasien_nama).trim() : '',
      ihs_id: hasIhs ? pid : (localKyc && localKyc.ihs_number) || '',
      has_ihs: hasIhs || Boolean(localKyc && localKyc.ihs_number),
      kyc_validated: Boolean(localKyc),
      kyc_validated_at: localKyc ? localKyc.validated_at : null,
      kyc_source: localKyc ? localKyc.source : null,
      kyc_agent_name: localKyc ? localKyc.agent_name : null,
      nama_unit: r.nama_unit || '',
      tgl_kunjungan: r.tgl_kunjungan || '',
    };
  });

  return {
    rows: normalized,
    total: Number(countRow.total) || 0,
    page: cleanPage,
    limit: cleanLimit,
    stats,
  };
}

module.exports = {
  pingDb,
  listSsrmeVisits,
  listKycPatients,
  listDoctors,
  setPool,
  invalidateStats,
};
