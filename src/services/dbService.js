'use strict';
const mysql = require('mysql2/promise');
const { config, isDbConfigured } = require('../config');
const kycStatusStore = require('./kycStatusStore');
const logger = require('../logger');

let pool = null;
const META_TTL_MS = 10 * 60 * 1000;
const STATS_TTL_MS = 2 * 60 * 1000;

let metaCache = {
  at: 0,
  doctors: [],
  docIdsWithIhs: [],
  docNameByIhs: new Map(),
  docNameByNik: new Map(),
  units: [],
  unitIdsByName: new Map(),
};
let statsCache = { at: 0, data: null };
let ssrmeCountCache = { ready: { at: 0, total: 0 }, all: { at: 0, total: 0 } };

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
  metaCache = {
    at: 0,
    doctors: [],
    docIdsWithIhs: [],
    docNameByIhs: new Map(),
    docNameByNik: new Map(),
    units: [],
    unitIdsByName: new Map(),
  };
  statsCache = { at: 0, data: null };
  ssrmeCountCache = { ready: { at: 0, total: 0 }, all: { at: 0, total: 0 } };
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

function isValidPatientIhs(v) {
  return typeof v === 'string' && /^P[0-9A-Za-z]+$/.test(v.trim());
}

function isValidDoctorIhs(v) {
  return typeof v === 'string' && /^[0-9]+$/.test(v.trim());
}

async function ensureMeta() {
  if (metaCache.at && Date.now() - metaCache.at < META_TTL_MS) return metaCache;
  const p = getPool();

  const [docs] = await p.query(`
    SELECT
      id,
      TRIM(ihs_id) AS ihs_id_dokter,
      TRIM(nama) AS dokter_nama,
      TRIM(nik) AS dokter_nik
    FROM b_ms_pegawai
    WHERE (ihs_id REGEXP '^[0-9]+$' OR nik REGEXP '^[0-9]{16}$')
      AND nama IS NOT NULL AND TRIM(nama) != ''
    ORDER BY nama ASC
  `);

  const [unitRows] = await p.query(`
    SELECT id, TRIM(nama) AS nama_unit
    FROM b_ms_unit
    WHERE aktif = 1 AND islast = 1
      AND nama IS NOT NULL AND TRIM(nama) NOT IN ('', '.')
    ORDER BY nama_unit ASC
  `);

  const docNameByIhs = new Map();
  const docNameByNik = new Map();
  const docIdsWithIhs = [];
  const doctors = [];

  for (const d of docs) {
    const rawIhs = d.ihs_id_dokter ? String(d.ihs_id_dokter).trim() : '';
    const ihs = isValidDoctorIhs(rawIhs) ? rawIhs : '';
    const nik = d.dokter_nik && /^\d{16}$/.test(String(d.dokter_nik).trim())
      ? String(d.dokter_nik).trim()
      : '';
    const name = d.dokter_nama ? String(d.dokter_nama).trim() : '';
    if (!ihs && !nik) continue;
    if (ihs && d.id != null) docIdsWithIhs.push(Number(d.id));
    if (ihs && name) docNameByIhs.set(ihs, name);
    if (nik && name) docNameByNik.set(nik, name);
    doctors.push({
      id: d.id != null ? Number(d.id) : null,
      ihs_id_dokter: ihs,
      dokter_nama: name || `Dokter (${ihs || nik})`,
      dokter_nik: nik,
    });
  }

  const unitIdsByName = new Map();
  for (const u of unitRows) {
    const name = u.nama_unit ? String(u.nama_unit).trim() : '';
    if (!name) continue;
    if (!unitIdsByName.has(name)) unitIdsByName.set(name, []);
    if (u.id != null) unitIdsByName.get(name).push(Number(u.id));
  }

  metaCache = {
    at: Date.now(),
    doctors,
    docIdsWithIhs,
    docNameByIhs,
    docNameByNik,
    units: Array.from(unitIdsByName.keys()),
    unitIdsByName,
  };
  return metaCache;
}

async function listDoctors() {
  const meta = await ensureMeta();
  return meta.doctors;
}

/**
 * Daftar kunjungan untuk modul SSRME dari billing_rsijs.
 * Dioptimalkan: ID dokter IHS & jumlah total default di-cache, pencarian teks `q`
 * diselesaikan lebih dulu di b_ms_pasien + cache dokter agar query b_pelayanan memakai index.
 */
async function listSsrmeVisits({ q = '', unit = '', onlyReady = true, page = 1, limit = 20 } = {}) {
  const p = getPool();
  const meta = await ensureMeta();

  const cleanPage = Math.max(1, Number(page) || 1);
  const cleanLimit = Math.min(50, Math.max(5, Number(limit) || 20));
  const offset = (cleanPage - 1) * cleanLimit;

  if (onlyReady && meta.docIdsWithIhs.length === 0) {
    return { rows: [], total: 0, page: cleanPage, limit: cleanLimit, units: meta.units };
  }

  const where = [
    'IFNULL(k.hapus, 0) = 0',
    'IFNULL(pl.hapus, 0) = 0',
    "mp.nama IS NOT NULL AND TRIM(mp.nama) != ''",
  ];
  const params = [];

  if (onlyReady) {
    where.push("mp.ihs_id REGEXP '^P[0-9]+$'");
    where.push(`pl.dokter_tujuan_id IN (${meta.docIdsWithIhs.map(() => '?').join(',')})`);
    params.push(...meta.docIdsWithIhs);
  }

  const cleanUnit = String(unit || '').trim();
  if (cleanUnit) {
    const unitIds = meta.unitIdsByName.get(cleanUnit);
    if (unitIds && unitIds.length) {
      where.push(`pl.unit_id IN (${unitIds.map(() => '?').join(',')})`);
      params.push(...unitIds);
    } else {
      where.push('u.nama = ?');
      params.push(cleanUnit);
    }
  }

  let matchedPatIds = null;
  const cleanQ = String(q || '').trim();
  if (cleanQ) {
    const qLower = cleanQ.toLowerCase();
    const like = `%${cleanQ}%`;
    const matchedDocIds = meta.doctors
      .filter((d) => (!onlyReady || d.ihs_id_dokter) && d.id != null)
      .filter((d) =>
        d.dokter_nama.toLowerCase().includes(qLower) ||
        (d.ihs_id_dokter && d.ihs_id_dokter.toLowerCase().includes(qLower))
      )
      .map((d) => d.id);

    const patWhere = ['(no_rm LIKE ? OR nama LIKE ? OR ihs_id LIKE ? OR no_ktp LIKE ?)'];
    if (onlyReady) patWhere.push("ihs_id REGEXP '^P[0-9]+$'");
    const [patRows] = await p.query(
      `SELECT id FROM b_ms_pasien WHERE ${patWhere.join(' AND ')} LIMIT 500`,
      [like, like, like, like]
    );
    matchedPatIds = patRows.map((x) => Number(x.id));

    if (matchedPatIds.length < 500) {
      const qConds = [];
      if (matchedPatIds.length) {
        qConds.push(`k.pasien_id IN (${matchedPatIds.map(() => '?').join(',')})`);
        params.push(...matchedPatIds);
      }
      if (matchedDocIds.length && matchedDocIds.length <= 20) {
        qConds.push(`pl.dokter_tujuan_id IN (${matchedDocIds.map(() => '?').join(',')})`);
        params.push(...matchedDocIds);
      }
      if (!qConds.length) {
        return { rows: [], total: 0, page: cleanPage, limit: cleanLimit, units: meta.units };
      }
      where.push(`(${qConds.join(' OR ')})`);
    } else {
      where.push('(mp.no_rm LIKE ? OR mp.nama LIKE ? OR mp.ihs_id LIKE ? OR mp.no_ktp LIKE ? OR peg.nama LIKE ? OR peg.ihs_id LIKE ?)');
      params.push(like, like, like, like, like, like);
    }
  }

  const joinType = matchedPatIds && matchedPatIds.length > 0 && matchedPatIds.length < 500 ? 'INNER JOIN' : 'STRAIGHT_JOIN';
  const baseFrom = `
    FROM b_pelayanan pl
    ${joinType} b_kunjungan k ON k.id = pl.kunjungan_id
    ${joinType} b_ms_pasien mp ON mp.id = k.pasien_id
    LEFT JOIN b_ms_pegawai peg ON peg.id = pl.dokter_tujuan_id
    LEFT JOIN b_ms_unit u ON u.id = pl.unit_id
  `;
  const whereSql = 'WHERE ' + where.join(' AND ');

  let total = 0;
  const isUnfiltered = !cleanQ && !cleanUnit;
  const cacheSlot = onlyReady ? ssrmeCountCache.ready : ssrmeCountCache.all;
  if (isUnfiltered && cacheSlot.at && Date.now() - cacheSlot.at < STATS_TTL_MS) {
    total = cacheSlot.total;
  } else {
    let countSql;
    let countParams;
    if (isUnfiltered && !onlyReady) {
      countSql = 'SELECT COUNT(*) AS total FROM b_pelayanan WHERE IFNULL(hapus, 0) = 0';
      countParams = [];
    } else if (isUnfiltered && onlyReady) {
      countSql = `
        SELECT COUNT(*) AS total
        FROM b_pelayanan pl
        INNER JOIN b_kunjungan k ON k.id = pl.kunjungan_id
        INNER JOIN b_ms_pasien mp ON mp.id = k.pasien_id
        ${whereSql}`;
      countParams = params;
    } else {
      countSql = `SELECT COUNT(*) AS total ${baseFrom} ${whereSql}`;
      countParams = params;
    }
    const [[countRow]] = await p.query(countSql, countParams);
    total = Number(countRow.total) || 0;
    if (isUnfiltered) {
      cacheSlot.at = Date.now();
      cacheSlot.total = total;
    }
  }

  const [rows] = await p.query(
    `SELECT
      pl.id AS id,
      k.id AS kunjungan_id,
      pl.id AS pelayanan_id,
      mp.no_rm AS no_rm,
      mp.ihs_id AS ihs_id_pasien,
      mp.nama AS pasien_nama,
      mp.no_ktp AS nik_pasien,
      peg.ihs_id AS ihs_id_dokter,
      peg.nik AS dokter_nik,
      peg.nama AS dokter_nama,
      u.nama AS nama_unit,
      COALESCE(pl.tgl, k.tgl) AS tgl_kunjungan,
      pl.diagnosa_text AS diagnosa_text
    ${baseFrom}
    ${whereSql}
    ORDER BY pl.id DESC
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
      nama_unit: r.nama_unit ? String(r.nama_unit).trim() : '',
      tgl_kunjungan: r.tgl_kunjungan || '',
      diagnosa_kode: '',
      diagnosa_nama: r.diagnosa_text ? String(r.diagnosa_text).trim() : '',
      ready,
    };
  });

  return {
    rows: normalized,
    total,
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
      COUNT(*) AS total,
      SUM(ihs_id REGEXP '^P[0-9]+$') AS has_ihs
    FROM b_ms_pasien
    WHERE no_ktp REGEXP '^[0-9]{16}$'
      AND nama IS NOT NULL AND TRIM(nama) != ''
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
 * Daftar pasien unik dari master b_ms_pasien (billing_rsijs) untuk modul KYC,
 * diperkaya unit pelayanan terakhir untuk halaman aktif & difilter berdasarkan status KYC/IHS.
 */
async function listKycPatients({ q = '', filter = 'all', page = 1, limit = 20 } = {}) {
  const p = getPool();
  const cleanPage = Math.max(1, Number(page) || 1);
  const cleanLimit = Math.min(50, Math.max(5, Number(limit) || 20));
  const offset = (cleanPage - 1) * cleanLimit;

  const stats = await getKycStats();
  const validatedNiks = kycStatusStore.getValidatedNiks();
  const validatedIhs = kycStatusStore.getValidatedIhsIds();

  const where = ["no_ktp REGEXP '^[0-9]{16}$'", "nama IS NOT NULL AND TRIM(nama) != ''"];
  const params = [];

  if (filter === 'has_ihs') {
    where.push("ihs_id REGEXP '^P[0-9]+$'");
  } else if (filter === 'no_ihs') {
    where.push("(ihs_id IS NULL OR ihs_id NOT REGEXP '^P[0-9]+$')");
  } else if (filter === 'validated') {
    const conds = [];
    const onlyNiks = validatedNiks.filter((v) => /^\d{16}$/.test(v));
    if (onlyNiks.length) {
      conds.push(`no_ktp IN (${onlyNiks.map(() => '?').join(',')})`);
      params.push(...onlyNiks);
    }
    if (validatedIhs.length) {
      conds.push(`ihs_id IN (${validatedIhs.map(() => '?').join(',')})`);
      params.push(...validatedIhs);
    }
    if (!conds.length) return { rows: [], total: 0, page: cleanPage, limit: cleanLimit, stats };
    where.push(`(${conds.join(' OR ')})`);
  } else if (filter === 'unvalidated') {
    const onlyNiks = validatedNiks.filter((v) => /^\d{16}$/.test(v));
    if (onlyNiks.length) {
      where.push(`no_ktp NOT IN (${onlyNiks.map(() => '?').join(',')})`);
      params.push(...onlyNiks);
    }
    if (validatedIhs.length) {
      where.push(`(ihs_id IS NULL OR ihs_id NOT IN (${validatedIhs.map(() => '?').join(',')}))`);
      params.push(...validatedIhs);
    }
  }

  const cleanQ = String(q || '').trim();
  if (cleanQ) {
    const like = `%${cleanQ}%`;
    where.push('(no_rm LIKE ? OR nama LIKE ? OR no_ktp LIKE ? OR ihs_id LIKE ?)');
    params.push(like, like, like, like);
  }

  const whereSql = 'WHERE ' + where.join(' AND ');

  let total;
  if (!cleanQ && filter === 'all') {
    total = stats.total;
  } else {
    const [[countRow]] = await p.query(
      `SELECT COUNT(*) AS total FROM b_ms_pasien ${whereSql}`,
      params
    );
    total = Number(countRow.total) || 0;
  }

  const [rows] = await p.query(
    `SELECT id, no_rm, no_ktp AS nik_pasien, nama AS pasien_nama, ihs_id AS ihs_id_pasien, tgl_act
     FROM b_ms_pasien
     ${whereSql}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [...params, cleanLimit, offset]
  );

  // Enrich unit pelayanan terakhir untuk 15 pasien di halaman aktif saja
  const lastVisitByPatient = new Map();
  const patientIds = rows.map((r) => r.id).filter(Boolean);
  if (patientIds.length) {
    try {
      const [visitRows] = await p.query(
        `SELECT pl.pasien_id, u.nama AS nama_unit, pl.tgl AS tgl_kunjungan
         FROM b_pelayanan pl
         INNER JOIN (
           SELECT pasien_id, MAX(id) AS max_id
           FROM b_pelayanan
           WHERE pasien_id IN (${patientIds.map(() => '?').join(',')})
           GROUP BY pasien_id
         ) t ON pl.id = t.max_id
         LEFT JOIN b_ms_unit u ON u.id = pl.unit_id`,
        patientIds
      );
      for (const v of visitRows) {
        lastVisitByPatient.set(Number(v.pasien_id), {
          nama_unit: v.nama_unit ? String(v.nama_unit).trim() : '',
          tgl_kunjungan: v.tgl_kunjungan || '',
        });
      }
    } catch (_) {
      /* opsional: tabel kunjungan/unit */
    }
  }

  const normalized = rows.map((r) => {
    const nik = String(r.nik_pasien || '').trim();
    const pid = r.ihs_id_pasien ? String(r.ihs_id_pasien).trim() : '';
    const hasIhs = isValidPatientIhs(pid);
    const localKyc = kycStatusStore.getStatus(nik, hasIhs ? pid : '');
    const lastVisit = lastVisitByPatient.get(Number(r.id));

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
      nama_unit: (lastVisit && lastVisit.nama_unit) || '',
      tgl_kunjungan: (lastVisit && lastVisit.tgl_kunjungan) || r.tgl_act || '',
    };
  });

  return {
    rows: normalized,
    total,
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
