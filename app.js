'use strict';

/**
 * GestaçãoCare — Etapa 3 (Build Final Consolidada)
 * PWA Offline-First, Persistência IndexedDB (com fallback localStorage),
 * Motor Clínico SBD / FEBRASGO Editável, Dashboard Analítico (HTML5 Canvas),
 * Histórico Filtrável, Relatório Obstétrico A4 em PDF e Backup/Restore JSON.
 */

const DEFAULT_THRESHOLDS = Object.freeze({
  id: 'clinical_thresholds',
  hypoglycemiaMax: 64,   // <= 64 mg/dL (< 65 mg/dL) = Hipoglicemia
  fastingMax: 94,        // 65–94 mg/dL = Normal | >= 95 mg/dL = Alerta SBD
  postPrandialMax: 139,  // 65–139 mg/dL = Normal (1h) | >= 140 mg/dL = Alerta SBD
  bpAttentionSys: 120,   // 120–139 mmHg = Atenção
  bpAttentionDia: 80,    // 80–89 mmHg = Atenção
  bpAlertSys: 140,       // >= 140 mmHg = Hipertensão Gestacional (FEBRASGO)
  bpAlertDia: 90,        // >= 90 mmHg = Hipertensão Gestacional (FEBRASGO)
  bpCriticalSys: 160,    // >= 160 mmHg = Gravidade Obstétrica
  bpCriticalDia: 110     // >= 110 mmHg = Gravidade Obstétrica
});

const PHYSIOLOGICAL_LIMITS = Object.freeze({
  glucose: { min: 20, max: 600 },
  bpSystolic: { min: 60, max: 260 },
  bpDiastolic: { min: 30, max: 160 },
  weightKg: { min: 30.0, max: 250.0 }
});

/**
 * Utilitário seguro de datas locais (evita deslocamento de fuso horário UTC).
 */
const DateUtils = {
  getLocalDateISO(dateObj = new Date()) {
    const year = dateObj.getFullYear();
    const month = String(dateObj.getMonth() + 1).padStart(2, '0');
    const day = String(dateObj.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  },

  isValidISODate(isoDate) {
    if (typeof isoDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
      return false;
    }
    const [year, month, day] = isoDate.split('-').map(Number);
    const dt = new Date(year, month - 1, day);
    return (
      dt.getFullYear() === year &&
      dt.getMonth() === month - 1 &&
      dt.getDate() === day
    );
  },

  shiftDays(isoDate, deltaDays) {
    const [year, month, day] = isoDate.split('-').map(Number);
    const dt = new Date(year, month - 1, day);
    dt.setDate(dt.getDate() + deltaDays);
    return this.getLocalDateISO(dt);
  },

  formatDisplayBR(isoDate) {
    if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
    const [year, month, day] = isoDate.split('-');
    return `${day}/${month}/${year}`;
  },

  formatShortBR(isoDate) {
    if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
    const [, month, day] = isoDate.split('-');
    return `${day}/${month}`;
  },

  formatTimestampBR(isoTimestamp) {
    if (!isoTimestamp) return '';
    const dt = new Date(isoTimestamp);
    if (Number.isNaN(dt.getTime())) return '';
    return dt.toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  },

  filterRecordsByPeriod(records, periodValue) {
    if (!periodValue || periodValue === 'all') {
      return [...records];
    }
    const days = Number(periodValue);
    if (Number.isNaN(days) || days <= 0) {
      return [...records];
    }
    const cutoffISO = this.shiftDays(this.getLocalDateISO(), -(days - 1));
    return records.filter((rec) => rec.date >= cutoffISO);
  }
};

/**
 * Camada de Persistência Resiliente: IndexedDB primário + Fallback localStorage.
 */
class StorageRepository {
  constructor() {
    this.dbName = 'GestacaoCareDB';
    this.dbVersion = 1;
    this.db = null;
    this.engine = 'IndexedDB';
    this.lsRecordsKey = 'GestacaoCareDB_daily_records';
    this.lsSettingsKey = 'GestacaoCareDB_settings';
  }

  async init() {
    if (!('indexedDB' in window)) {
      this.engine = 'LocalStorage';
      this._ensureLocalStorageDefaults();
      return this.engine;
    }

    try {
      this.db = await new Promise((resolve, reject) => {
        const request = window.indexedDB.open(this.dbName, this.dbVersion);

        request.onupgradeneeded = (event) => {
          const db = event.target.result;
          if (!db.objectStoreNames.contains('daily_records')) {
            db.createObjectStore('daily_records', { keyPath: 'date' });
          }
          if (!db.objectStoreNames.contains('settings')) {
            const settingsStore = db.createObjectStore('settings', { keyPath: 'id' });
            settingsStore.put({ ...DEFAULT_THRESHOLDS });
          }
        };

        request.onsuccess = (event) => resolve(event.target.result);
        request.onerror = () => reject(request.error);
      });

      this.engine = 'IndexedDB';
      const existingSettings = await this.getThresholds();
      if (!existingSettings) {
        await this.saveThresholds({ ...DEFAULT_THRESHOLDS });
      }
      return this.engine;
    } catch (err) {
      console.warn('IndexedDB indisponível; ativando fallback para localStorage.', err);
      this.db = null;
      this.engine = 'LocalStorage';
      this._ensureLocalStorageDefaults();
      return this.engine;
    }
  }

  _ensureLocalStorageDefaults() {
    if (!localStorage.getItem(this.lsRecordsKey)) {
      localStorage.setItem(this.lsRecordsKey, JSON.stringify({}));
    }
    if (!localStorage.getItem(this.lsSettingsKey)) {
      localStorage.setItem(this.lsSettingsKey, JSON.stringify({ ...DEFAULT_THRESHOLDS }));
    }
  }

  async getRecordByDate(date) {
    if (this.engine === 'IndexedDB' && this.db) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('daily_records', 'readonly');
        const store = tx.objectStore('daily_records');
        const req = store.get(date);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    }
    const map = JSON.parse(localStorage.getItem(this.lsRecordsKey) || '{}');
    return map[date] || null;
  }

  async saveRecord(record) {
    if (this.engine === 'IndexedDB' && this.db) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('daily_records', 'readwrite');
        const store = tx.objectStore('daily_records');
        const req = store.put(record);
        req.onsuccess = () => resolve(record);
        req.onerror = () => reject(req.error);
      });
    }
    const map = JSON.parse(localStorage.getItem(this.lsRecordsKey) || '{}');
    map[record.date] = record;
    localStorage.setItem(this.lsRecordsKey, JSON.stringify(map));
    return record;
  }

  async bulkSaveRecords(records, replaceAll = false) {
    if (this.engine === 'IndexedDB' && this.db) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('daily_records', 'readwrite');
        const store = tx.objectStore('daily_records');
        if (replaceAll) {
          store.clear();
        }
        records.forEach((rec) => store.put(rec));
        tx.oncomplete = () => resolve(records.length);
        tx.onerror = () => reject(tx.error);
      });
    }
    const map = replaceAll ? {} : JSON.parse(localStorage.getItem(this.lsRecordsKey) || '{}');
    records.forEach((rec) => {
      map[rec.date] = rec;
    });
    localStorage.setItem(this.lsRecordsKey, JSON.stringify(map));
    return records.length;
  }

  async deleteRecordByDate(date) {
    if (this.engine === 'IndexedDB' && this.db) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('daily_records', 'readwrite');
        const store = tx.objectStore('daily_records');
        const req = store.delete(date);
        req.onsuccess = () => resolve(true);
        req.onerror = () => reject(req.error);
      });
    }
    const map = JSON.parse(localStorage.getItem(this.lsRecordsKey) || '{}');
    delete map[date];
    localStorage.setItem(this.lsRecordsKey, JSON.stringify(map));
    return true;
  }

  async getAllRecords() {
    if (this.engine === 'IndexedDB' && this.db) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('daily_records', 'readonly');
        const store = tx.objectStore('daily_records');
        const req = store.getAll();
        req.onsuccess = () => {
          const list = req.result || [];
          list.sort((a, b) => b.date.localeCompare(a.date));
          resolve(list);
        };
        req.onerror = () => reject(req.error);
      });
    }
    const map = JSON.parse(localStorage.getItem(this.lsRecordsKey) || '{}');
    return Object.values(map).sort((a, b) => b.date.localeCompare(a.date));
  }

  async getThresholds() {
    if (this.engine === 'IndexedDB' && this.db) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('settings', 'readonly');
        const store = tx.objectStore('settings');
        const req = store.get('clinical_thresholds');
        req.onsuccess = () => resolve(req.result || { ...DEFAULT_THRESHOLDS });
        req.onerror = () => reject(req.error);
      });
    }
    const stored = JSON.parse(localStorage.getItem(this.lsSettingsKey) || 'null');
    return stored || { ...DEFAULT_THRESHOLDS };
  }

  async saveThresholds(thresholds) {
    const payload = { ...DEFAULT_THRESHOLDS, ...thresholds, id: 'clinical_thresholds' };
    if (this.engine === 'IndexedDB' && this.db) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('settings', 'readwrite');
        const store = tx.objectStore('settings');
        const req = store.put(payload);
        req.onsuccess = () => resolve(payload);
        req.onerror = () => reject(req.error);
      });
    }
    localStorage.setItem(this.lsSettingsKey, JSON.stringify(payload));
    return payload;
  }
}

/**
 * Motor de Regras Clínicas Obstétricas (SBD / FEBRASGO).
 */
const ClinicalEngine = {
  classifyGlucose(value, periodType, thresholds = DEFAULT_THRESHOLDS) {
    if (value === null || value === undefined || Number.isNaN(value)) {
      return {
        status: 'empty',
        label: 'Pendente',
        badgeClass: 'badge-neutral',
        cellClass: 'cell-muted',
        isOutOfTarget: false
      };
    }

    if (value <= thresholds.hypoglycemiaMax) {
      return {
        status: 'hypo',
        label: `Hipoglicemia (< ${thresholds.hypoglycemiaMax + 1})`,
        badgeClass: 'badge-danger',
        cellClass: 'cell-danger',
        isOutOfTarget: true
      };
    }

    const maxAllowed = periodType === 'fasting'
      ? thresholds.fastingMax
      : thresholds.postPrandialMax;

    if (value <= maxAllowed) {
      return {
        status: 'normal',
        label: `Na meta (≤ ${maxAllowed})`,
        badgeClass: 'badge-ok',
        cellClass: 'cell-ok',
        isOutOfTarget: false
      };
    }

    return {
      status: 'high',
      label: `Acima da meta (≥ ${maxAllowed + 1})`,
      badgeClass: 'badge-danger',
      cellClass: 'cell-danger',
      isOutOfTarget: true
    };
  },

  classifyBloodPressure(systolic, diastolic, thresholds = DEFAULT_THRESHOLDS) {
    const hasSys = systolic !== null && systolic !== undefined && !Number.isNaN(systolic);
    const hasDia = diastolic !== null && diastolic !== undefined && !Number.isNaN(diastolic);

    if (!hasSys && !hasDia) {
      return {
        status: 'empty',
        shortStatus: 'Não reg.',
        label: 'PA não registrada',
        badgeClass: 'badge-neutral',
        cellClass: 'cell-muted',
        isCritical: false,
        isOutOfTarget: false
      };
    }

    if (!hasSys || !hasDia) {
      return {
        status: 'incomplete',
        shortStatus: 'Incompleta',
        label: 'Informe PAS e PAD',
        badgeClass: 'badge-warning',
        cellClass: 'cell-warn',
        isCritical: false,
        isOutOfTarget: false
      };
    }

    if (systolic >= thresholds.bpCriticalSys || diastolic >= thresholds.bpCriticalDia) {
      return {
        status: 'critical',
        shortStatus: 'Crítica',
        label: `Crítica (${systolic}/${diastolic} mmHg)`,
        badgeClass: 'badge-critical',
        cellClass: 'cell-critical',
        isCritical: true,
        isOutOfTarget: true
      };
    }

    if (systolic >= thresholds.bpAlertSys || diastolic >= thresholds.bpAlertDia) {
      return {
        status: 'alert',
        shortStatus: 'Alerta',
        label: `Alerta PA (${systolic}/${diastolic} mmHg)`,
        badgeClass: 'badge-danger',
        cellClass: 'cell-danger',
        isCritical: false,
        isOutOfTarget: true
      };
    }

    if (systolic >= thresholds.bpAttentionSys || diastolic >= thresholds.bpAttentionDia) {
      return {
        status: 'attention',
        shortStatus: 'Atenção',
        label: `Atenção (${systolic}/${diastolic} mmHg)`,
        badgeClass: 'badge-warning',
        cellClass: 'cell-warn',
        isCritical: false,
        isOutOfTarget: false
      };
    }

    return {
      status: 'normal',
      shortStatus: 'Normal',
      label: `Normal (${systolic}/${diastolic} mmHg)`,
      badgeClass: 'badge-ok',
      cellClass: 'cell-ok',
      isCritical: false,
      isOutOfTarget: false
    };
  },

  classifyWeight(weightKg) {
    if (weightKg === null || weightKg === undefined || Number.isNaN(weightKg)) {
      return { status: 'empty', label: 'Não registrado', badgeClass: 'badge-neutral' };
    }
    const formatted = weightKg.toFixed(1).replace('.', ',');
    return { status: 'recorded', label: `${formatted} kg`, badgeClass: 'badge-info' };
  },

  computePeriodAnalytics(records, thresholds = DEFAULT_THRESHOLDS) {
    const chrono = [...records].sort((a, b) => a.date.localeCompare(b.date));

    const fastingVals = [];
    const postVals = [];
    let totalGlucoseReadings = 0;
    let inTargetGlucoseReadings = 0;

    const sysVals = [];
    const diaVals = [];
    let bpElevatedDays = 0;

    const weightEntries = [];

    chrono.forEach((rec) => {
      if (typeof rec.glucoseFasting === 'number') {
        fastingVals.push(rec.glucoseFasting);
        totalGlucoseReadings += 1;
        if (!this.classifyGlucose(rec.glucoseFasting, 'fasting', thresholds).isOutOfTarget) {
          inTargetGlucoseReadings += 1;
        }
      }

      ['glucosePostBreakfast', 'glucosePostLunch', 'glucosePostDinner'].forEach((field) => {
        const val = rec[field];
        if (typeof val === 'number') {
          postVals.push(val);
          totalGlucoseReadings += 1;
          if (!this.classifyGlucose(val, 'post', thresholds).isOutOfTarget) {
            inTargetGlucoseReadings += 1;
          }
        }
      });

      if (typeof rec.bpSystolic === 'number' && typeof rec.bpDiastolic === 'number') {
        sysVals.push(rec.bpSystolic);
        diaVals.push(rec.bpDiastolic);
        const bpClass = this.classifyBloodPressure(rec.bpSystolic, rec.bpDiastolic, thresholds);
        if (bpClass.status === 'alert' || bpClass.status === 'critical') {
          bpElevatedDays += 1;
        }
      }

      if (typeof rec.weightKg === 'number') {
        weightEntries.push({ date: rec.date, weightKg: rec.weightKg });
      }
    });

    const avg = (arr) => (arr.length ? Math.round(arr.reduce((acc, v) => acc + v, 0) / arr.length) : null);

    const avgFasting = avg(fastingVals);
    const avgPost = avg(postVals);
    const glucoseTargetPct = totalGlucoseReadings
      ? Math.round((inTargetGlucoseReadings / totalGlucoseReadings) * 100)
      : null;

    const avgSys = avg(sysVals);
    const avgDia = avg(diaVals);

    let latestWeight = null;
    let weightDelta = null;
    if (weightEntries.length > 0) {
      latestWeight = weightEntries[weightEntries.length - 1].weightKg;
      if (weightEntries.length >= 2) {
        weightDelta = Math.round((latestWeight - weightEntries[0].weightKg) * 10) / 10;
      } else {
        weightDelta = 0;
      }
    }

    return {
      chronologicalRecords: chrono,
      totalDays: chrono.length,
      avgFasting,
      avgPost,
      totalGlucoseReadings,
      inTargetGlucoseReadings,
      glucoseTargetPct,
      avgSys,
      avgDia,
      bpMeasuredDays: sysVals.length,
      bpElevatedDays,
      latestWeight,
      weightDelta,
      weightCount: weightEntries.length
    };
  }
};

/**
 * Motor Nativo de Gráficos Vetoriais HTML5 Canvas (HiDPI / Zero Dependências).
 */
const CanvasChartRenderer = {
  _setupCanvas(canvas) {
    const parent = canvas.parentElement;
    const width = parent ? parent.clientWidth : 600;
    const height = parent ? parent.clientHeight : 250;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);

    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    return { ctx, width, height };
  },

  _drawEmptyMessage(ctx, width, height, message) {
    ctx.save();
    ctx.fillStyle = '#64748b';
    ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(message, width / 2, height / 2);
    ctx.restore();
  },

  renderLineChart(canvas, config) {
    if (!canvas) return;
    const { ctx, width, height } = this._setupCanvas(canvas);
    const { labels, series, thresholds = [], yMinHint, yMaxHint, emptyMessage, unit = '' } = config;

    const allValues = [];
    series.forEach((s) => {
      s.data.forEach((v) => {
        if (typeof v === 'number' && !Number.isNaN(v)) allValues.push(v);
      });
    });

    if (labels.length === 0 || allValues.length === 0) {
      this._drawEmptyMessage(ctx, width, height, emptyMessage || 'Sem dados suficientes no período');
      return;
    }

    thresholds.forEach((t) => allValues.push(t.value));
    if (typeof yMinHint === 'number') allValues.push(yMinHint);
    if (typeof yMaxHint === 'number') allValues.push(yMaxHint);

    let minVal = Math.min(...allValues);
    let maxVal = Math.max(...allValues);
    if (minVal === maxVal) {
      minVal -= 5;
      maxVal += 5;
    } else {
      const padRange = (maxVal - minVal) * 0.12;
      minVal = Math.floor(minVal - padRange);
      maxVal = Math.ceil(maxVal + padRange);
    }

    const padLeft = 44;
    const padRight = 18;
    const padTop = 18;
    const padBottom = 32;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(40, height - padTop - padBottom);

    const getX = (idx) => {
      if (labels.length === 1) return padLeft + plotW / 2;
      return padLeft + (idx / (labels.length - 1)) * plotW;
    };

    const getY = (val) => {
      const ratio = (val - minVal) / (maxVal - minVal);
      return padTop + plotH - ratio * plotH;
    };

    ctx.save();
    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const gridSteps = 4;
    for (let i = 0; i <= gridSteps; i += 1) {
      const val = minVal + ((maxVal - minVal) * i) / gridSteps;
      const y = getY(val);
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();

      ctx.fillStyle = '#64748b';
      const labelNum = unit === 'kg' ? val.toFixed(1) : Math.round(val);
      ctx.fillText(String(labelNum), padLeft - 6, y);
    }

    thresholds.forEach((th) => {
      const y = getY(th.value);
      ctx.save();
      ctx.strokeStyle = th.color || '#dc2626';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();

      if (th.label) {
        ctx.fillStyle = th.color || '#dc2626';
        ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'bottom';
        ctx.fillText(th.label, padLeft + plotW - 2, y - 2);
      }
      ctx.restore();
    });

    ctx.fillStyle = '#64748b';
    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const maxLabels = Math.max(2, Math.floor(plotW / 54));
    const stepX = Math.max(1, Math.ceil(labels.length / maxLabels));

    labels.forEach((lbl, idx) => {
      if (idx % stepX === 0 || idx === labels.length - 1) {
        ctx.fillText(lbl, getX(idx), padTop + plotH + 8);
      }
    });

    series.forEach((s) => {
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.lineWidth = 2.2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      let hasOpenPath = false;
      ctx.beginPath();
      s.data.forEach((val, idx) => {
        if (typeof val === 'number' && !Number.isNaN(val)) {
          const x = getX(idx);
          const y = getY(val);
          if (!hasOpenPath) {
            ctx.moveTo(x, y);
            hasOpenPath = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
      });
      ctx.stroke();

      s.data.forEach((val, idx) => {
        if (typeof val === 'number' && !Number.isNaN(val)) {
          const x = getX(idx);
          const y = getY(val);
          ctx.beginPath();
          ctx.arc(x, y, 3.6, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.strokeStyle = s.color;

          if (s.showPointValues && labels.length <= 14) {
            ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            const txt = unit === 'kg' ? val.toFixed(1).replace('.', ',') : String(val);
            ctx.fillText(txt, x, y - 6);
          }
        }
      });
      ctx.restore();
    });

    ctx.restore();
  }
};

/**
 * Sanitizador e Validador de Schema para Backup/Restore JSON (Segurança LGPD / Anti-XSS).
 */
const BackupSchemaValidator = {
  sanitizeInt(val, min, max) {
    if (val === null || val === undefined || val === '') return null;
    const num = Number(val);
    if (!Number.isInteger(num) || num < min || num > max) return undefined;
    return num;
  },

  sanitizeFloat(val, min, max) {
    if (val === null || val === undefined || val === '') return null;
    const num = Number(val);
    if (Number.isNaN(num) || !Number.isFinite(num) || num < min || num > max) return undefined;
    return Math.round(num * 10) / 10;
  },

  sanitizeTimestamp(val, fallbackISO) {
    if (typeof val !== 'string' || val.length > 40) return fallbackISO;
    const dt = new Date(val);
    return Number.isNaN(dt.getTime()) ? fallbackISO : dt.toISOString();
  },

  validatePayload(rawObject) {
    if (!rawObject || typeof rawObject !== 'object' || Array.isArray(rawObject)) {
      throw new Error('O arquivo selecionado não contém um objeto JSON válido.');
    }

    const sourceList = Array.isArray(rawObject.records)
      ? rawObject.records
      : Array.isArray(rawObject.daily_records)
        ? rawObject.daily_records
        : null;

    if (!sourceList) {
      throw new Error('Estrutura incompatível: lista de registros ("records") não encontrada.');
    }

    const nowISO = new Date().toISOString();
    const validRecordsMap = new Map();
    let skippedCount = 0;

    sourceList.forEach((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        skippedCount += 1;
        return;
      }

      if (!DateUtils.isValidISODate(item.date)) {
        skippedCount += 1;
        return;
      }

      const bpSystolic = this.sanitizeInt(item.bpSystolic, PHYSIOLOGICAL_LIMITS.bpSystolic.min, PHYSIOLOGICAL_LIMITS.bpSystolic.max);
      const bpDiastolic = this.sanitizeInt(item.bpDiastolic, PHYSIOLOGICAL_LIMITS.bpDiastolic.min, PHYSIOLOGICAL_LIMITS.bpDiastolic.max);
      const weightKg = this.sanitizeFloat(item.weightKg, PHYSIOLOGICAL_LIMITS.weightKg.min, PHYSIOLOGICAL_LIMITS.weightKg.max);
      const glucoseFasting = this.sanitizeInt(item.glucoseFasting, PHYSIOLOGICAL_LIMITS.glucose.min, PHYSIOLOGICAL_LIMITS.glucose.max);
      const glucosePostBreakfast = this.sanitizeInt(item.glucosePostBreakfast, PHYSIOLOGICAL_LIMITS.glucose.min, PHYSIOLOGICAL_LIMITS.glucose.max);
      const glucosePostLunch = this.sanitizeInt(item.glucosePostLunch, PHYSIOLOGICAL_LIMITS.glucose.min, PHYSIOLOGICAL_LIMITS.glucose.max);
      const glucosePostDinner = this.sanitizeInt(item.glucosePostDinner, PHYSIOLOGICAL_LIMITS.glucose.min, PHYSIOLOGICAL_LIMITS.glucose.max);

      if (
        bpSystolic === undefined ||
        bpDiastolic === undefined ||
        weightKg === undefined ||
        glucoseFasting === undefined ||
        glucosePostBreakfast === undefined ||
        glucosePostLunch === undefined ||
        glucosePostDinner === undefined
      ) {
        skippedCount += 1;
        return;
      }

      if ((bpSystolic === null) !== (bpDiastolic === null)) {
        skippedCount += 1;
        return;
      }

      if (bpSystolic !== null && bpDiastolic !== null && bpSystolic <= bpDiastolic) {
        skippedCount += 1;
        return;
      }

      const hasAnyMetric = [
        bpSystolic,
        bpDiastolic,
        weightKg,
        glucoseFasting,
        glucosePostBreakfast,
        glucosePostLunch,
        glucosePostDinner
      ].some((v) => v !== null);

      if (!hasAnyMetric) {
        skippedCount += 1;
        return;
      }

      const cleanRecord = {
        date: item.date,
        bpSystolic,
        bpDiastolic,
        weightKg,
        glucoseFasting,
        glucosePostBreakfast,
        glucosePostLunch,
        glucosePostDinner,
        createdAt: this.sanitizeTimestamp(item.createdAt, nowISO),
        updatedAt: this.sanitizeTimestamp(item.updatedAt, nowISO)
      };

      validRecordsMap.set(cleanRecord.date, cleanRecord);
    });

    const validRecords = Array.from(validRecordsMap.values());
    if (validRecords.length === 0) {
      throw new Error('Nenhum registro clínico válido foi encontrado no arquivo.');
    }

    let validThresholds = null;
    if (rawObject.thresholds && typeof rawObject.thresholds === 'object' && !Array.isArray(rawObject.thresholds)) {
      const t = rawObject.thresholds;
      const candidate = {
        hypoglycemiaMax: this.sanitizeInt(t.hypoglycemiaMax, 40, 80),
        fastingMax: this.sanitizeInt(t.fastingMax, 70, 130),
        postPrandialMax: this.sanitizeInt(t.postPrandialMax, 100, 200),
        bpAttentionSys: this.sanitizeInt(t.bpAttentionSys, 100, 150),
        bpAttentionDia: this.sanitizeInt(t.bpAttentionDia, 65, 100),
        bpAlertSys: this.sanitizeInt(t.bpAlertSys, 120, 180),
        bpAlertDia: this.sanitizeInt(t.bpAlertDia, 75, 115),
        bpCriticalSys: this.sanitizeInt(t.bpCriticalSys, 140, 220),
        bpCriticalDia: this.sanitizeInt(t.bpCriticalDia, 90, 140)
      };

      const allNumbers = Object.values(candidate).every((v) => typeof v === 'number');
      if (
        allNumbers &&
        candidate.hypoglycemiaMax < candidate.fastingMax &&
        candidate.fastingMax <= candidate.postPrandialMax &&
        candidate.bpAttentionSys < candidate.bpAlertSys &&
        candidate.bpAlertSys < candidate.bpCriticalSys &&
        candidate.bpAttentionDia < candidate.bpAlertDia &&
        candidate.bpAlertDia < candidate.bpCriticalDia
      ) {
        validThresholds = { ...DEFAULT_THRESHOLDS, ...candidate };
      }
    }

    return {
      records: validRecords,
      skippedCount,
      thresholds: validThresholds,
      exportedAt: typeof rawObject.exportedAt === 'string' ? rawObject.exportedAt : null
    };
  }
};

/**
 * Controlador Principal da Aplicação (Etapa 3 — Build Final).
 */
class GestacaoCareApp {
  constructor() {
    this.repo = new StorageRepository();
    this.thresholds = { ...DEFAULT_THRESHOLDS };
    this.currentDate = DateUtils.getLocalDateISO();
    this.currentRecord = null;
    this.allRecordsCache = [];

    this.dashboardPeriod = '30';
    this.historyPeriod = '30';
    this.pendingDeleteDate = null;
    this.pendingImportData = null;
  }

  async bootstrap() {
    const engineName = await this.repo.init();
    this.thresholds = await this.repo.getThresholds();

    this._cacheDOM();
    this._bindEvents();
    this._updateNetworkStatus();
    this.dom.storageBadge.textContent = engineName;

    this._syncThresholdLabelsAcrossUI();
    this._populateThresholdsForm();
    await this._checkStoragePersistence();

    await this.loadDate(this.currentDate);
    await this.refreshAllViews();
    this._registerServiceWorker();
  }

  _cacheDOM() {
    this.dom = {
      networkBadge: document.getElementById('network-badge'),
      storageBadge: document.getElementById('storage-badge'),
      navTabs: Array.from(document.querySelectorAll('.nav-tab')),
      tabViews: Array.from(document.querySelectorAll('.tab-view')),

      // Registro Diário
      dateInput: document.getElementById('record-date'),
      btnPrevDay: document.getElementById('btn-prev-day'),
      btnNextDay: document.getElementById('btn-next-day'),
      btnYesterday: document.getElementById('btn-yesterday'),
      btnToday: document.getElementById('btn-today'),

      metaInfo: document.getElementById('record-meta-info'),
      completionBadge: document.getElementById('day-completion-badge'),
      criticalBanner: document.getElementById('critical-bp-banner'),
      criticalBpTitle: document.getElementById('critical-bp-title'),
      feedbackBox: document.getElementById('form-feedback'),

      form: document.getElementById('daily-record-form'),
      bpSystolic: document.getElementById('bp-systolic'),
      bpDiastolic: document.getElementById('bp-diastolic'),
      weightKg: document.getElementById('weight-kg'),
      glucoseFasting: document.getElementById('glucose-fasting'),
      glucoseBreakfast: document.getElementById('glucose-breakfast'),
      glucoseLunch: document.getElementById('glucose-lunch'),
      glucoseDinner: document.getElementById('glucose-dinner'),

      hintBpSys: document.getElementById('hint-bp-sys'),
      hintBpDia: document.getElementById('hint-bp-dia'),
      subtitleGlucoseCard: document.getElementById('subtitle-glucose-card'),
      hintFasting: document.getElementById('hint-fasting'),
      hintBreakfast: document.getElementById('hint-breakfast'),
      hintLunch: document.getElementById('hint-lunch'),
      hintDinner: document.getElementById('hint-dinner'),

      badgeBp: document.getElementById('badge-bp'),
      badgeWeight: document.getElementById('badge-weight'),
      badgeFasting: document.getElementById('badge-fasting'),
      badgeBreakfast: document.getElementById('badge-breakfast'),
      badgeLunch: document.getElementById('badge-lunch'),
      badgeDinner: document.getElementById('badge-dinner'),
      btnClearForm: document.getElementById('btn-clear-form'),

      // Dashboard
      dashPeriodBtns: Array.from(document.querySelectorAll('[data-dash-period]')),
      dashPeriodCaption: document.getElementById('dashboard-period-caption'),
      dashEmptyState: document.getElementById('dashboard-empty-state'),
      dashContent: document.getElementById('dashboard-content'),
      kpiAvgFasting: document.getElementById('kpi-avg-fasting'),
      kpiBadgeFasting: document.getElementById('kpi-badge-fasting'),
      kpiAvgPost: document.getElementById('kpi-avg-post'),
      kpiBadgePost: document.getElementById('kpi-badge-post'),
      kpiGlucoseTargetPct: document.getElementById('kpi-glucose-target-pct'),
      kpiGlucoseTargetDetail: document.getElementById('kpi-glucose-target-detail'),
      kpiAvgBp: document.getElementById('kpi-avg-bp'),
      kpiBadgeBp: document.getElementById('kpi-badge-bp'),
      kpiWeightLatest: document.getElementById('kpi-weight-latest'),
      kpiWeightDelta: document.getElementById('kpi-weight-delta'),
      chartGlucoseSubtitle: document.getElementById('chart-glucose-subtitle'),
      chartBpSubtitle: document.getElementById('chart-bp-subtitle'),
      chartGlucose: document.getElementById('chart-glucose'),
      chartBp: document.getElementById('chart-bp'),
      chartWeight: document.getElementById('chart-weight'),

      // Histórico & PDF
      histPeriodBtns: Array.from(document.querySelectorAll('[data-hist-period]')),
      histPeriodCaption: document.getElementById('history-period-caption'),
      histFeedback: document.getElementById('history-feedback'),
      histEmptyState: document.getElementById('history-empty-state'),
      histTableCard: document.getElementById('history-table-card'),
      histTableBody: document.getElementById('history-table-body'),
      btnPrintPdf: document.getElementById('btn-print-pdf'),

      // Backup & Configurações
      configFeedback: document.getElementById('config-feedback'),
      configTotalRecordsBadge: document.getElementById('config-total-records-badge'),
      btnExportJson: document.getElementById('btn-export-json'),
      importJsonInput: document.getElementById('import-json-input'),
      btnTriggerImport: document.getElementById('btn-trigger-import'),
      importPreviewPanel: document.getElementById('import-preview-panel'),
      importPreviewTitle: document.getElementById('import-preview-title'),
      importPreviewDetails: document.getElementById('import-preview-details'),
      btnImportMerge: document.getElementById('btn-import-merge'),
      btnImportReplace: document.getElementById('btn-import-replace'),
      btnImportCancel: document.getElementById('btn-import-cancel'),
      persistStatusText: document.getElementById('persist-status-text'),
      btnRequestPersist: document.getElementById('btn-request-persist'),

      thresholdsForm: document.getElementById('thresholds-form'),
      cfgHypoMax: document.getElementById('cfg-hypo-max'),
      cfgFastingMax: document.getElementById('cfg-fasting-max'),
      cfgPostMax: document.getElementById('cfg-post-max'),
      cfgBpAttSys: document.getElementById('cfg-bp-att-sys'),
      cfgBpAttDia: document.getElementById('cfg-bp-att-dia'),
      cfgBpAlertSys: document.getElementById('cfg-bp-alert-sys'),
      cfgBpAlertDia: document.getElementById('cfg-bp-alert-dia'),
      cfgBpCritSys: document.getElementById('cfg-bp-crit-sys'),
      cfgBpCritDia: document.getElementById('cfg-bp-crit-dia'),
      btnResetThresholds: document.getElementById('btn-reset-thresholds'),

      // Modal Exclusão
      deleteModal: document.getElementById('confirm-delete-modal'),
      deleteModalText: document.getElementById('modal-delete-text'),
      btnCancelDelete: document.getElementById('btn-cancel-delete'),
      btnConfirmDelete: document.getElementById('btn-confirm-delete'),

      // Folha de Impressão A4
      printPeriodLabel: document.getElementById('print-period-label'),
      printGeneratedAt: document.getElementById('print-generated-at'),
      printSummaryGrid: document.getElementById('print-summary-grid'),
      printTableBody: document.getElementById('print-table-body'),
      printThresholdsNote: document.getElementById('print-thresholds-note')
    };
  }

  _bindEvents() {
    window.addEventListener('online', () => this._updateNetworkStatus());
    window.addEventListener('offline', () => this._updateNetworkStatus());

    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!document.getElementById('view-dashboard').hidden) {
          this.renderDashboard();
        }
      }, 150);
    });

    // Navegação entre abas
    this.dom.navTabs.forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        this._switchTab(tabBtn.dataset.tab);
      });
    });

    // Controles de data
    this.dom.dateInput.addEventListener('change', (e) => {
      if (e.target.value) this.loadDate(e.target.value);
    });

    this.dom.btnPrevDay.addEventListener('click', () => {
      this.loadDate(DateUtils.shiftDays(this.currentDate, -1));
    });

    this.dom.btnNextDay.addEventListener('click', () => {
      this.loadDate(DateUtils.shiftDays(this.currentDate, 1));
    });

    this.dom.btnYesterday.addEventListener('click', () => {
      this.loadDate(DateUtils.shiftDays(DateUtils.getLocalDateISO(), -1));
    });

    this.dom.btnToday.addEventListener('click', () => {
      this.loadDate(DateUtils.getLocalDateISO());
    });

    // Classificação clínica em tempo real
    [
      this.dom.bpSystolic,
      this.dom.bpDiastolic,
      this.dom.weightKg,
      this.dom.glucoseFasting,
      this.dom.glucoseBreakfast,
      this.dom.glucoseLunch,
      this.dom.glucoseDinner
    ].forEach((input) => {
      input.addEventListener('input', () => {
        input.classList.remove('input-invalid');
        this._evaluateLiveBadges();
      });
    });

    // Salvar Registro Diário
    this.dom.form.addEventListener('submit', (e) => {
      e.preventDefault();
      this._handleSave();
    });

    // Limpar campos visuais
    this.dom.btnClearForm.addEventListener('click', () => {
      this._clearInputs();
      this._evaluateLiveBadges();
      this._showFeedback('Campos limpos na tela. Clique em "Salvar Registro do Dia" se desejar gravar alterações.', 'info');
    });

    // Filtros Dashboard
    this.dom.dashPeriodBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.dashboardPeriod = btn.dataset.dashPeriod;
        this.dom.dashPeriodBtns.forEach((b) => b.classList.toggle('active', b === btn));
        this.renderDashboard();
      });
    });

    // Filtros Histórico
    this.dom.histPeriodBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.historyPeriod = btn.dataset.histPeriod;
        this.dom.histPeriodBtns.forEach((b) => b.classList.toggle('active', b === btn));
        this.renderHistory();
      });
    });

    // Impressão / Exportação PDF
    this.dom.btnPrintPdf.addEventListener('click', () => {
      this._preparePrintReport();
      window.print();
    });

    // Modal de Exclusão
    this.dom.btnCancelDelete.addEventListener('click', () => this._closeDeleteModal());
    this.dom.deleteModal.addEventListener('click', (e) => {
      if (e.target === this.dom.deleteModal) this._closeDeleteModal();
    });
    this.dom.btnConfirmDelete.addEventListener('click', () => this._executeDelete());

    // Backup & Restauração JSON
    this.dom.btnExportJson.addEventListener('click', () => this._handleExportJSON());
    this.dom.btnTriggerImport.addEventListener('click', () => {
      this.dom.importJsonInput.value = '';
      this.dom.importJsonInput.click();
    });
    this.dom.importJsonInput.addEventListener('change', (e) => this._handleImportFileSelected(e));
    this.dom.btnImportMerge.addEventListener('click', () => this._applyImport('merge'));
    this.dom.btnImportReplace.addEventListener('click', () => this._applyImport('replace'));
    this.dom.btnImportCancel.addEventListener('click', () => this._cancelImportPreview());

    // Armazenamento Persistente
    this.dom.btnRequestPersist.addEventListener('click', () => this._requestPersistentStorage());

    // Calibração de Metas Clínicas
    this.dom.thresholdsForm.addEventListener('submit', (e) => {
      e.preventDefault();
      this._handleSaveThresholds();
    });
    this.dom.btnResetThresholds.addEventListener('click', () => this._handleResetThresholds());
  }

  _switchTab(targetTab) {
    this.dom.navTabs.forEach((btn) => {
      const isTarget = btn.dataset.tab === targetTab;
      btn.classList.toggle('active', isTarget);
      btn.setAttribute('aria-selected', String(isTarget));
    });

    this.dom.tabViews.forEach((section) => {
      const isTarget = section.id === `view-${targetTab}`;
      section.classList.toggle('active', isTarget);
      section.hidden = !isTarget;
    });

    if (targetTab === 'dashboard') {
      this.renderDashboard();
    } else if (targetTab === 'historico') {
      this.renderHistory();
    } else if (targetTab === 'config') {
      this._updateConfigCounters();
    }
  }

  _updateNetworkStatus() {
    const isOnline = navigator.onLine;
    this.dom.networkBadge.textContent = isOnline ? 'Online' : 'Modo Offline';
    this.dom.networkBadge.className = `status-pill ${isOnline ? 'status-online' : 'status-offline'}`;
  }

  _syncThresholdLabelsAcrossUI() {
    const t = this.thresholds;
    const minGlu = t.hypoglycemiaMax + 1;

    this.dom.criticalBpTitle.textContent =
      `Atenção Obstétrica Imediata: Pressão Arterial em Nível Crítico (≥ ${t.bpCriticalSys}/${t.bpCriticalDia} mmHg)`;
    this.dom.hintBpSys.textContent =
      `Meta gestacional: < ${t.bpAttentionSys} mmHg (Alerta ≥ ${t.bpAlertSys})`;
    this.dom.hintBpDia.textContent =
      `Meta gestacional: < ${t.bpAttentionDia} mmHg (Alerta ≥ ${t.bpAlertDia})`;
    this.dom.subtitleGlucoseCard.textContent =
      `Protocolo SBD/FEBRASGO: Jejum (≤ ${t.fastingMax} mg/dL) e 1 hora pós-refeição (≤ ${t.postPrandialMax} mg/dL)`;

    const fastTargetText = `Alvo: ${minGlu} a ${t.fastingMax} mg/dL`;
    const postTargetText = `1h após início • Alvo: ${minGlu} a ${t.postPrandialMax} mg/dL`;
    this.dom.hintFasting.textContent = fastTargetText;
    this.dom.hintBreakfast.textContent = postTargetText;
    this.dom.hintLunch.textContent = postTargetText;
    this.dom.hintDinner.textContent = postTargetText;

    this.dom.chartGlucoseSubtitle.textContent =
      `Evolução diária por período alimentar com linhas de corte (Jejum ${t.fastingMax + 1} / Pós ${t.postPrandialMax + 1})`;
    this.dom.chartBpSubtitle.textContent =
      `Sistólica (PAS) e Diastólica (PAD) com limiares de alerta (${t.bpAlertSys} / ${t.bpAlertDia} mmHg)`;
  }

  _populateThresholdsForm() {
    const t = this.thresholds;
    this.dom.cfgHypoMax.value = t.hypoglycemiaMax;
    this.dom.cfgFastingMax.value = t.fastingMax;
    this.dom.cfgPostMax.value = t.postPrandialMax;
    this.dom.cfgBpAttSys.value = t.bpAttentionSys;
    this.dom.cfgBpAttDia.value = t.bpAttentionDia;
    this.dom.cfgBpAlertSys.value = t.bpAlertSys;
    this.dom.cfgBpAlertDia.value = t.bpAlertDia;
    this.dom.cfgBpCritSys.value = t.bpCriticalSys;
    this.dom.cfgBpCritDia.value = t.bpCriticalDia;
  }

  async _checkStoragePersistence() {
    if (!navigator.storage || !navigator.storage.persisted) {
      this.dom.persistStatusText.textContent =
        'Gerenciado automaticamente pelo navegador. Recomendamos exportar backup JSON periodicamente.';
      this.dom.btnRequestPersist.classList.add('hidden');
      return;
    }

    try {
      const isPersisted = await navigator.storage.persisted();
      if (isPersisted) {
        this.dom.persistStatusText.textContent =
          'Ativo — o navegador protege os dados locais contra limpeza automática de cache.';
        this.dom.btnRequestPersist.classList.add('hidden');
      } else {
        this.dom.persistStatusText.textContent =
          'Padrão — toque em "Fixar Armazenamento" para reduzir risco de limpeza pelo sistema.';
        this.dom.btnRequestPersist.classList.remove('hidden');
      }
    } catch {
      this.dom.persistStatusText.textContent =
        'Armazenamento local ativo. Exporte cópias em JSON regularmente.';
    }
  }

  async _requestPersistentStorage() {
    if (!navigator.storage || !navigator.storage.persist) return;
    try {
      const granted = await navigator.storage.persist();
      await this._checkStoragePersistence();
      if (granted) {
        this._showConfigFeedback('Armazenamento persistente ativado com sucesso neste dispositivo.', 'success');
      } else {
        this._showConfigFeedback('O navegador mantém a política padrão. Instale o PWA na tela inicial para maior persistência.', 'info');
      }
    } catch {
      this._showConfigFeedback('Não foi possível alterar a política de armazenamento neste navegador.', 'info');
    }
  }

  _updateConfigCounters() {
    const count = this.allRecordsCache.length;
    this.dom.configTotalRecordsBadge.textContent = `${count} ${count === 1 ? 'dia salvo' : 'dias salvos'}`;
  }

  async refreshAllViews() {
    this.allRecordsCache = await this.repo.getAllRecords();
    this._updateConfigCounters();
    if (!document.getElementById('view-dashboard').hidden) {
      this.renderDashboard();
    }
    if (!document.getElementById('view-historico').hidden) {
      this.renderHistory();
    }
  }

  async loadDate(isoDate) {
    this.currentDate = isoDate;
    this.dom.dateInput.value = isoDate;
    this._hideFeedback();
    this._clearValidationHighlights();

    const record = await this.repo.getRecordByDate(isoDate);
    this.currentRecord = record;

    if (record) {
      this.dom.bpSystolic.value = record.bpSystolic ?? '';
      this.dom.bpDiastolic.value = record.bpDiastolic ?? '';
      this.dom.weightKg.value = record.weightKg ?? '';
      this.dom.glucoseFasting.value = record.glucoseFasting ?? '';
      this.dom.glucoseBreakfast.value = record.glucosePostBreakfast ?? '';
      this.dom.glucoseLunch.value = record.glucosePostLunch ?? '';
      this.dom.glucoseDinner.value = record.glucosePostDinner ?? '';

      const updatedStr = DateUtils.formatTimestampBR(record.updatedAt);
      this.dom.metaInfo.textContent = `Registro existente (${DateUtils.formatDisplayBR(isoDate)}) • Última atualização: ${updatedStr}`;
    } else {
      this._clearInputs();
      this.dom.metaInfo.textContent = `Novo registro para ${DateUtils.formatDisplayBR(isoDate)} — preenchimento livre por etapa`;
    }

    this._evaluateLiveBadges();
  }

  _clearInputs() {
    this.dom.bpSystolic.value = '';
    this.dom.bpDiastolic.value = '';
    this.dom.weightKg.value = '';
    this.dom.glucoseFasting.value = '';
    this.dom.glucoseBreakfast.value = '';
    this.dom.glucoseLunch.value = '';
    this.dom.glucoseDinner.value = '';
    this._clearValidationHighlights();
  }

  _clearValidationHighlights() {
    [
      this.dom.bpSystolic,
      this.dom.bpDiastolic,
      this.dom.weightKg,
      this.dom.glucoseFasting,
      this.dom.glucoseBreakfast,
      this.dom.glucoseLunch,
      this.dom.glucoseDinner
    ].forEach((el) => el.classList.remove('input-invalid'));
  }

  _parseNullableInt(inputEl) {
    const raw = inputEl.value.trim();
    if (raw === '') return null;
    const num = Number(raw);
    return Number.isInteger(num) ? num : NaN;
  }

  _parseNullableFloat(inputEl) {
    const raw = inputEl.value.trim().replace(',', '.');
    if (raw === '') return null;
    const num = Number(raw);
    if (Number.isNaN(num)) return NaN;
    return Math.round(num * 10) / 10;
  }

  _evaluateLiveBadges() {
    const sys = this._parseNullableInt(this.dom.bpSystolic);
    const dia = this._parseNullableInt(this.dom.bpDiastolic);
    const weight = this._parseNullableFloat(this.dom.weightKg);
    const fasting = this._parseNullableInt(this.dom.glucoseFasting);
    const breakfast = this._parseNullableInt(this.dom.glucoseBreakfast);
    const lunch = this._parseNullableInt(this.dom.glucoseLunch);
    const dinner = this._parseNullableInt(this.dom.glucoseDinner);

    const bpEval = ClinicalEngine.classifyBloodPressure(sys, dia, this.thresholds);
    this._applyBadge(this.dom.badgeBp, bpEval.label, bpEval.badgeClass);
    this.dom.criticalBanner.classList.toggle('hidden', !bpEval.isCritical);

    const weightEval = ClinicalEngine.classifyWeight(weight);
    this._applyBadge(this.dom.badgeWeight, weightEval.label, weightEval.badgeClass);

    const fEval = ClinicalEngine.classifyGlucose(fasting, 'fasting', this.thresholds);
    this._applyBadge(this.dom.badgeFasting, fEval.label, fEval.badgeClass);

    const bEval = ClinicalEngine.classifyGlucose(breakfast, 'post', this.thresholds);
    this._applyBadge(this.dom.badgeBreakfast, bEval.label, bEval.badgeClass);

    const lEval = ClinicalEngine.classifyGlucose(lunch, 'post', this.thresholds);
    this._applyBadge(this.dom.badgeLunch, lEval.label, lEval.badgeClass);

    const dEval = ClinicalEngine.classifyGlucose(dinner, 'post', this.thresholds);
    this._applyBadge(this.dom.badgeDinner, dEval.label, dEval.badgeClass);

    const filledCount = [
      sys !== null && dia !== null && !Number.isNaN(sys) && !Number.isNaN(dia),
      weight !== null && !Number.isNaN(weight),
      fasting !== null && !Number.isNaN(fasting),
      breakfast !== null && !Number.isNaN(breakfast),
      lunch !== null && !Number.isNaN(lunch),
      dinner !== null && !Number.isNaN(dinner)
    ].filter(Boolean).length;

    this.dom.completionBadge.textContent = `${filledCount}/6 campos`;
  }

  _applyBadge(badgeEl, text, className) {
    badgeEl.textContent = text;
    badgeEl.className = `clinical-badge ${className}`;
  }

  _validateFormValues() {
    this._clearValidationHighlights();
    const errors = [];

    const bpSystolic = this._parseNullableInt(this.dom.bpSystolic);
    const bpDiastolic = this._parseNullableInt(this.dom.bpDiastolic);
    const weightKg = this._parseNullableFloat(this.dom.weightKg);
    const glucoseFasting = this._parseNullableInt(this.dom.glucoseFasting);
    const glucosePostBreakfast = this._parseNullableInt(this.dom.glucoseBreakfast);
    const glucosePostLunch = this._parseNullableInt(this.dom.glucoseLunch);
    const glucosePostDinner = this._parseNullableInt(this.dom.glucoseDinner);

    if (bpSystolic !== null && (Number.isNaN(bpSystolic) || bpSystolic < PHYSIOLOGICAL_LIMITS.bpSystolic.min || bpSystolic > PHYSIOLOGICAL_LIMITS.bpSystolic.max)) {
      this.dom.bpSystolic.classList.add('input-invalid');
      errors.push(`Pressão sistólica deve ser um número inteiro entre ${PHYSIOLOGICAL_LIMITS.bpSystolic.min} e ${PHYSIOLOGICAL_LIMITS.bpSystolic.max} mmHg.`);
    }

    if (bpDiastolic !== null && (Number.isNaN(bpDiastolic) || bpDiastolic < PHYSIOLOGICAL_LIMITS.bpDiastolic.min || bpDiastolic > PHYSIOLOGICAL_LIMITS.bpDiastolic.max)) {
      this.dom.bpDiastolic.classList.add('input-invalid');
      errors.push(`Pressão diastólica deve ser um número inteiro entre ${PHYSIOLOGICAL_LIMITS.bpDiastolic.min} e ${PHYSIOLOGICAL_LIMITS.bpDiastolic.max} mmHg.`);
    }

    if ((bpSystolic !== null && bpDiastolic === null) || (bpSystolic === null && bpDiastolic !== null)) {
      if (bpSystolic === null) this.dom.bpSystolic.classList.add('input-invalid');
      if (bpDiastolic === null) this.dom.bpDiastolic.classList.add('input-invalid');
      errors.push('Informe tanto a pressão sistólica quanto a diastólica.');
    } else if (bpSystolic !== null && bpDiastolic !== null && !Number.isNaN(bpSystolic) && !Number.isNaN(bpDiastolic) && bpSystolic <= bpDiastolic) {
      this.dom.bpSystolic.classList.add('input-invalid');
      this.dom.bpDiastolic.classList.add('input-invalid');
      errors.push('A pressão sistólica (máxima) deve ser obrigatoriamente maior que a diastólica (mínima).');
    }

    if (weightKg !== null && (Number.isNaN(weightKg) || weightKg < PHYSIOLOGICAL_LIMITS.weightKg.min || weightKg > PHYSIOLOGICAL_LIMITS.weightKg.max)) {
      this.dom.weightKg.classList.add('input-invalid');
      errors.push(`Peso deve estar entre ${PHYSIOLOGICAL_LIMITS.weightKg.min.toFixed(1)} e ${PHYSIOLOGICAL_LIMITS.weightKg.max.toFixed(1)} kg.`);
    }

    const glucoseChecks = [
      { value: glucoseFasting, el: this.dom.glucoseFasting, name: 'Glicemia em Jejum' },
      { value: glucosePostBreakfast, el: this.dom.glucoseBreakfast, name: 'Glicemia Pós-Café (1h)' },
      { value: glucosePostLunch, el: this.dom.glucoseLunch, name: 'Glicemia Pós-Almoço (1h)' },
      { value: glucosePostDinner, el: this.dom.glucoseDinner, name: 'Glicemia Pós-Janta (1h)' }
    ];

    glucoseChecks.forEach((item) => {
      if (item.value !== null && (Number.isNaN(item.value) || item.value < PHYSIOLOGICAL_LIMITS.glucose.min || item.value > PHYSIOLOGICAL_LIMITS.glucose.max)) {
        item.el.classList.add('input-invalid');
        errors.push(`${item.name} deve ser um número inteiro entre ${PHYSIOLOGICAL_LIMITS.glucose.min} e ${PHYSIOLOGICAL_LIMITS.glucose.max} mg/dL.`);
      }
    });

    const hasAnyValue = [
      bpSystolic,
      bpDiastolic,
      weightKg,
      glucoseFasting,
      glucosePostBreakfast,
      glucosePostLunch,
      glucosePostDinner
    ].some((v) => v !== null);

    if (!hasAnyValue) {
      errors.push('Preencha ao menos uma medição (pressão, peso ou glicemia) antes de salvar.');
    }

    return {
      isValid: errors.length === 0,
      errors,
      payload: {
        date: this.currentDate,
        bpSystolic,
        bpDiastolic,
        weightKg,
        glucoseFasting,
        glucosePostBreakfast,
        glucosePostLunch,
        glucosePostDinner
      }
    };
  }

  async _handleSave() {
    const validation = this._validateFormValues();

    if (!validation.isValid) {
      this._showFeedback(validation.errors[0], 'error');
      return;
    }

    const nowISO = new Date().toISOString();
    const recordToSave = {
      ...validation.payload,
      createdAt: this.currentRecord?.createdAt || nowISO,
      updatedAt: nowISO
    };

    try {
      await this.repo.saveRecord(recordToSave);
      this.currentRecord = recordToSave;
      this.dom.metaInfo.textContent = `Registro salvo (${DateUtils.formatDisplayBR(this.currentDate)}) • Atualizado em ${DateUtils.formatTimestampBR(nowISO)}`;
      this._evaluateLiveBadges();
      await this.refreshAllViews();
      this._showFeedback(`Medições de ${DateUtils.formatDisplayBR(this.currentDate)} salvas com sucesso no dispositivo.`, 'success');
    } catch (err) {
      console.error('Erro ao persistir registro diário:', err);
      this._showFeedback('Falha técnica ao gravar dados no armazenamento local.', 'error');
    }
  }

  _describePeriod(periodValue) {
    if (periodValue === 'all') return 'Todo o período registrado';
    return `Últimos ${periodValue} dias`;
  }

  renderDashboard() {
    const filtered = DateUtils.filterRecordsByPeriod(this.allRecordsCache, this.dashboardPeriod);
    this.dom.dashPeriodCaption.textContent = `${this._describePeriod(this.dashboardPeriod)} (${filtered.length} ${filtered.length === 1 ? 'dia' : 'dias'})`;

    if (filtered.length === 0) {
      this.dom.dashEmptyState.classList.remove('hidden');
      this.dom.dashContent.classList.add('hidden');
      return;
    }

    this.dom.dashEmptyState.classList.add('hidden');
    this.dom.dashContent.classList.remove('hidden');

    const stats = ClinicalEngine.computePeriodAnalytics(filtered, this.thresholds);

    if (stats.avgFasting !== null) {
      this.dom.kpiAvgFasting.textContent = `${stats.avgFasting} mg/dL`;
      const fClass = ClinicalEngine.classifyGlucose(stats.avgFasting, 'fasting', this.thresholds);
      this._applyBadge(this.dom.kpiBadgeFasting, fClass.label, fClass.badgeClass);
    } else {
      this.dom.kpiAvgFasting.textContent = '--';
      this._applyBadge(this.dom.kpiBadgeFasting, 'Sem jejum', 'badge-neutral');
    }

    if (stats.avgPost !== null) {
      this.dom.kpiAvgPost.textContent = `${stats.avgPost} mg/dL`;
      const pClass = ClinicalEngine.classifyGlucose(stats.avgPost, 'post', this.thresholds);
      this._applyBadge(this.dom.kpiBadgePost, pClass.label, pClass.badgeClass);
    } else {
      this.dom.kpiAvgPost.textContent = '--';
      this._applyBadge(this.dom.kpiBadgePost, 'Sem pós-prandial', 'badge-neutral');
    }

    if (stats.glucoseTargetPct !== null) {
      this.dom.kpiGlucoseTargetPct.textContent = `${stats.glucoseTargetPct}%`;
      this.dom.kpiGlucoseTargetDetail.textContent = `${stats.inTargetGlucoseReadings} de ${stats.totalGlucoseReadings} medições na meta`;
    } else {
      this.dom.kpiGlucoseTargetPct.textContent = '--';
      this.dom.kpiGlucoseTargetDetail.textContent = '0 medições glicêmicas';
    }

    if (stats.avgSys !== null && stats.avgDia !== null) {
      this.dom.kpiAvgBp.textContent = `${stats.avgSys}/${stats.avgDia} mmHg`;
      const bpClass = ClinicalEngine.classifyBloodPressure(stats.avgSys, stats.avgDia, this.thresholds);
      this._applyBadge(this.dom.kpiBadgeBp, bpClass.shortStatus, bpClass.badgeClass);
    } else {
      this.dom.kpiAvgBp.textContent = '--';
      this._applyBadge(this.dom.kpiBadgeBp, 'Sem PA', 'badge-neutral');
    }

    if (stats.latestWeight !== null) {
      this.dom.kpiWeightLatest.textContent = `${stats.latestWeight.toFixed(1).replace('.', ',')} kg`;
      if (stats.weightCount >= 2) {
        const sign = stats.weightDelta > 0 ? '+' : '';
        const deltaStr = `${sign}${stats.weightDelta.toFixed(1).replace('.', ',')} kg`;
        this.dom.kpiWeightDelta.textContent = `Variação no período: ${deltaStr}`;
      } else {
        this.dom.kpiWeightDelta.textContent = '1 aferição no período';
      }
    } else {
      this.dom.kpiWeightLatest.textContent = '--';
      this.dom.kpiWeightDelta.textContent = 'Sem registro de peso';
    }

    const chrono = stats.chronologicalRecords;
    const labels = chrono.map((r) => DateUtils.formatShortBR(r.date));

    CanvasChartRenderer.renderLineChart(this.dom.chartGlucose, {
      labels,
      series: [
        { name: 'Jejum', color: '#0f766e', data: chrono.map((r) => r.glucoseFasting) },
        { name: 'Pós-Café', color: '#2563eb', data: chrono.map((r) => r.glucosePostBreakfast) },
        { name: 'Pós-Almoço', color: '#d97706', data: chrono.map((r) => r.glucosePostLunch) },
        { name: 'Pós-Janta', color: '#7c3aed', data: chrono.map((r) => r.glucosePostDinner) }
      ],
      thresholds: [
        { value: this.thresholds.fastingMax + 1, color: '#0f766e', label: `Corte Jejum (${this.thresholds.fastingMax + 1})` },
        { value: this.thresholds.postPrandialMax + 1, color: '#dc2626', label: `Corte 1h Pós (${this.thresholds.postPrandialMax + 1})` }
      ],
      yMinHint: 60,
      yMaxHint: 160,
      emptyMessage: 'Nenhuma glicemia registrada neste período'
    });

    CanvasChartRenderer.renderLineChart(this.dom.chartBp, {
      labels,
      series: [
        { name: 'Sistólica', color: '#dc2626', data: chrono.map((r) => r.bpSystolic), showPointValues: true },
        { name: 'Diastólica', color: '#0284c7', data: chrono.map((r) => r.bpDiastolic), showPointValues: true }
      ],
      thresholds: [
        { value: this.thresholds.bpAlertSys, color: '#dc2626', label: `Alerta PAS (${this.thresholds.bpAlertSys})` },
        { value: this.thresholds.bpAlertDia, color: '#0284c7', label: `Alerta PAD (${this.thresholds.bpAlertDia})` }
      ],
      yMinHint: 60,
      yMaxHint: 150,
      emptyMessage: 'Nenhuma pressão arterial registrada neste período'
    });

    CanvasChartRenderer.renderLineChart(this.dom.chartWeight, {
      labels,
      series: [
        { name: 'Peso', color: '#059669', data: chrono.map((r) => r.weightKg), showPointValues: true }
      ],
      unit: 'kg',
      emptyMessage: 'Nenhum peso registrado neste período'
    });
  }

  renderHistory() {
    const filtered = DateUtils.filterRecordsByPeriod(this.allRecordsCache, this.historyPeriod);
    this.dom.histPeriodCaption.textContent = `${this._describePeriod(this.historyPeriod)} • ${filtered.length} ${filtered.length === 1 ? 'dia registrado' : 'dias registrados'}`;

    this.dom.histTableBody.textContent = '';

    if (filtered.length === 0) {
      this.dom.histEmptyState.classList.remove('hidden');
      this.dom.histTableCard.classList.add('hidden');
      return;
    }

    this.dom.histEmptyState.classList.add('hidden');
    this.dom.histTableCard.classList.remove('hidden');

    filtered.forEach((rec) => {
      const tr = document.createElement('tr');

      const tdDate = document.createElement('td');
      const strongDate = document.createElement('strong');
      strongDate.textContent = DateUtils.formatDisplayBR(rec.date);
      tdDate.appendChild(strongDate);
      tr.appendChild(tdDate);

      const tdBp = document.createElement('td');
      const bpEval = ClinicalEngine.classifyBloodPressure(rec.bpSystolic, rec.bpDiastolic, this.thresholds);
      const bpSpan = document.createElement('span');
      if (rec.bpSystolic !== null && rec.bpDiastolic !== null) {
        bpSpan.className = `cell-val ${bpEval.cellClass}`;
        bpSpan.textContent = `${rec.bpSystolic}/${rec.bpDiastolic}`;
      } else {
        bpSpan.className = 'cell-muted';
        bpSpan.textContent = '—';
      }
      tdBp.appendChild(bpSpan);
      tr.appendChild(tdBp);

      const tdWeight = document.createElement('td');
      if (typeof rec.weightKg === 'number') {
        tdWeight.textContent = `${rec.weightKg.toFixed(1).replace('.', ',')} kg`;
      } else {
        tdWeight.className = 'cell-muted';
        tdWeight.textContent = '—';
      }
      tr.appendChild(tdWeight);

      const glucoseFields = [
        { val: rec.glucoseFasting, type: 'fasting' },
        { val: rec.glucosePostBreakfast, type: 'post' },
        { val: rec.glucosePostLunch, type: 'post' },
        { val: rec.glucosePostDinner, type: 'post' }
      ];

      glucoseFields.forEach((gf) => {
        const td = document.createElement('td');
        const span = document.createElement('span');
        if (typeof gf.val === 'number') {
          const evalRes = ClinicalEngine.classifyGlucose(gf.val, gf.type, this.thresholds);
          span.className = `cell-val ${evalRes.cellClass}`;
          span.textContent = `${gf.val}`;
        } else {
          span.className = 'cell-muted';
          span.textContent = '—';
        }
        td.appendChild(span);
        tr.appendChild(td);
      });

      const tdActions = document.createElement('td');
      const actionGroup = document.createElement('div');
      actionGroup.className = 'row-actions';

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn btn-outline btn-sm';
      btnEdit.textContent = 'Editar';
      btnEdit.setAttribute('aria-label', `Editar registro de ${DateUtils.formatDisplayBR(rec.date)}`);
      btnEdit.addEventListener('click', async () => {
        await this.loadDate(rec.date);
        this._switchTab('registro');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn btn-outline btn-sm';
      btnDel.textContent = 'Excluir';
      btnDel.setAttribute('aria-label', `Excluir registro de ${DateUtils.formatDisplayBR(rec.date)}`);
      btnDel.addEventListener('click', () => {
        this._openDeleteModal(rec.date);
      });

      actionGroup.appendChild(btnEdit);
      actionGroup.appendChild(btnDel);
      tdActions.appendChild(actionGroup);
      tr.appendChild(tdActions);

      this.dom.histTableBody.appendChild(tr);
    });
  }

  _openDeleteModal(isoDate) {
    this.pendingDeleteDate = isoDate;
    this.dom.deleteModalText.textContent = `Tem certeza que deseja excluir permanentemente todas as medições do dia ${DateUtils.formatDisplayBR(isoDate)}?`;
    this.dom.deleteModal.classList.remove('hidden');
  }

  _closeDeleteModal() {
    this.pendingDeleteDate = null;
    this.dom.deleteModal.classList.add('hidden');
  }

  async _executeDelete() {
    if (!this.pendingDeleteDate) return;
    const targetDate = this.pendingDeleteDate;
    this._closeDeleteModal();

    try {
      await this.repo.deleteRecordByDate(targetDate);
      if (this.currentDate === targetDate) {
        await this.loadDate(targetDate);
      }
      await this.refreshAllViews();
      this.dom.histFeedback.textContent = `Registro de ${DateUtils.formatDisplayBR(targetDate)} excluído com sucesso.`;
      this.dom.histFeedback.className = 'feedback-box feedback-info';
    } catch (err) {
      console.error('Erro ao excluir registro:', err);
      this.dom.histFeedback.textContent = 'Não foi possível excluir o registro.';
      this.dom.histFeedback.className = 'feedback-box feedback-error';
    }
  }

  /**
   * Exportação de Backup JSON.
   */
  async _handleExportJSON() {
    try {
      const records = await this.repo.getAllRecords();
      const thresholds = await this.repo.getThresholds();
      const todayISO = DateUtils.getLocalDateISO();

      const backupPayload = {
        app: 'GestacaoCare',
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        recordCount: records.length,
        thresholds,
        records
      };

      const jsonString = JSON.stringify(backupPayload, null, 2);
      const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);

      const link = document.createElement('a');
      link.href = url;
      link.download = `gestacao-backup-${todayISO}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      this._showConfigFeedback(
        `Backup exportado com sucesso (${records.length} ${records.length === 1 ? 'dia' : 'dias'}): gestacao-backup-${todayISO}.json`,
        'success'
      );
    } catch (err) {
      console.error('Erro ao exportar backup JSON:', err);
      this._showConfigFeedback('Não foi possível gerar o arquivo de backup JSON.', 'error');
    }
  }

  /**
   * Leitura e pré-validação do arquivo JSON selecionado para importação.
   */
  _handleImportFileSelected(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || ''));
        const validated = BackupSchemaValidator.validatePayload(parsed);
        this.pendingImportData = validated;

        this.dom.importPreviewTitle.textContent = `Arquivo "${file.name}" validado com sucesso`;
        const exportedInfo = validated.exportedAt
          ? ` • Exportado em ${DateUtils.formatTimestampBR(validated.exportedAt)}`
          : '';
        const skippedInfo = validated.skippedCount > 0
          ? ` (${validated.skippedCount} entradas incompletas ignoradas)`
          : '';
        this.dom.importPreviewDetails.textContent =
          `${validated.records.length} ${validated.records.length === 1 ? 'dia clínico pronto' : 'dias clínicos prontos'} para importação${exportedInfo}${skippedInfo}. Escolha como deseja aplicar:`;

        this.dom.importPreviewPanel.classList.remove('hidden');
        this._hideConfigFeedback();
      } catch (err) {
        this.pendingImportData = null;
        this.dom.importPreviewPanel.classList.add('hidden');
        this._showConfigFeedback(`Erro ao ler backup: ${err.message}`, 'error');
      }
    };

    reader.onerror = () => {
      this._showConfigFeedback('Falha na leitura do arquivo selecionado.', 'error');
    };

    reader.readAsText(file, 'utf-8');
  }

  _cancelImportPreview() {
    this.pendingImportData = null;
    this.dom.importPreviewPanel.classList.add('hidden');
    this.dom.importJsonInput.value = '';
  }

  async _applyImport(mode) {
    if (!this.pendingImportData) return;
    const { records, thresholds } = this.pendingImportData;

    try {
      if (mode === 'replace') {
        await this.repo.bulkSaveRecords(records, true);
      } else {
        // Mesclagem inteligente: preserva locais e adota versão com updatedAt mais recente em caso de conflito
        const existingList = await this.repo.getAllRecords();
        const existingMap = new Map(existingList.map((r) => [r.date, r]));
        const recordsToWrite = [];

        records.forEach((incoming) => {
          const current = existingMap.get(incoming.date);
          if (!current) {
            recordsToWrite.push(incoming);
          } else {
            const currentTs = Date.parse(current.updatedAt || '') || 0;
            const incomingTs = Date.parse(incoming.updatedAt || '') || 0;
            if (incomingTs >= currentTs) {
              recordsToWrite.push(incoming);
            }
          }
        });

        await this.repo.bulkSaveRecords(recordsToWrite, false);
      }

      if (thresholds) {
        this.thresholds = await this.repo.saveThresholds(thresholds);
        this._syncThresholdLabelsAcrossUI();
        this._populateThresholdsForm();
      }

      this._cancelImportPreview();
      await this.loadDate(this.currentDate);
      await this.refreshAllViews();

      const modeLabel = mode === 'replace' ? 'substituída' : 'mesclada';
      this._showConfigFeedback(
        `Base ${modeLabel} com sucesso (${records.length} ${records.length === 1 ? 'registro processado' : 'registros processados'}).`,
        'success'
      );
    } catch (err) {
      console.error('Erro ao importar backup JSON:', err);
      this._showConfigFeedback('Erro técnico ao gravar os registros importados.', 'error');
    }
  }

  /**
   * Salvar Metas Clínicas Customizadas.
   */
  async _handleSaveThresholds() {
    const candidate = {
      hypoglycemiaMax: Number(this.dom.cfgHypoMax.value),
      fastingMax: Number(this.dom.cfgFastingMax.value),
      postPrandialMax: Number(this.dom.cfgPostMax.value),
      bpAttentionSys: Number(this.dom.cfgBpAttSys.value),
      bpAttentionDia: Number(this.dom.cfgBpAttDia.value),
      bpAlertSys: Number(this.dom.cfgBpAlertSys.value),
      bpAlertDia: Number(this.dom.cfgBpAlertDia.value),
      bpCriticalSys: Number(this.dom.cfgBpCritSys.value),
      bpCriticalDia: Number(this.dom.cfgBpCritDia.value)
    };

    const allIntegers = Object.values(candidate).every((v) => Number.isInteger(v));
    if (!allIntegers) {
      this._showConfigFeedback('Todos os parâmetros clínicos devem ser números inteiros válidos.', 'error');
      return;
    }

    if (candidate.hypoglycemiaMax >= candidate.fastingMax || candidate.fastingMax > candidate.postPrandialMax) {
      this._showConfigFeedback('Coerência glicêmica inválida: Hipoglicemia deve ser menor que Jejum, e Jejum menor ou igual ao Pós-Refeição.', 'error');
      return;
    }

    if (
      candidate.bpAttentionSys >= candidate.bpAlertSys ||
      candidate.bpAlertSys >= candidate.bpCriticalSys ||
      candidate.bpAttentionDia >= candidate.bpAlertDia ||
      candidate.bpAlertDia >= candidate.bpCriticalDia
    ) {
      this._showConfigFeedback('Coerência pressórica inválida: Atenção deve ser menor que Alerta, e Alerta menor que Crítica.', 'error');
      return;
    }

    try {
      this.thresholds = await this.repo.saveThresholds(candidate);
      this._syncThresholdLabelsAcrossUI();
      this._evaluateLiveBadges();
      await this.refreshAllViews();
      this._showConfigFeedback('Metas clínicas atualizadas e aplicadas em todo o aplicativo e relatórios.', 'success');
    } catch (err) {
      console.error('Erro ao salvar metas clínicas:', err);
      this._showConfigFeedback('Não foi possível salvar as metas clínicas.', 'error');
    }
  }

  async _handleResetThresholds() {
    try {
      this.thresholds = await this.repo.saveThresholds({ ...DEFAULT_THRESHOLDS });
      this._populateThresholdsForm();
      this._syncThresholdLabelsAcrossUI();
      this._evaluateLiveBadges();
      await this.refreshAllViews();
      this._showConfigFeedback('Metas restauradas para o padrão oficial SBD / FEBRASGO.', 'info');
    } catch (err) {
      console.error('Erro ao restaurar metas:', err);
      this._showConfigFeedback('Não foi possível restaurar as metas padrão.', 'error');
    }
  }

  _preparePrintReport() {
    const filtered = DateUtils.filterRecordsByPeriod(this.allRecordsCache, this.historyPeriod);
    const stats = ClinicalEngine.computePeriodAnalytics(filtered, this.thresholds);
    const chrono = stats.chronologicalRecords;

    this.dom.printPeriodLabel.textContent = `Período: ${this._describePeriod(this.historyPeriod)} (${chrono.length} dias)`;
    this.dom.printGeneratedAt.textContent = `Emitido em: ${DateUtils.formatTimestampBR(new Date().toISOString())}`;

    this.dom.printSummaryGrid.textContent = '';
    const kpiItems = [
      {
        label: 'Média Jejum',
        value: stats.avgFasting !== null ? `${stats.avgFasting} mg/dL` : '—'
      },
      {
        label: 'Média Pós-Prandial 1h',
        value: stats.avgPost !== null ? `${stats.avgPost} mg/dL` : '—'
      },
      {
        label: 'Glicemias na Meta',
        value: stats.glucoseTargetPct !== null
          ? `${stats.glucoseTargetPct}% (${stats.inTargetGlucoseReadings}/${stats.totalGlucoseReadings})`
          : '—'
      },
      {
        label: 'Média Pressão Arterial',
        value: stats.avgSys !== null && stats.avgDia !== null ? `${stats.avgSys}/${stats.avgDia} mmHg` : '—'
      },
      {
        label: 'Peso / Variação',
        value: stats.latestWeight !== null
          ? `${stats.latestWeight.toFixed(1).replace('.', ',')} kg (${stats.weightDelta >= 0 ? '+' : ''}${stats.weightDelta.toFixed(1).replace('.', ',')} kg)`
          : '—'
      }
    ];

    kpiItems.forEach((item) => {
      const box = document.createElement('div');
      box.className = 'print-kpi-box';
      const lbl = document.createElement('span');
      lbl.textContent = item.label;
      const val = document.createElement('strong');
      val.textContent = item.value;
      box.appendChild(lbl);
      box.appendChild(val);
      this.dom.printSummaryGrid.appendChild(box);
    });

    this.dom.printTableBody.textContent = '';

    if (chrono.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 8;
      td.textContent = 'Nenhum registro disponível no período selecionado.';
      tr.appendChild(td);
      this.dom.printTableBody.appendChild(tr);
      return;
    }

    chrono.forEach((rec) => {
      const tr = document.createElement('tr');

      const tdDate = document.createElement('td');
      tdDate.textContent = DateUtils.formatDisplayBR(rec.date);
      tr.appendChild(tdDate);

      const bpEval = ClinicalEngine.classifyBloodPressure(rec.bpSystolic, rec.bpDiastolic, this.thresholds);
      const tdBp = document.createElement('td');
      const tdBpStatus = document.createElement('td');
      if (rec.bpSystolic !== null && rec.bpDiastolic !== null) {
        tdBp.textContent = `${rec.bpSystolic}/${rec.bpDiastolic}${bpEval.isOutOfTarget ? ' *' : ''}`;
        tdBpStatus.textContent = bpEval.shortStatus;
        if (bpEval.isOutOfTarget) {
          tdBp.className = 'print-flag';
          tdBpStatus.className = 'print-flag';
        }
      } else {
        tdBp.textContent = '—';
        tdBpStatus.textContent = '—';
      }
      tr.appendChild(tdBp);
      tr.appendChild(tdBpStatus);

      const tdWeight = document.createElement('td');
      tdWeight.textContent = typeof rec.weightKg === 'number'
        ? rec.weightKg.toFixed(1).replace('.', ',')
        : '—';
      tr.appendChild(tdWeight);

      [
        { val: rec.glucoseFasting, type: 'fasting' },
        { val: rec.glucosePostBreakfast, type: 'post' },
        { val: rec.glucosePostLunch, type: 'post' },
        { val: rec.glucosePostDinner, type: 'post' }
      ].forEach((g) => {
        const td = document.createElement('td');
        if (typeof g.val === 'number') {
          const gEval = ClinicalEngine.classifyGlucose(g.val, g.type, this.thresholds);
          td.textContent = `${g.val}${gEval.isOutOfTarget ? ' *' : ''}`;
          if (gEval.isOutOfTarget) td.className = 'print-flag';
        } else {
          td.textContent = '—';
        }
        tr.appendChild(td);
      });

      this.dom.printTableBody.appendChild(tr);
    });

    this.dom.printThresholdsNote.textContent =
      `Referências adotadas: Jejum ≤ ${this.thresholds.fastingMax} mg/dL | 1h Pós-Prandial ≤ ${this.thresholds.postPrandialMax} mg/dL | Hipoglicemia ≤ ${this.thresholds.hypoglycemiaMax} mg/dL | PA Alerta ≥ ${this.thresholds.bpAlertSys}/${this.thresholds.bpAlertDia} mmHg. Valores marcados com (*) estão fora da meta clínica.`;
  }

  _showFeedback(message, type) {
    this.dom.feedbackBox.textContent = message;
    this.dom.feedbackBox.className = `feedback-box feedback-${type}`;
  }

  _hideFeedback() {
    this.dom.feedbackBox.textContent = '';
    this.dom.feedbackBox.className = 'feedback-box hidden';
  }

  _showConfigFeedback(message, type) {
    this.dom.configFeedback.textContent = message;
    this.dom.configFeedback.className = `feedback-box feedback-${type}`;
  }

  _hideConfigFeedback() {
    this.dom.configFeedback.textContent = '';
    this.dom.configFeedback.className = 'feedback-box hidden';
  }

  _registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      const register = () => {
        navigator.serviceWorker.register('./sw.js').catch((err) => {
          console.warn('Falha ao registrar Service Worker:', err);
        });
      };
      // bootstrap() espera o banco de dados; o evento load pode já ter disparado.
      if (document.readyState === 'complete') register();
      else window.addEventListener('load', register, { once: true });
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const app = new GestacaoCareApp();
  app.bootstrap();
});
