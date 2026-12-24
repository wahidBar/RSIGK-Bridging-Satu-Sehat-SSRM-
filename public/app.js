'use strict';

const $ = (id) => document.getElementById(id);

const state = {
  tab: 'ssrme',
  ssrmeEnabled: false,
  env: '',
  allowEnvOverride: true,
  frameToken: '',
  ssrmePage: 1,
  ssrmeSelectedId: null,
  ssrmeUnit: '',
  ssrmeUnits: [],
  doctors: [],
  agentSelectedNik: '',
  kycPage: 1,
  kycFilter: 'all',
  kycSelectedNik: null,
  kycSelectedRow: null,
};

let ssrmeTimer = null;
let kycTimer = null;
let ssrmeReqSeq = 0;
let kycReqSeq = 0;
let pendingKycSyncRows = null;

/* ===== Helpers ===== */
function esc(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}

function fmtDate(s) {
  if (!s) return '-';
  return String(s).replace('T', ' ').slice(0, 16);
}

function loading(show, text = 'Memproses...') {
  $('loadingOverlay').hidden = !show;
  $('loadingText').textContent = text;
}

function uiHeaders(withJson = true) {
  const h = {};
  if (withJson) h['Content-Type'] = 'application/json';
  if (state.allowEnvOverride && state.env) h['X-SS-Env'] = state.env;
  return h;
}

async function apiFetch(url, opts = {}, btn = null, loadingText = '') {
  if (btn) btn.disabled = true;
  if (loadingText) loading(true, loadingText);
  try {
    const res = await fetch(url, opts);
    if (res.status === 401 && url.startsWith('/ui-api/')) {
      window.location.replace('/auth/logout');
      return { success: false, code: 401, message: 'Sesi berakhir, kembali ke SIMRS' };
    }
    const contentType = res.headers.get('content-type') || '';
    let data;
    if (contentType.includes('application/json')) {
      data = await res.json().catch(() => null);
    } else {
      data = null;
    }
    if (!data) {
      data = {
        success: false,
        code: res.status,
        message: res.status === 401
          ? 'Sesi berakhir, silakan login kembali'
          : `Respons bukan JSON (HTTP ${res.status})`,
      };
    }
    return data;
  } catch (e) {
    return { success: false, message: 'Gagal terhubung: ' + e.message };
  } finally {
    if (btn) btn.disabled = false;
    if (loadingText) loading(false);
  }
}

function metaHtml(d) {
  const parts = [];
  if (d.env) parts.push(`env: <b>${esc(d.env)}</b>`);
  if (d.request_id) parts.push(`request_id: ${esc(d.request_id)}`);
  if (d.error_code) parts.push(`error_code: ${esc(d.error_code)}`);
  return parts.length ? `<div class="result-meta">${parts.join(' &nbsp;·&nbsp; ')}</div>` : '';
}

function failHtml(d) {
  return `<div class="result-err"><strong>&#10006; Gagal</strong><br>${esc(d.message || 'Terjadi kesalahan')}</div>${metaHtml(d)}`;
}

function showResult(panelId, html) {
  const box = $(panelId);
  const body = $(panelId + 'Body');
  box.hidden = false;
  body.innerHTML = html;
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ===== Tutorial Modals ===== */
function openModal(id) {
  const el = $(id);
  if (el) el.hidden = false;
}

function closeModal(id) {
  const el = $(id);
  if (el) el.hidden = true;
}

$('btnTutorialKyc').addEventListener('click', () => openModal('modalKycTutorial'));
$('btnTutorialConsent').addEventListener('click', () => openModal('modalConsentTutorial'));

document.querySelectorAll('[data-modal-close]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.modalClose));
});

document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal(backdrop.id);
  });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-backdrop:not([hidden])').forEach((m) => { m.hidden = true; });
  }
});

/* ===== Close Result Buttons ===== */
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $(btn.dataset.close).hidden = true;
  });
});

/* ===== Tabs ===== */
function switchTab(tabName) {
  state.tab = tabName === 'ssrme' && state.ssrmeEnabled ? 'ssrme' : 'kyc';
  $('tabBtnSsrme').hidden = !state.ssrmeEnabled;
  $('tabBtnSsrme').classList.toggle('active', state.tab === 'ssrme');
  $('tabBtnKyc').classList.toggle('active', state.tab === 'kyc');
  $('panelSsrme').hidden = !state.ssrmeEnabled || state.tab !== 'ssrme';
  $('panelKyc').hidden = state.tab !== 'kyc';
  if (state.tab === 'kyc' && pendingKycSyncRows) {
    const rowsToSync = pendingKycSyncRows;
    pendingKycSyncRows = null;
    autoSyncIhsForMissingRows(rowsToSync);
  }
}

$('tabBtnSsrme').addEventListener('click', () => switchTab('ssrme'));
$('tabBtnKyc').addEventListener('click', () => switchTab('kyc'));

/* ===== Environment Sync (Hide Generate Code when Production) ===== */
function syncEnvUi(envName) {
  const isProd = envName === 'production';
  $('kycChallengeBox').hidden = isProd;
  $('kycProdNotice').hidden = !isProd;
}

function setPill(id, ok, text) {
  const el = $(id);
  el.className = 'status-pill ' + (ok === true ? 'ok' : ok === false ? 'err' : 'neutral');
  el.innerHTML = `<span class="dot"></span> ${esc(text)}`;
}

async function checkConnections() {
  const [ss, db] = await Promise.all([
    apiFetch('/ui-api/ssrme/ping', { headers: uiHeaders(false) }),
    apiFetch('/ui-api/patients/status', { headers: uiHeaders(false) }),
  ]);

  if (ss.success) {
    setPill('ssStatusPill', true, 'SATUSEHAT: Terhubung');
  } else {
    setPill('ssStatusPill', false, `SATUSEHAT: ${ss.message || 'Gagal'}`);
  }

  if (db.success && db.data && db.data.ok) {
    setPill('dbStatusPill', true, 'DB: SIMRS Terhubung');
  } else {
    const msg = (db.data && db.data.message) || db.message || 'Terputus';
    setPill('dbStatusPill', false, `DB: ${msg}`);
  }
}

/* ===== SSRME Module ===== */
$('emergency').addEventListener('change', (e) => {
  $('emgBox').hidden = !e.target.checked;
});

function ssrmeBody() {
  const b = {
    patient_id: $('patient_id').value.trim(),
    patient_name: $('patient_name').value.trim(),
    practitioner_id: $('practitioner_id').value.trim(),
    practitioner_name: $('practitioner_name').value.trim(),
    operator_id: $('operator_id').value.trim(),
  };
  if ($('emergency').checked) {
    b.emergency = true;
    b.emergency_reason = $('emergency_reason').value.trim();
    b.companion_name = $('companion_name').value.trim();
    b.companion_relation = $('companion_relation').value.trim();
    b.companion_contact = $('companion_contact').value.trim();
  }
  return b;
}

function validateSsrmeForm() {
  const required = {
    patient_id: 'Patient ID (IHS)',
    patient_name: 'Nama Pasien',
    practitioner_id: 'Practitioner ID (IHS)',
    practitioner_name: 'Nama Dokter',
  };
  for (const [id, label] of Object.entries(required)) {
    if (!$(id).value.trim()) {
      showResult('resultSsrme', `<div class="result-err"><strong>Isian tidak lengkap</strong><br><em>${esc(label)}</em> wajib diisi atau pilih pasien dari tabel.</div>`);
      $(id).focus();
      return false;
    }
  }
  if ($('emergency').checked) {
    if (!$('emergency_reason').value.trim()) {
      showResult('resultSsrme', `<div class="result-err"><strong>Isian tidak lengkap</strong><br><em>Alasan Emergency</em> wajib diisi.</div>`);
      $('emergency_reason').focus();
      return false;
    }
    if (!$('companion_name').value.trim()) {
      showResult('resultSsrme', `<div class="result-err"><strong>Isian tidak lengkap</strong><br><em>Nama Pengantar/Wali</em> wajib diisi.</div>`);
      $('companion_name').focus();
      return false;
    }
  }
  return true;
}

function selectSsrmeRow(row) {
  state.ssrmeSelectedId = row.id;
  $('patient_id').value = row.patient_id || '';
  $('patient_name').value = row.patient_name || '';
  $('practitioner_id').value = row.practitioner_id || '';
  $('practitioner_name').value = row.practitioner_name || '';

  const banner = $('ssrmeSelectedBanner');
  banner.hidden = false;
  banner.innerHTML = `Terpilih: <b>${esc(row.patient_name)}</b> (RM <span class="mono">${esc(row.no_rm)}</span>) &mdash; ${esc(row.nama_unit || '-')}`;

  document.querySelectorAll('#ssrmeTableBody tr').forEach((tr) => {
    tr.classList.toggle('selected-row', Number(tr.dataset.id) === row.id);
  });
}

$('btnSsrmeClear').addEventListener('click', () => {
  state.ssrmeSelectedId = null;
  ['patient_id', 'patient_name', 'practitioner_id', 'practitioner_name', 'operator_id'].forEach((id) => { $(id).value = ''; });
  $('ssrmeSelectedBanner').hidden = true;
  document.querySelectorAll('#ssrmeTableBody tr').forEach((tr) => tr.classList.remove('selected-row'));
});

/* ===== Reusable Searchable Select ===== */
function setupSearchSelect({ inputId, clearId, toggleId, menuId, emptyText, getItems, getValue, onPick }) {
  const input = $(inputId);
  const clearBtn = $(clearId);
  const toggleBtn = $(toggleId);
  const menu = $(menuId);
  let highlight = -1;
  let currentLabel = '';

  function syncDisplay(val, label) {
    currentLabel = label || '';
    input.value = currentLabel;
    if (clearBtn) clearBtn.hidden = !val;
  }

  function render(filterText = '') {
    const items = getItems(filterText);
    const activeVal = getValue();
    menu.innerHTML = '';
    if (!items.length) {
      menu.innerHTML = `<li class="ss-empty">${esc(emptyText)}</li>`;
      highlight = -1;
      return;
    }
    items.forEach((item, idx) => {
      const li = document.createElement('li');
      li.className = 'ss-option' + (item.value === activeVal ? ' active' : '');
      if (idx === highlight) li.classList.add('highlighted');
      li.setAttribute('role', 'option');
      li.dataset.value = item.value;
      li.textContent = item.label;
      li.addEventListener('mousedown', (e) => {
        e.preventDefault(); // cegah blur menutup menu sebelum klik diproses
        pick(item);
      });
      menu.appendChild(li);
    });
  }

  function open(showAll = false) {
    highlight = -1;
    render(showAll ? '' : input.value);
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  function close() {
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.value = currentLabel;
  }

  function pick(item) {
    const chosen = item || { value: '', label: '' };
    syncDisplay(chosen.value, chosen.value ? chosen.label : '');
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    onPick(chosen);
  }

  input.addEventListener('focus', () => {
    open(true);
    if (input.value) input.select();
  });
  input.addEventListener('input', (e) => {
    highlight = 0;
    render(e.target.value);
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return close();
    if (menu.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return open(true);
    const opts = menu.querySelectorAll('.ss-option');
    if (!opts.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      highlight = (highlight + 1) % opts.length;
      opts.forEach((el, i) => el.classList.toggle('highlighted', i === highlight));
      opts[highlight].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      highlight = (highlight - 1 + opts.length) % opts.length;
      opts.forEach((el, i) => el.classList.toggle('highlighted', i === highlight));
      opts[highlight].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && !menu.hidden) {
      e.preventDefault();
      const target = opts[Math.max(0, highlight)];
      if (target) {
        const val = target.dataset.value || '';
        const matched = getItems('').find((x) => x.value === val) || { value: val, label: target.textContent };
        pick(matched);
      }
    }
  });
  input.addEventListener('blur', () => setTimeout(close, 120));
  toggleBtn.addEventListener('click', () => {
    if (menu.hidden) {
      input.focus();
      open(true);
    } else {
      close();
    }
  });
  if (clearBtn) clearBtn.addEventListener('click', () => pick({ value: '', label: '' }));

  return { syncDisplay, close };
}

/* ===== Searchable Select untuk Filter Unit ===== */
setupSearchSelect({
  inputId: 'ssrmeUnitInput',
  clearId: 'ssrmeUnitClear',
  toggleId: 'ssrmeUnitToggle',
  menuId: 'ssrmeUnitMenu',
  emptyText: 'Unit tidak ditemukan',
  getValue: () => state.ssrmeUnit,
  getItems: (filterText) => {
    const q = filterText.trim().toLowerCase();
    const filtered = q
      ? state.ssrmeUnits.filter((u) => u.toLowerCase().includes(q))
      : state.ssrmeUnits;
    const items = [];
    if (!q || 'semua unit / poli'.includes(q)) {
      items.push({ value: '', label: 'Semua Unit / Poli' });
    }
    filtered.forEach((u) => items.push({ value: u, label: u }));
    return items;
  },
  onPick: (item) => {
    state.ssrmeUnit = item.value || '';
    loadSsrmePatients(1);
  },
});

async function loadSsrmePatients(page = 1) {
  state.ssrmePage = page;
  const reqId = ++ssrmeReqSeq;
  const params = new URLSearchParams({
    q: $('ssrmeSearch').value.trim(),
    unit: state.ssrmeUnit,
    only_ready: $('ssrmeOnlyReady').checked ? 'true' : 'false',
    page: String(page),
    limit: '15',
  });

  const d = await apiFetch('/ui-api/patients/ssrme?' + params.toString(), { headers: uiHeaders(false) });
  if (reqId !== ssrmeReqSeq) return;
  const tbody = $('ssrmeTableBody');

  if (!d.success) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell err">${esc(d.message || 'Gagal memuat data kunjungan')}</td></tr>`;
    return;
  }

  const { rows, total, limit, units } = d.data;
  $('ssrmeTotalBadge').textContent = `${total.toLocaleString('id-ID')} kunjungan`;

  if (Array.isArray(units) && units.length) {
    state.ssrmeUnits = units;
  }

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">Tidak ada data kunjungan yang cocok.</td></tr>';
  } else {
    tbody.innerHTML = '';
    rows.forEach((row) => {
      const tr = document.createElement('tr');
      tr.dataset.id = row.id;
      if (state.ssrmeSelectedId === row.id) tr.classList.add('selected-row');

      const patBadge = row.patient_id
        ? `<span class="tag tag-teal mono">${esc(row.patient_id)}</span>`
        : '<span class="tag tag-warn">IHS Pasien Kosong</span>';
      const docBadge = row.practitioner_id
        ? `<span class="tag tag-ok mono">${esc(row.practitioner_id)}</span>`
        : '<span class="tag tag-warn">IHS Dokter Kosong</span>';

      tr.innerHTML = `
        <td>
          <div class="cell-title">${esc(row.patient_name)}</div>
          <div class="cell-sub">RM: <span class="mono">${esc(row.no_rm || '-')}</span> &nbsp; ${patBadge}</div>
        </td>
        <td>
          <div>${esc(row.nama_unit || '-')}</div>
          <div class="cell-sub">${esc(fmtDate(row.tgl_kunjungan))}</div>
        </td>
        <td>
          <div>${esc(row.practitioner_name || '(Nama dokter belum tercatat)')}</div>
          <div class="cell-sub">${docBadge}</div>
        </td>
        <td class="col-action">
          <button type="button" class="btn btn-outline btn-xs btn-pick-ssrme">Pilih</button>
        </td>
      `;

      tr.querySelector('.btn-pick-ssrme').addEventListener('click', (e) => {
        e.stopPropagation();
        selectSsrmeRow(row);
      });
      tr.addEventListener('click', () => selectSsrmeRow(row));
      tbody.appendChild(tr);
    });
  }

  const maxPage = Math.max(1, Math.ceil(total / limit));
  $('ssrmePageInfo').textContent = `Halaman ${page} dari ${maxPage}`;
  $('ssrmePrev').disabled = page <= 1;
  $('ssrmeNext').disabled = page >= maxPage;
}

$('ssrmeSearch').addEventListener('input', () => {
  clearTimeout(ssrmeTimer);
  ssrmeTimer = setTimeout(() => loadSsrmePatients(1), 300);
});
$('ssrmeOnlyReady').addEventListener('change', () => loadSsrmePatients(1));
$('btnSsrmeRefresh').addEventListener('click', () => loadSsrmePatients(state.ssrmePage));
$('ssrmePrev').addEventListener('click', () => loadSsrmePatients(state.ssrmePage - 1));
$('ssrmeNext').addEventListener('click', () => loadSsrmePatients(state.ssrmePage + 1));

function renderConsentCard(d, isFromAccess) {
  const url = esc(d.data && d.data.verificationUrl ? d.data.verificationUrl : '');
  const qr = d.data && d.data.qr_data_url ? esc(d.data.qr_data_url) : '';
  const expired = esc((d.data && d.data.expiredAt) || '-');
  const titleHtml = isFromAccess
    ? `<strong>&#9888; Consent diperlukan</strong><br>${esc(d.message)}`
    : `<strong>&#128241; Permintaan Consent SATUSEHAT Mobile Aktif</strong><br>Pasien tidak perlu dikirimi link &mdash; cukup setujui langsung di aplikasi <b>SATUSEHAT Mobile</b>.`;

  const qrSection = qr ? `
    <div class="qr-consent-box">
      <div class="qr-img-card">
        <img class="qr-img" src="${qr}" alt="QR Consent SATUSEHAT Mobile" />
      </div>
      <div class="qr-consent-info">
        <strong>Cara Pasien Menyetujui (Tanpa Kirim Link):</strong>
        <ol>
          <li>Buka aplikasi <b>SATUSEHAT Mobile</b> pasien, cek menu <b>Notifikasi / Persetujuan Akses</b>, <em>atau</em></li>
          <li>Arahkan pasien scan <b>QR Code di samping</b> lewat kamera HP / SATUSEHAT Mobile,</li>
          <li>Pilih <b>Setuju</b> lalu masukkan <b>PIN 6 digit</b> SATUSEHAT Mobile.</li>
          <li>Setelah pasien setuju, klik tombol <b>Coba Buka SSRME Lagi</b> di bawah.</li>
        </ol>
        <div class="qr-actions">
          <button type="button" class="btn btn-primary btn-sm js-retry-ssrme">Coba Buka SSRME Lagi</button>
          <button type="button" class="btn btn-soft btn-sm js-open-consent-tut">Lihat Gambar Tutorial</button>
        </div>
      </div>
    </div>` : `
    <div class="qr-actions" style="margin-top:8px">
      <button type="button" class="btn btn-primary btn-sm js-retry-ssrme">Coba Buka SSRME Lagi</button>
      <button type="button" class="btn btn-soft btn-sm js-open-consent-tut">Lihat Gambar Tutorial</button>
    </div>`;

  const fallbackHtml = url ? `
    <details class="url-fallback">
      <summary>Opsi cadangan: Lihat / buka tautan verifikasi manual</summary>
      <a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>
    </details>` : '';

  showResult('resultSsrme', `
    <div class="result-warn">${titleHtml}</div>
    ${qrSection}
    <div class="result-meta">Kedaluwarsa: <b>${expired}</b></div>
    ${fallbackHtml}
    ${metaHtml(d)}
  `);

  const bodyEl = $('resultSsrmeBody');
  const retryBtn = bodyEl.querySelector('.js-retry-ssrme');
  if (retryBtn) retryBtn.addEventListener('click', () => $('btnAccess').click());
  const tutBtn = bodyEl.querySelector('.js-open-consent-tut');
  if (tutBtn) tutBtn.addEventListener('click', () => openModal('modalConsentTutorial'));
}

$('btnConsent').addEventListener('click', async () => {
  if (!validateSsrmeForm()) return;
  const d = await apiFetch(
    '/ui-api/ssrme/consent',
    { method: 'POST', headers: uiHeaders(), body: JSON.stringify(ssrmeBody()) },
    $('btnConsent'),
    'Membuat permintaan consent...'
  );
  if (!d.success) return showResult('resultSsrme', failHtml(d));
  renderConsentCard(d, false);
});

$('btnAccess').addEventListener('click', async () => {
  if (!validateSsrmeForm()) return;
  const win = window.open('', '_blank');
  const d = await apiFetch(
    '/ui-api/ssrme/access',
    { method: 'POST', headers: uiHeaders(), body: JSON.stringify(ssrmeBody()) },
    $('btnAccess'),
    'Membuka SSRME...'
  );
  if (!d.success) {
    if (win) win.close();
    return showResult('resultSsrme', failHtml(d));
  }

  if (d.status === 'READY') {
    if (win) { win.opener = null; win.location.href = d.data.shlinkUrl; }
    const warnings = d.data.warnings && d.data.warnings.length
      ? `<pre>${esc(JSON.stringify(d.data.warnings, null, 2))}</pre>` : '';
    showResult('resultSsrme', `
      <div class="result-ok">
        <strong>&#128274; SSRME dibuka di tab baru.</strong><br>
        Berlaku sampai <b>${esc(d.data.expiredAt || '-')}</b>${d.data.partial ? ' &nbsp;·&nbsp; <em>data parsial</em>' : ''}
      </div>
      ${warnings}
      ${metaHtml(d)}
    `);
    loadKycPatients(state.kycPage);
  } else {
    if (win) win.close();
    renderConsentCard(d, true);
  }
});

/* ===== KYC Module ===== */
function setKycFilter(filterVal) {
  state.kycFilter = filterVal;
  $('kycFilter').value = filterVal;
  document.querySelectorAll('#kycStatsGrid .stat-card').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.kycFilter === filterVal);
  });
  loadKycPatients(1);
}

document.querySelectorAll('#kycStatsGrid .stat-card').forEach((btn) => {
  btn.addEventListener('click', () => setKycFilter(btn.dataset.kycFilter));
});

$('kycFilter').addEventListener('change', () => setKycFilter($('kycFilter').value));

function renderKycConfirmBox(row) {
  const emptyEl = $('kycConfirmEmpty');
  const activeEl = $('kycConfirmActive');
  const infoEl = $('kycConfirmInfo');
  const markBtn = $('btnMarkKycValid');
  const unmarkBtn = $('btnUnmarkKycValid');
  if (!row) {
    emptyEl.hidden = false;
    activeEl.hidden = true;
    return;
  }
  emptyEl.hidden = true;
  activeEl.hidden = false;
  const ihsBadge = row.ihs_id
    ? `<span class="tag tag-teal mono">${esc(row.ihs_id)}</span>`
    : '<span class="tag tag-muted">Belum Ada IHS</span>';
  const statusLine = row.kyc_validated
    ? `<span class="tag tag-ok">&#10003; Terverifikasi KYC</span> <span class="muted small">${esc(sourceLabel(row.kyc_source))}${row.kyc_validated_at ? ' &middot; ' + esc(fmtDate(row.kyc_validated_at)) : ''}</span>`
    : '<span class="tag tag-warn">Belum Tercatat Verif KYC</span>';

  infoEl.innerHTML = `
    <div><strong>${esc(row.name)}</strong> &middot; RM <span class="mono">${esc(row.no_rm || '-')}</span></div>
    <div class="muted small">NIK: <span class="mono">${esc(row.nik)}</span> &nbsp; ${ihsBadge}</div>
    <div style="margin-top:6px">${statusLine}</div>
    ${row.kyc_validated ? '' : '<div class="muted small" style="margin-top:4px">SATUSEHAT tidak mengirim callback otomatis setelah form validasi selesai. Klik tombol di bawah jika pasien sudah Centang Biru di SATUSEHAT Mobile.</div>'}
  `;
  markBtn.hidden = Boolean(row.kyc_validated);
  unmarkBtn.hidden = !row.kyc_validated;
}

function selectKycRow(row) {
  state.kycSelectedNik = row.nik;
  state.kycSelectedRow = row;
  $('kyc_nik').value = row.nik || '';
  $('kyc_name').value = row.name || '';
  document.querySelectorAll('#kycTableBody tr').forEach((tr) => {
    tr.classList.toggle('selected-row', tr.dataset.nik === row.nik);
  });
  renderKycConfirmBox(row);
}

function sourceLabel(src) {
  if (src === 'challenge_code') return 'Via Challenge Code';
  if (src === 'ssrme_consent') return 'Via Consent SSRME';
  if (src === 'manual') return 'Via Form Validasi KYC';
  return 'Terdeteksi Otomatis';
}

async function autoSyncIhsForMissingRows(rows) {
  const missing = rows.filter((r) => !r.has_ihs && /^\d{16}$/.test(r.nik || '')).map((r) => r.nik);
  if (!missing.length) return;

  const missingNiks = new Set(missing);
  const showLookupError = (message) => {
    document.querySelectorAll('#kycTableBody tr').forEach((tr) => {
      if (!missingNiks.has(tr.dataset.nik)) return;
      const slot = tr.querySelector('.ihs-slot');
      if (slot) slot.innerHTML = `<span class="tag tag-warn" title="${esc(message)}">FHIR gagal dicek</span>`;
    });
  };

  const res = await apiFetch('/ui-api/patients/sync-ihs', {
    method: 'POST',
    headers: uiHeaders(),
    body: JSON.stringify({ niks: missing }),
  });
  if (!res.success || !Array.isArray(res.data)) {
    showLookupError(res.message || 'Permintaan pengecekan FHIR gagal');
    return;
  }

  const byNik = new Map(res.data.map((x) => [x.nik, x]));
  document.querySelectorAll('#kycTableBody tr').forEach((tr) => {
    const nik = tr.dataset.nik;
    const hit = byNik.get(nik);
    const slot = tr.querySelector('.ihs-slot');
    const statusSlot = tr.querySelector('.kyc-status-slot');
    if (!slot || !missingNiks.has(nik)) return;
    if (!hit) {
      slot.innerHTML = '<span class="tag tag-warn">FHIR gagal dicek</span>';
      return;
    }
    if (hit.found && hit.ihs_id) {
      tr.dataset.ihsId = hit.ihs_id;
      slot.innerHTML = `<span class="tag tag-teal mono">${esc(hit.ihs_id)}</span> <span class="tag tag-ok">Live FHIR</span>`;
      if (statusSlot && tr.dataset.kycValidated !== '1') {
        statusSlot.innerHTML = '<span class="tag tag-teal">Terdaftar IHS</span><div class="cell-sub">Belum tercatat validasi KYC</div>';
      }
      if (state.kycSelectedRow && state.kycSelectedRow.nik === nik) {
        state.kycSelectedRow.ihs_id = hit.ihs_id;
        state.kycSelectedRow.has_ihs = true;
        renderKycConfirmBox(state.kycSelectedRow);
      }
    } else if (hit.error || hit.status) {
      const error = hit.error || `SATUSEHAT FHIR mengembalikan HTTP ${hit.status}`;
      slot.innerHTML = `<span class="tag tag-warn" title="${esc(error)}">FHIR gagal dicek</span>`;
    } else {
      slot.innerHTML = '<span class="tag tag-muted">Belum Ada IHS</span>';
    }
  });
}

async function loadKycPatients(page = 1) {
  state.kycPage = page;
  const reqId = ++kycReqSeq;
  const params = new URLSearchParams({
    q: $('kycSearch').value.trim(),
    filter: state.kycFilter,
    page: String(page),
    limit: '15',
  });

  const d = await apiFetch('/ui-api/patients/kyc?' + params.toString(), { headers: uiHeaders(false) });
  if (reqId !== kycReqSeq) return;
  const tbody = $('kycTableBody');

  if (!d.success) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell err">${esc(d.message || 'Gagal memuat data pasien')}</td></tr>`;
    return;
  }

  const { rows, total, limit, stats } = d.data;
  $('kycTotalBadge').textContent = `${total.toLocaleString('id-ID')} pasien`;

  if (stats) {
    $('statTotal').textContent = Number(stats.total || 0).toLocaleString('id-ID');
    $('statUnvalidated').textContent = Number(stats.unvalidated || 0).toLocaleString('id-ID');
    $('statValidated').textContent = Number(stats.validated || 0).toLocaleString('id-ID');
    $('statHasIhs').textContent = Number(stats.has_ihs || 0).toLocaleString('id-ID');
    $('statNoIhs').textContent = Number(stats.no_ihs || 0).toLocaleString('id-ID');
  }

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">Tidak ada pasien pada filter ini.</td></tr>';
  } else {
    tbody.innerHTML = '';
    rows.forEach((row) => {
      const tr = document.createElement('tr');
      tr.dataset.nik = row.nik;
      tr.dataset.ihsId = row.ihs_id || '';
      tr.dataset.kycValidated = row.kyc_validated ? '1' : '0';
      if (state.kycSelectedNik === row.nik) {
        tr.classList.add('selected-row');
        state.kycSelectedRow = row;
        renderKycConfirmBox(row);
      }

      const ihsHtml = row.has_ihs
        ? `<span class="tag tag-teal mono">${esc(row.ihs_id)}</span>`
        : /^\d{16}$/.test(row.nik || '')
          ? '<span class="tag tag-checking">Mengecek FHIR...</span>'
          : '<span class="tag tag-muted">NIK tidak valid</span>';

      const statusHtml = row.kyc_validated
        ? `<span class="tag tag-ok">&#10003; Terverifikasi KYC</span><div class="cell-sub">${esc(sourceLabel(row.kyc_source))}${row.kyc_validated_at ? ' &middot; ' + esc(fmtDate(row.kyc_validated_at)) : ''}</div>`
        : row.has_ihs
          ? '<span class="tag tag-teal">Terdaftar IHS</span><div class="cell-sub">Belum tercatat validasi KYC</div>'
          : '<span class="tag tag-warn">Belum Validasi / IHS</span>';

      tr.innerHTML = `
        <td>
          <div class="cell-title">${esc(row.name)}</div>
          <div class="cell-sub">RM: <span class="mono">${esc(row.no_rm || '-')}</span> &middot; ${esc(row.nama_unit || '-')}</div>
        </td>
        <td>
          <div class="mono">${esc(row.nik)}</div>
          <div class="cell-sub ihs-slot">${ihsHtml}</div>
        </td>
        <td class="kyc-status-slot">${statusHtml}</td>
        <td class="col-action">
          <button type="button" class="btn btn-outline btn-xs btn-pick-kyc">Pilih</button>
        </td>
      `;

      tr.querySelector('.btn-pick-kyc').addEventListener('click', (e) => {
        e.stopPropagation();
        selectKycRow(row);
      });
      tr.addEventListener('click', () => selectKycRow(row));
      tbody.appendChild(tr);
    });

    // Cek IHS otomatis via SATUSEHAT FHIR hanya saat tab KYC aktif (hindari beban saat startup)
    if (state.tab === 'kyc') {
      pendingKycSyncRows = null;
      autoSyncIhsForMissingRows(rows);
    } else {
      pendingKycSyncRows = rows;
    }
  }

  const maxPage = Math.max(1, Math.ceil(total / limit));
  $('kycPageInfo').textContent = `Halaman ${page} dari ${maxPage}`;
  $('kycPrev').disabled = page <= 1;
  $('kycNext').disabled = page >= maxPage;
}

$('kycSearch').addEventListener('input', () => {
  clearTimeout(kycTimer);
  kycTimer = setTimeout(() => loadKycPatients(1), 300);
});
$('btnKycRefresh').addEventListener('click', () => loadKycPatients(state.kycPage));
$('kycPrev').addEventListener('click', () => loadKycPatients(state.kycPage - 1));
$('kycNext').addEventListener('click', () => loadKycPatients(state.kycPage + 1));

/* ===== Petugas Quick Pick (Search Select) & Persistence ===== */
const agentSelectCtrl = setupSearchSelect({
  inputId: 'agentQuickInput',
  clearId: 'agentQuickClear',
  toggleId: 'agentQuickToggle',
  menuId: 'agentQuickMenu',
  emptyText: 'Petugas / dokter tidak ditemukan',
  getValue: () => state.agentSelectedNik,
  getItems: (filterText) => {
    const q = filterText.trim().toLowerCase();
    const list = q
      ? state.doctors.filter((d) =>
          d.name.toLowerCase().includes(q) || d.nik.toLowerCase().includes(q)
        )
      : state.doctors;
    return list.map((d) => ({ value: d.nik, label: `${d.name} (${d.nik})`, name: d.name }));
  },
  onPick: (item) => {
    state.agentSelectedNik = item.value || '';
    if (!item.value) {
      $('agent_nik').value = '';
      $('agent_name').value = '';
      try { localStorage.removeItem('rsigk_agent'); } catch (_) { /* ignore */ }
      return;
    }
    $('agent_nik').value = item.value;
    $('agent_name').value = item.name || '';
    try {
      localStorage.setItem('rsigk_agent', JSON.stringify({ nik: item.value, name: item.name || '' }));
    } catch (_) { /* ignore */ }
  },
});

async function loadDoctorsQuickPick() {
  const d = await apiFetch('/ui-api/patients/doctors', { headers: uiHeaders(false) });
  if (!d.success || !Array.isArray(d.data)) return;
  state.doctors = d.data
    .filter((doc) => /^\d{16}$/.test(doc.dokter_nik || ''))
    .map((doc) => ({ nik: doc.dokter_nik, name: doc.dokter_nama || '' }));

  const curNik = $('agent_nik').value.trim();
  const matched = curNik ? state.doctors.find((doc) => doc.nik === curNik) : null;
  if (matched) {
    state.agentSelectedNik = matched.nik;
    agentSelectCtrl.syncDisplay(matched.nik, `${matched.name} (${matched.nik})`);
  }
}

function saveAgentPrefs() {
  try {
    localStorage.setItem('rsigk_agent', JSON.stringify({
      nik: $('agent_nik').value.trim(),
      name: $('agent_name').value.trim(),
    }));
  } catch (_) { /* ignore */ }
}

$('agent_nik').addEventListener('change', saveAgentPrefs);
$('agent_name').addEventListener('change', saveAgentPrefs);

function validateNikInput(id, label) {
  const v = $(id).value.trim();
  if (!/^\d{16}$/.test(v)) {
    showResult('resultKyc', `<div class="result-err"><strong>${esc(label)} tidak valid</strong><br>Harus tepat 16 digit angka.</div>`);
    $(id).focus();
    return false;
  }
  return true;
}

$('btnKycUrl').addEventListener('click', async () => {
  if (!validateNikInput('agent_nik', 'NIK Petugas')) return;
  if (!$('agent_name').value.trim()) {
    showResult('resultKyc', `<div class="result-err"><strong>Nama Petugas wajib diisi.</strong></div>`);
    $('agent_name').focus();
    return;
  }
  saveAgentPrefs();

  const win = window.open('', '_blank');
  const d = await apiFetch(
    '/ui-api/kyc/generate-url',
    {
      method: 'POST',
      headers: uiHeaders(),
      body: JSON.stringify({
        agent_nik: $('agent_nik').value.trim(),
        agent_name: $('agent_name').value.trim(),
      }),
    },
    $('btnKycUrl'),
    'Membuat form validasi KYC...'
  );

  if (!d.success) {
    if (win) win.close();
    state.frameToken = '';
    $('kycSessionStatus').hidden = true;
    $('kycLinkBox').hidden = true;
    return showResult('resultKyc', failHtml(d));
  }

  state.frameToken = d.data.token || '';
  if (state.frameToken) {
    $('kycSessionStatus').hidden = false;
    $('kycSessionStatus').textContent = `✓ Sesi KYC aktif (${state.frameToken.slice(0, 8)}…)`;
  }

  if (win) {
    win.opener = null;
    win.location.href = d.data.url;
  }

  $('kycOpenLink').href = d.data.url;
  $('kycUrlText').textContent = d.data.url;
  $('kycLinkBox').hidden = false;

  const url = esc(d.data.url);
  showResult('resultKyc', `
    <div class="result-ok">
      <strong>&#128196; Form validasi KYC dibuka di tab baru.</strong><br>
      Petugas memasukkan kode verifikasi 6 digit dari SATUSEHAT Mobile pasien pada halaman tersebut.
    </div>
    <div class="result-meta"><a href="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${url}</a></div>
    ${metaHtml(d)}
  `);
});

async function updateKycStatus(validated, btn) {
  const row = state.kycSelectedRow;
  if (!row || !/^\d{16}$/.test(row.nik || '')) return;
  const tr = document.querySelector(`#kycTableBody tr[data-nik="${row.nik}"]`);
  const ihsNumber = (tr && tr.dataset.ihsId) || row.ihs_id || '';
  const d = await apiFetch(
    '/ui-api/patients/kyc-status',
    {
      method: 'POST',
      headers: uiHeaders(),
      body: JSON.stringify({
        nik: row.nik,
        no_rm: row.no_rm || '',
        name: row.name || '',
        ihs_number: ihsNumber,
        agent_name: $('agent_name').value.trim(),
        validated,
      }),
    },
    btn,
    validated ? 'Mencatat status verifikasi KYC...' : 'Membatalkan status KYC...'
  );
  if (!d.success) return showResult('resultKyc', failHtml(d));

  row.kyc_validated = validated;
  row.kyc_source = validated ? 'manual' : null;
  row.kyc_validated_at = d.data && d.data.entry ? d.data.entry.validated_at : null;
  row.ihs_id = ihsNumber;
  renderKycConfirmBox(row);
  showResult('resultKyc', validated
    ? `<div class="result-ok"><strong>&#10003; Status KYC tercatat</strong><br>Pasien <b>${esc(row.name)}</b> (${esc(row.nik)}) ditandai terverifikasi KYC.</div>`
    : `<div class="result-warn"><strong>Status KYC dibatalkan</strong><br>Status untuk <b>${esc(row.name)}</b> dikembalikan ke belum tervalidasi.</div>`);
  loadKycPatients(state.kycPage);
}

$('btnMarkKycValid').addEventListener('click', () => updateKycStatus(true, $('btnMarkKycValid')));
$('btnUnmarkKycValid').addEventListener('click', () => updateKycStatus(false, $('btnUnmarkKycValid')));

$('btnChallenge').addEventListener('click', async () => {
  const agentNik = $('agent_nik').value.trim();
  const agentName = $('agent_name').value.trim();
  if (!state.frameToken && (!/^\d{16}$/.test(agentNik) || !agentName)) {
    showResult('resultKyc', `<div class="result-warn"><strong>Isi data petugas terlebih dahulu</strong><br>Isi <b>NIK &amp; Nama Petugas</b> di Langkah 1 sebelum generate kode verifikasi.</div>`);
    $('agent_nik').focus();
    return;
  }
  if (!validateNikInput('kyc_nik', 'NIK Pasien')) return;
  if (!$('kyc_name').value.trim()) {
    showResult('resultKyc', `<div class="result-err"><strong>Nama Pasien wajib diisi.</strong></div>`);
    $('kyc_name').focus();
    return;
  }

  const d = await apiFetch(
    '/ui-api/kyc/challenge-code',
    {
      method: 'POST',
      headers: uiHeaders(),
      body: JSON.stringify({
        nik: $('kyc_nik').value.trim(),
        name: $('kyc_name').value.trim(),
        operator_id: $('operator_id').value.trim() || undefined,
        frame_token: state.frameToken || undefined,
        agent_nik: /^\d{16}$/.test(agentNik) ? agentNik : undefined,
        agent_name: agentName || undefined,
      }),
    },
    $('btnChallenge'),
    'Generating kode verifikasi...'
  );

  if (!d.success) return showResult('resultKyc', failHtml(d));

  showResult('resultKyc', `
    <div class="result-ok"><strong>&#128273; Kode verifikasi berhasil dibuat &amp; status KYC tercatat otomatis.</strong></div>
    <div class="code-box"><span class="code">${esc(d.data.challenge_code)}</span></div>
    <div class="result-meta">
      Pasien: <b>${esc(d.data.name)}</b> &nbsp;·&nbsp;
      IHS: ${esc(d.data.ihs_number)} &nbsp;·&nbsp;
      Berlaku sampai: ${esc(d.data.expired_timestamp || '-')}
    </div>
    ${metaHtml(d)}
  `);
  loadKycPatients(state.kycPage);
});

/* ===== Init & URL Redirect Parameters ===== */
async function init() {
  try {
    const saved = JSON.parse(localStorage.getItem('rsigk_agent') || 'null');
    if (saved) {
      if (saved.nik) $('agent_nik').value = saved.nik;
      if (saved.name) $('agent_name').value = saved.name;
    }
  } catch (_) { /* ignore */ }

  const qp = new URLSearchParams(window.location.search);
  if (qp.get('patient_id')) $('patient_id').value = qp.get('patient_id');
  if (qp.get('patient_name')) $('patient_name').value = qp.get('patient_name');
  if (qp.get('practitioner_id')) $('practitioner_id').value = qp.get('practitioner_id');
  if (qp.get('practitioner_name')) $('practitioner_name').value = qp.get('practitioner_name');
  if (qp.get('operator_id')) $('operator_id').value = qp.get('operator_id');
  if (qp.get('nik')) $('kyc_nik').value = qp.get('nik');
  if (qp.get('name')) $('kyc_name').value = qp.get('name');
  if (qp.get('no_rm')) {
    $('ssrmeSearch').value = qp.get('no_rm');
    $('kycSearch').value = qp.get('no_rm');
  } else if (qp.get('q')) {
    $('ssrmeSearch').value = qp.get('q');
    $('kycSearch').value = qp.get('q');
  }

  const cfg = await apiFetch('/ui-api/config');
  state.ssrmeEnabled = Boolean(cfg.success && cfg.ssrme_enabled);
  $('tabBtnSsrme').hidden = !state.ssrmeEnabled;
  if (cfg.success) {
    state.env = cfg.env;
    state.allowEnvOverride = Boolean(cfg.allow_env_override);
  }
  switchTab(qp.get('tab') || (state.ssrmeEnabled ? 'ssrme' : 'kyc'));
  syncEnvUi(state.env || 'production');

  const tasks = [
    checkConnections(),
    loadKycPatients(1),
    loadDoctorsQuickPick(),
  ];
  if (state.ssrmeEnabled) tasks.push(loadSsrmePatients(1));
  await Promise.all(tasks);
}

init();
