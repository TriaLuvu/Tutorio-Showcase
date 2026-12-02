import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react'
import { initializeFirebase, auth, db, signInWithGoogle, signOutGoogle, onAuthStateChanged, getRedirectResult } from './firebase'
import flatpickr from 'flatpickr'
import 'flatpickr/dist/flatpickr.min.css'
import 'flatpickr/dist/themes/dark.css'
import { translations } from './translations'
import { doc, setDoc, updateDoc, onSnapshot } from 'firebase/firestore'
import { generateMockData } from './mockData'

async function hashPin(pin) {
  const salt = 'tutorio_pin_salt_v1:';
  const str = salt + String(pin);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoder = new TextEncoder();
    const data = encoder.encode(str);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = Math.imul(31, hash) + str.charCodeAt(i) | 0;
  }
  return 'fallback_' + Math.abs(hash).toString(16);
}

function sanitizeFilename(name) {
  if (!name) return 'document';
  return String(name)
    .replace(/^(\.\.[\/\\])+/, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100) || 'document';
}

let html2pdfPromise = null;
function loadHtml2Pdf() {
  if (window.html2pdf) return Promise.resolve(window.html2pdf);
  if (!html2pdfPromise) {
    html2pdfPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js';
      script.integrity = 'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==';
      script.crossOrigin = 'anonymous';
      script.onload = () => resolve(window.html2pdf);
      script.onerror = (err) => {
        try { script.remove(); } catch (e) {}
        html2pdfPromise = null;
        reject(err);
      };
      document.head.appendChild(script);
    });
  }
  return html2pdfPromise;
}

initializeFirebase()

const APP_VERSION = '2.0.1'

const haptic = (type = 'medium') => {
  if (typeof window !== 'undefined' && window.navigator && window.navigator.vibrate) {
    try {
      if (type === 'light') window.navigator.vibrate(10);
      else if (type === 'medium') window.navigator.vibrate(30);
      else if (type === 'heavy') window.navigator.vibrate(60);
    } catch (e) {}
  }
};

function currency(val) {
  if (val === undefined || val === null) return '–'
  const num = Number(val)
  if (Number.isNaN(num)) return '–'
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'EUR' }).format(num)
  } catch (e) { return String(val) }
}

function calculateDuration(from, to) {
  if (!from || !to || typeof from !== 'string' || typeof to !== 'string') return 0
  const parts1 = from.split(':')
  const parts2 = to.split(':')
  if (parts1.length < 2 || parts2.length < 2) return 0
  const h1 = Number(parts1[0]) || 0, m1 = Number(parts1[1]) || 0
  const h2 = Number(parts2[0]) || 0, m2 = Number(parts2[1]) || 0
  const start = h1 * 60 + m1
  const end = h2 * 60 + m2
  if (end <= start) return 0
  return (end - start) / 60
}

function calculateStudentTotals(student) {
  let hrs = 0, fee = 0
  ;(student?.subjects || []).forEach(sub => {
    const subHrs = (sub?.schedule || []).reduce((s, i) => s + calculateDuration(i?.from, i?.to), 0)
    const subRate = sub?.rate !== undefined ? (Number(sub.rate) || 0) : (Number(student?.rate) || 0)
    hrs += subHrs
    fee += subHrs * subRate
  })
  return { totalWeeklyHrs: hrs, totalWeeklyFee: fee }
}

// Helper function to format date as DD-MM-YYYY
function formatDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return ''
  const cleanDate = dateStr.split('T')[0]
  const parts = cleanDate.split('-')
  if (parts.length === 3) return `${parts[2]}-${parts[1]}-${parts[0]}`
  return cleanDate
}

// Helper function to get correct day index from date (Monday=0) without UTC shift
function getDayIndexFromDate(dateStr) {
  if (!dateStr) return 0;
  const parts = dateStr.split('-').map(Number);
  if (parts.length === 3) {
    const date = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
    return (date.getDay() + 6) % 7;
  }
  const date = new Date(dateStr);
  return (date.getDay() + 6) % 7;
}

function timeToMin(t) {
  if (!t || typeof t !== 'string') return 0
  const [h, m] = t.split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}

function getConflict(item, allStudents) {
  const s1 = timeToMin(item.from)
  const e1 = timeToMin(item.to)
  if (e1 <= s1) return null

  for (const student of (allStudents || [])) {
    for (const sub of (student.subjects || [])) {
      for (const slot of (sub.schedule || [])) {
        if (slot.id === item.id) continue
        if (slot.dayIndex === item.dayIndex) {
          const s2 = timeToMin(slot.from)
          const e2 = timeToMin(slot.to)
          if (Math.max(s1, s2) < Math.min(e1, e2)) {
            const name = `${student.firstName || ''} ${student.lastName || ''}`.trim() || 'Student'
            return `${name} - ${sub.name || 'Subject'}`
          }
        }
      }
    }
  }
  return null
}

function getLessonHistory(student, filterSubjectId = null) {
  const instances = [];
  const now = new Date();

  ;(student?.subjects || []).forEach(sub => {
    if (filterSubjectId && sub.id !== filterSubjectId) return;

    // Use subject's createdAt when available to prevent retroactive phantom lessons
    const subCreated = sub.createdAt || student.createdAt;
    const subStartDate = subCreated ? new Date(subCreated) : new Date(Date.now() - (60 * 24 * 60 * 60 * 1000));
    subStartDate.setHours(12, 0, 0, 0); // 12:00 safe from DST shift

    const exceptions = sub.exceptions || [];
    const replacementMap = new Map();
    const rescheduledInstances = [];
    const extraInstances = [];

    exceptions.forEach(ex => {
      if (ex.type !== 'extra') replacementMap.set(ex.date, ex);
      if (ex.type === 'reschedule' && ex.newDate) {
        const rate = sub.rate !== undefined ? sub.rate : (student.rate || 0);
        const duration = ex.newFrom && ex.newTo ? calculateDuration(ex.newFrom, ex.newTo) : (ex.newDurationHrs || 0);
        const [toH, toM] = (ex.newTo || '00:00').split(':').map(Number);

        const rParts = ex.newDate.split('-').map(Number);
        const endD = rParts.length === 3 ? new Date(rParts[0], rParts[1] - 1, rParts[2], toH, toM, 0, 0) : new Date(ex.newDate);

        if (endD < now) {
          const instanceId = `${sub.id}_${ex.date}_rescheduled`;
          rescheduledInstances.push({
            instanceId,
            subjectId: sub.id,
            subjectName: sub.name,
            date: ex.newDate,
            dayIndex: getDayIndexFromDate(ex.newDate),
            from: ex.newFrom,
            to: ex.newTo,
            duration,
            charge: Math.round(duration * rate * 100) / 100,
            status: 'completed',
            paid: (student.paidInstances || []).includes(instanceId)
          });
        }
      }
      if (ex.type === 'extra' && ex.date && ex.newFrom && ex.newTo) {
        const rate = sub.rate !== undefined ? sub.rate : (student.rate || 0);
        const duration = calculateDuration(ex.newFrom, ex.newTo);
        const [toH, toM] = ex.newTo.split(':').map(Number);
        const eParts = ex.date.split('-').map(Number);
        const endD = eParts.length === 3 ? new Date(eParts[0], eParts[1] - 1, eParts[2], toH, toM, 0, 0) : new Date(ex.date);

        if (endD < now) {
          const instanceId = `${sub.id}_extra_${ex.id}`;
          extraInstances.push({
            instanceId,
            subjectId: sub.id,
            subjectName: sub.name,
            date: ex.date,
            dayIndex: getDayIndexFromDate(ex.date),
            from: ex.newFrom,
            to: ex.newTo,
            duration,
            charge: Math.round(duration * rate * 100) / 100,
            status: 'completed',
            paid: (student.paidInstances || []).includes(instanceId)
          });
        }
      }
    });

    (sub.schedule || []).forEach(slot => {
      let d = new Date(subStartDate);
      const startDay = (d.getDay() + 6) % 7;
      const dayDiff = (slot.dayIndex - startDay + 7) % 7;
      d.setDate(d.getDate() + dayDiff);

      const [toH, toM] = (slot?.to || '00:00').split(':').map(Number);
      const rate = sub.rate !== undefined ? sub.rate : (student.rate || 0);
      const baseDuration = calculateDuration(slot?.from, slot?.to);

      while (d <= now) {
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        const dateStr = `${year}-${month}-${day}`;

        const endTime = new Date(year, d.getMonth(), d.getDate(), toH, toM, 0, 0);

        if (endTime < now) {
          const exception = replacementMap.get(dateStr);
          const instanceId = `${sub.id}_${dateStr}_${slot?.from || 'slot'}`;

          let status = 'completed';
          let from = slot?.from;
          let to = slot?.to;
          let duration = baseDuration;

          if (exception) {
            if (exception.type === 'cancel' || exception.type === 'reschedule') {
              status = 'cancelled';
            } else if (exception.type === 'change') {
              if (exception.newFrom && exception.newTo) {
                from = exception.newFrom;
                to = exception.newTo;
                duration = calculateDuration(from, to);
              } else if (exception.newDurationHrs !== undefined && exception.newDurationHrs !== null && Number(exception.newDurationHrs) > 0) {
                duration = Number(exception.newDurationHrs);
                if (exception.newFrom) from = exception.newFrom;
                if (exception.newTo) to = exception.newTo;
              }
            }
          }

          const currentCharge = status === 'cancelled' ? 0 : Math.round(duration * rate * 100) / 100;

          instances.push({
            instanceId,
            subjectId: sub.id,
            subjectName: sub.name,
            date: dateStr,
            dayIndex: slot.dayIndex,
            from,
            to,
            duration,
            charge: currentCharge,
            status,
            paid: (student.paidInstances || []).includes(instanceId)
          });
        }
        d.setDate(d.getDate() + 7);
      }
    });

    instances.push(...rescheduledInstances, ...extraInstances);
  });

  return instances.sort((a, b) => {
    if (b.date !== a.date) return (b.date || '').localeCompare(a.date || '');
    return (b.from || '').localeCompare(a.from || '');
  });
}

function calculateOwed(student, filterSubjectId = null) {
  if (!student) return 0;
  const history = getLessonHistory(student, filterSubjectId);
  const total = (history || []).reduce((sum, inst) => {
    if (inst.status === 'completed' && !inst.paid) {
      return sum + (Number(inst.charge) || 0);
    }
    return sum;
  }, 0);
  return Math.round(total * 100) / 100;
}





function CalendarIcon({ size = 16, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
      <line x1="16" y1="2" x2="16" y2="6" />
      <line x1="8" y1="2" x2="8" y2="6" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  );
}

function MoneyIcon({ size = 16, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="12" cy="12" r="10" />
      <path d="M14.5 9a3.5 3.5 0 0 0-5 0v6a3.5 3.5 0 0 0 5 0" />
      <line x1="8" y1="11" x2="14" y2="11" />
      <line x1="8" y1="13" x2="14" y2="13" />
    </svg>
  );
}

function PdfIcon({ size = 16, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
      <polyline points="10 9 9 9 8 9" />
    </svg>
  );
}

function PrintIcon({ size = 16, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <polyline points="6 9 6 2 18 2 18 9" />
      <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
      <rect x="6" y="14" width="12" height="8" />
    </svg>
  );
}

function HistoryIcon({ size = 16, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}

function SettingsIcon({ size = 16, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function ChevronDownIcon({ size = 16, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function LocationPinIcon({ size = 14, className = "" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function TimePicker({ value, onChange, label }) {
  const ref = useRef(null)
  const fpRef = useRef(null)

  useEffect(() => {
    if (ref.current && flatpickr) {
      fpRef.current = flatpickr(ref.current, {
        enableTime: true,
        noCalendar: true,
        dateFormat: "H:i",
        time_24hr: true,
        defaultDate: value,
        theme: "dark",
        onChange: (selectedDates, dateStr) => { onChange(dateStr) }
      })
      return () => {
        if (fpRef.current) {
          fpRef.current.destroy()
          fpRef.current = null
        }
      }
    }
  }, [])

  useEffect(() => {
    if (fpRef.current) {
      fpRef.current.setDate(value || '', false)
    }
  }, [value])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
      <small style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginLeft: '4px' }}>{label}</small>
      <input ref={ref} type="text" defaultValue={value} style={{ width: '100%', padding: '10px 12px', minWidth: '70px' }} className="time-input" />
    </div>
  )
}

function MultiDatePicker({ value, onChange, placeholder, t }) {
  const ref = useRef(null)
  const fpRef = useRef(null)

  useEffect(() => {
    if (ref.current && flatpickr) {
      fpRef.current = flatpickr(ref.current, {
        mode: "multiple",
        dateFormat: "Y-m-d",
        defaultDate: value ? value.split(',') : [],
        theme: "dark",
        onChange: (selectedDates, dateStr) => { onChange(dateStr) }
      })
      return () => {
        if (fpRef.current) {
          fpRef.current.destroy()
          fpRef.current = null
        }
      }
    }
  }, [])

  useEffect(() => {
    if (fpRef.current) {
      fpRef.current.setDate(value ? value.split(',') : [], false)
    }
  }, [value])

  return (
    <input ref={ref} type="text" placeholder={placeholder || t.select_date} style={{ width: '100%', padding: '12px' }} />
  )
}

const memoryStore = {};
const safeStorage = {
  set: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch (e) {
      if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
        console.warn("Storage quota exceeded! Attempting to free space...");
        try { localStorage.removeItem('tutor:documents'); } catch (ign) {}
        try {
          localStorage.setItem(key, value);
        } catch (e2) {
          console.error("Critical: Storage still full after clearing documents.", key);
        }
      } else {
        console.error("Storage error:", e);
      }
    }
    try { memoryStore[key] = value; } catch (ign) {}
  },
  get: (key) => {
    try {
      const val = localStorage.getItem(key);
      if (val !== null) return val;
    } catch (e) {}
    return memoryStore[key] || null;
  },
  remove: (key) => {
    try {
      localStorage.removeItem(key);
    } catch (e) {}
    try { delete memoryStore[key]; } catch (ign) {}
  }
};

function ProductTour({ lang, onClose, t }) {
  const [step, setStep] = useState(0);
  const total = t.tour.steps.length;
  const current = t.tour.steps[step];

  return (
    <div className="tour-overlay">
      <div className="tour-card animate-pop">
        <button className="tour-close" onClick={onClose} aria-label="Close">×</button>
        
        <div className="tour-progress">
          {t.tour.steps.map((_, i) => (
            <div key={i} className={`tour-dot ${i <= step ? 'active' : ''}`} />
          ))}
        </div>

        <div className="tour-content" key={step}>
          <div className="tour-icon">{current.icon}</div>
          <h2>{current.title}</h2>
          <p>{current.desc}</p>
        </div>

        <div className="tour-footer">
          <div style={{ display: 'flex', gap: '8px', flex: 1 }}>
            {step > 0 && <button className="btn-ghost" onClick={() => setStep(step - 1)}>{t.tour.back}</button>}
            <button className="btn-ghost" onClick={onClose}>{t.tour.skip}</button>
          </div>
          <button className="btn-primary" style={{ flex: 1.2 }} onClick={() => {
            if (step < total - 1) setStep(step + 1);
            else onClose();
          }}>
            {step === total - 1 ? t.tour.start : t.tour.next}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState(() => {
    try {
      if (safeStorage.get('tutor:signed_out') === 'true') {
        return null;
      }
      const cached = safeStorage.get('tutor:auth_user');
      if (cached) {
        return JSON.parse(cached);
      }
      const activeUid = safeStorage.get('tutor:active_uid');
      if (activeUid) {
        return {
          uid: activeUid,
          email: '',
          displayName: '',
          photoURL: ''
        };
      }
      const rawStudents = safeStorage.get('tutor:students');
      if (rawStudents && rawStudents !== '[]') {
        const fallbackUid = safeStorage.get('tutor:local_uid') || 'tutor_local_user';
        safeStorage.set('tutor:active_uid', fallbackUid);
        return {
          uid: fallbackUid,
          email: '',
          displayName: 'Tutor',
          photoURL: ''
        };
      }
    } catch (e) {
      console.warn("Failed to parse cached auth user:", e);
    }
    return null;
  });
  const [isSigningIn, setIsSigningIn] = useState(false)
  const [authError, setAuthError] = useState('')
  const testUserEmail = (import.meta.env.VITE_TEST_USER_EMAIL || '').trim().toLowerCase()
  const isTestUser = Boolean(testUserEmail && user?.email?.toLowerCase() === testUserEmail)
  const [loading, setLoading] = useState(() => {
    const hasData = safeStorage.get('tutor:auth_user') || safeStorage.get('tutor:active_uid') || (safeStorage.get('tutor:students') && safeStorage.get('tutor:students') !== '[]');
    return !hasData;
  });
  const [students, setStudents] = useState(() => {
    try {
      const rawS = safeStorage.get('tutor:students')
      return rawS ? JSON.parse(rawS) : []
    } catch (e) { return [] }
  })
  const [search, setSearch] = useState('')
  const [lang, setLang] = useState(() => {
    const saved = safeStorage.get('tutor:lang')
    return (saved && translations[saved]) ? saved : 'el'
  })
  const [printData, setPrintData] = useState(null)
  const [activeTab, setActiveTab] = useState('students') // 'students', 'calendar', 'documents', 'profile'
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [toasts, setToasts] = useState([])
  const [confirmData, setConfirmData] = useState(null)
  const [documents, setDocuments] = useState(() => {
    try {
      const rawD = safeStorage.get('tutor:documents')
      return rawD ? JSON.parse(rawD) : []
    } catch (e) { return [] }
  })
  const t = translations[lang] || translations.el

  const userActed = useRef(false)
  const localWriteTs = useRef(0)  // timestamp of our last cloud write
  const [reportData, setReportData] = useState(null)
  const [pdfLang, setPdfLang] = useState(lang)
  const [exportPending, setExportPending] = useState(null) // { type, data, items, title }

  const [prefs, setPrefs] = useState({
    profilePhoto: safeStorage.get('tutor:profile_photo') || '',
    hidePhoto: safeStorage.get('tutor:hide_photo') === 'true'
  });
  const [showTour, setShowTour] = useState(false);
  const [showReleaseNotes, setShowReleaseNotes] = useState(false);
  const reportRef = useRef(null)
  const printRef = useRef(null)

  const exportOptions = {
    margin: 10,
    filename: 'report.pdf',
    image: { type: 'jpeg', quality: 0.98 },
    html2canvas: {
      scale: 2,
      useCORS: true,
      letterRendering: true,
      backgroundColor: '#ffffff',
      logging: false
    },
    jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
  };

  async function finalizeExport(selectedLang) {
    setPdfLang(selectedLang);
    const { type, student, items, title, docType } = exportPending;
    setExportPending(null);

    const html2pdfLib = await loadHtml2Pdf().catch(() => null);

    if (type === 'report') {
      const isReceipt = docType === 'receipt' ||
        (title && (title.includes(translations.el.receipt) || title.includes(translations.en.receipt)));

      let translatedTitle = title;
      if (isReceipt) {
        translatedTitle = translations[selectedLang].receipt;
      } else if (title && (title.startsWith(translations.el.debt_report) || title.startsWith(translations.en.debt_report))) {
        const extraPart = title.includes(':') ? title.substring(title.indexOf(':')) : '';
        translatedTitle = translations[selectedLang].debt_report + extraPart;
      }

      const report = {
        id: 'doc_' + Date.now(),
        studentId: student.id,
        studentName: `${student.firstName} ${student.lastName}`,
        studentAddress: student.address,
        title: translatedTitle,
        date: new Date().toISOString(),
        amount: Math.round(items.reduce((sum, i) => sum + i.charge, 0) * 100) / 100,
        type: isReceipt ? 'receipt' : 'report',
        items: items
      }
      const newDocs = [report, ...documents]
      saveDocs(newDocs);
      setReportData(report);
      setTimeout(() => {
        if (html2pdfLib && reportRef.current) {
          const safeLastName = sanitizeFilename(student?.lastName || 'student');
          const safeTitle = sanitizeFilename(translatedTitle ? translatedTitle.replace(/\s+/g, '_') : 'report');
          const opt = { ...exportOptions, filename: `${safeTitle}_${safeLastName}.pdf` };
          html2pdfLib().from(reportRef.current).set(opt).save().then(() => {
            setReportData(null);
          }).catch(() => {
            window.print();
            setReportData(null);
          });
        } else {
          window.print();
          setReportData(null);
        }
      }, 500);
    } else if (type === 'print') {
      setPrintData(student);
      setTimeout(() => {
        if (html2pdfLib && printRef.current) {
          const safeLastName = sanitizeFilename(student?.lastName || 'student');
          const opt = { ...exportOptions, filename: `Schedule_${safeLastName}.pdf` };
          html2pdfLib().from(printRef.current).set(opt).save().then(() => {
            setPrintData(null);
          }).catch(() => {
            window.print();
            setPrintData(null);
          });
        } else {
          window.print();
          setPrintData(null);
        }
      }, 500);
    }
  }

  const handleGenerateReport = useCallback((student, items, title, docType = null) => {
    setExportPending({ type: 'report', student, items, title, docType });
  }, []);

  const handlePrint = useCallback((student) => {
    setExportPending({ type: 'print', student });
  }, []);

  const showToast = useCallback((message, type = 'success') => {
    const id = Date.now() + Math.random()
    setToasts(prev => [...prev, { id, message, type }])
    setTimeout(() => {
      setToasts(prev => prev.map(t => t.id === id ? { ...t, hiding: true } : t))
      setTimeout(() => {
        setToasts(prev => prev.filter(t => t.id !== id))
      }, 300)
    }, 3000)
  }, []);

  const showConfirm = useCallback((message, onConfirm) => {
    setConfirmData({ message, onConfirm })
  }, []);

  const [appLocked, setAppLocked] = useState(() => Boolean(safeStorage.get('tutor:lock_type')))
  const [securityEnabled, setSecurityEnabled] = useState(() => Boolean(safeStorage.get('tutor:lock_type')))
  const [showPinSetup, setShowPinSetup] = useState(false)
  const [showLockMethod, setShowLockMethod] = useState(false)
  const [showVerifyToDisable, setShowVerifyToDisable] = useState(false)

  const handleSignOut = useCallback(() => {
    showConfirm(
      lang === 'el' ? "Είστε σίγουροι ότι θέλετε να αποσυνδεθείτε;" : "Are you sure you want to sign out?",
      async () => {
        setIsModalOpen(false);
        safeStorage.set('tutor:signed_out', 'true');
        safeStorage.remove('tutor:active_uid');
        safeStorage.remove('tutor:auth_user');
        safeStorage.remove('tutor:is_offline');
        setUser(null);
        await signOutGoogle();
        showToast(lang === 'el' ? "Αποσυνδεθήκατε επιτυχώς." : "Signed out successfully.", "success");
      }
    );
  }, [lang, showConfirm, showToast]);

  const handleOfflineMode = useCallback(() => {
    safeStorage.remove('tutor:signed_out');
    safeStorage.set('tutor:is_offline', 'true');
    let prevEmail = '';
    let prevName = '';
    let prevPhoto = '';
    try {
      const saved = safeStorage.get('tutor:auth_user');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.email) prevEmail = parsed.email;
        if (parsed.displayName) prevName = parsed.displayName;
        if (parsed.photoURL) prevPhoto = parsed.photoURL;
      }
    } catch (e) {}

    const localUid = safeStorage.get('tutor:active_uid') || safeStorage.get('tutor:local_uid') || ('local_' + Date.now());
    safeStorage.set('tutor:local_uid', localUid);
    safeStorage.set('tutor:active_uid', localUid);
    const offlineUser = {
      uid: localUid,
      email: prevEmail || '',
      displayName: prevName || (lang === 'el' ? 'Τοπικός Καθηγητής' : 'Local Tutor'),
      photoURL: prevPhoto || '',
      isOffline: true
    };
    safeStorage.set('tutor:auth_user', JSON.stringify(offlineUser));
    setUser(offlineUser);
    showToast(lang === 'el' ? "Συνέχεια σε τοπική λειτουργία offline." : "Continuing in offline mode.", "success");
  }, [lang, showToast]);

  const handleGoogleSignIn = async () => {
    setIsSigningIn(true);
    setAuthError('');
    if (typeof window !== 'undefined') window.__tutorioSigningIn = true;
    try {
      const u = await signInWithGoogle();
      if (u) {
        safeStorage.remove('tutor:signed_out');
        const userObj = {
          uid: u.uid,
          email: u.email || '',
          displayName: u.displayName || '',
          photoURL: u.photoURL || ''
        };
        safeStorage.set('tutor:auth_user', JSON.stringify(userObj));
        safeStorage.set('tutor:active_uid', u.uid);
        if (u.email) safeStorage.set('tutor:last_auth_email', u.email.toLowerCase());
        safeStorage.remove('tutor:is_offline');
        setUser(u);
      }
    } catch (err) {
      console.error("Sign-in failed:", err);
      if (err.code === 'auth/popup-blocked') {
        setAuthError(lang === 'el' 
          ? 'Το αναδυόμενο παράθυρο αποκλείστηκε. Παρακαλούμε επιτρέψτε τα popups στον περιηγητή σας ή επιλέξτε τοπική λειτουργία offline.' 
          : 'The popup was blocked by your browser. Please allow popups or continue in offline mode.');
      } else if (err.code === 'auth/unauthorized-domain') {
        const currentHost = typeof window !== 'undefined' ? window.location.hostname : 'domain';
        setAuthError(lang === 'el'
          ? `Το domain (${currentHost}) δεν είναι εξουσιοδοτημένο στο Firebase Console. Προσθέστε το στο Firebase Console > Authentication > Settings > Authorized Domains.`
          : `The domain (${currentHost}) is not authorized in Firebase Console. Add it in Authentication > Settings > Authorized Domains.`);
      } else if (err.code === 'auth/network-request-failed') {
        setAuthError(lang === 'el'
          ? 'Σφάλμα σύνδεσης δικτύου. Ελέγξτε τη σύνδεσή σας και δοκιμάστε ξανά.'
          : 'Network connection error. Check your connection and try again.');
      } else if (err.code === 'auth/popup-closed-by-user') {
        const currentHost = typeof window !== 'undefined' ? window.location.hostname : 'domain';
        setAuthError(lang === 'el'
          ? `Το παράθυρο σύνδεσης έκλεισε. Αν επιλέξατε το λογαριασμό σας και σας πέταξε έξω, βεβαιωθείτε ότι το domain "${currentHost}" είναι καταχωρημένο στο Firebase Console (Authentication > Settings > Authorized Domains).`
          : `The sign-in popup was closed. If it closed automatically after selecting your account, please ensure "${currentHost}" is added to Authorized Domains in Firebase Console.`);
      } else if (err.code !== 'auth/cancelled-popup-request') {
        setAuthError((t.signin_failed || 'Sign-in failed:') + ` (${err.code || err.message})`);
      }
    } finally {
      setIsSigningIn(false);
      if (typeof window !== 'undefined') window.__tutorioSigningIn = false;
    }
  };

  const langRef = useRef(lang);
  useEffect(() => {
    langRef.current = lang;
    safeStorage.set('tutor:lang', lang);
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = lang;
    }
  }, [lang]);

  useEffect(() => {
    let isMounted = true;
    // Safety fallback so first-time visitors are never stuck indefinitely on splash screen
    const timer = setTimeout(() => {
      if (isMounted) setLoading(false);
    }, 3500);

    // 1. Process redirect result if returning from Google sign-in
    getRedirectResult(auth)
      .then((result) => {
        if (!isMounted) return;
        if (result && result.user) {
          console.log("Redirect sign-in successful:", result.user.email);
          const u = result.user;
          safeStorage.remove('tutor:signed_out');
          const userObj = {
            uid: u.uid,
            email: u.email || '',
            displayName: u.displayName || '',
            photoURL: u.photoURL || ''
          };
          safeStorage.set('tutor:auth_user', JSON.stringify(userObj));
          safeStorage.set('tutor:active_uid', u.uid);
          if (u.email) safeStorage.set('tutor:last_auth_email', u.email.toLowerCase());
          safeStorage.remove('tutor:is_offline');
          setUser(u);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!isMounted) return;
        if (err && err.code !== 'auth/null-user') {
          console.error("Redirect auth error:", err);
          if (err.code === 'auth/unauthorized-domain') {
            const currentHost = typeof window !== 'undefined' ? window.location.hostname : 'domain';
            setAuthError(langRef.current === 'el'
              ? `Το domain (${currentHost}) δεν είναι εξουσιοδοτημένο στο Firebase Console. Προσθέστε το στο Firebase Console > Authentication > Settings > Authorized Domains.`
              : `The domain (${currentHost}) is not authorized in Firebase Console. Add it in Authentication > Settings > Authorized Domains.`);
          } else {
            setAuthError(err.message || String(err));
          }
        }
      });

    // 2. Listen to ongoing auth state
    const unsub = onAuthStateChanged(auth, (u) => {
      if (!isMounted) return;
      clearTimeout(timer);
      console.log("Auth State Changed:", u ? u.email : "none");
      if (u) {
        safeStorage.remove('tutor:signed_out');
        const userObj = {
          uid: u.uid,
          email: u.email || '',
          displayName: u.displayName || '',
          photoURL: u.photoURL || ''
        };
        safeStorage.set('tutor:auth_user', JSON.stringify(userObj));
        safeStorage.set('tutor:active_uid', u.uid);
        if (u.email) safeStorage.set('tutor:last_auth_email', u.email.toLowerCase());
        setUser(u);
        safeStorage.remove('tutor:is_offline');

        if (testUserEmail && u?.email?.toLowerCase() === testUserEmail && !safeStorage.get('tutor:seeded_demo_v45')) {
          const mock = generateMockData();
          setStudents(mock.students);
          saveDocs(mock.documents);
          safeStorage.set('tutor:students', JSON.stringify(mock.students));
          safeStorage.set('tutor:seeded_demo_v45', 'done');
        }
        setLoading(false);
      } else {
        // Firebase returned null (e.g. offline, initial delay, or truly unauthenticated)
        // If we have a cached user session from localStorage, preserve it so updates don't sign users out!
        const isExplicitlySignedOut = safeStorage.get('tutor:signed_out') === 'true';
        const hasCachedUser = !isExplicitlySignedOut && Boolean(safeStorage.get('tutor:auth_user') || safeStorage.get('tutor:active_uid'));
        if (!hasCachedUser) {
          setUser(null);
        }
        setLoading(false);
      }
    });
    return () => {
      isMounted = false;
      clearTimeout(timer);
      unsub();
    };
  }, []);

  // Handle PWA shortcut action: /?action=add
  useEffect(() => {
    try {
      if (typeof window !== 'undefined' && window.location && window.location.search) {
        const params = new URLSearchParams(window.location.search);
        if (params.get('action') === 'add') {
          setIsModalOpen(true);
          window.history.replaceState({}, document.title, window.location.pathname);
        }
      }
    } catch (e) {
      console.warn("Shortcut action parse error:", e);
    }
  }, []);

  useEffect(() => { safeStorage.set('tutor:documents', JSON.stringify(documents)) }, [documents])


  // 2. Cloud Sync (Real-time listener - students + preferences only)
  useEffect(() => {
    if (!user || !auth.currentUser) return
    const userRef = doc(db, 'users', user.uid)

    const prevEmail = safeStorage.get('tutor:last_auth_email')
    const isDifferentUser = Boolean(
      prevEmail &&
      user.email &&
      prevEmail.toLowerCase() !== user.email.toLowerCase() &&
      !prevEmail.includes('local') &&
      !user.email.includes('local')
    )

    if (isDifferentUser) {
      setStudents([])
      setDocuments([])
      safeStorage.remove('tutor:students')
      safeStorage.remove('tutor:documents')
      safeStorage.remove('tutor:profile_photo')
      safeStorage.remove('tutor:hide_photo')
    }
    safeStorage.set('tutor:active_uid', user.uid)
    if (user.email) {
      safeStorage.set('tutor:last_auth_email', user.email.toLowerCase())
    }

    const unsub = onSnapshot(userRef, (snapshot) => {
      // Skip if we just wrote locally (prevents "undo" effect during network roundtrip)
      if (Date.now() - localWriteTs.current < 5000) return
      // Skip pending writes (our own writes echoed back)
      if (snapshot.metadata && snapshot.metadata.hasPendingWrites) return

      if (snapshot.exists()) {
        const data = snapshot.data()
        let cloudStudents = data.students || []

        // If cloud is empty but user already has local students, preserve local students and sync them up!
        if (cloudStudents.length === 0 && !isDifferentUser) {
          let localStudents = []
          try {
            localStudents = JSON.parse(safeStorage.get('tutor:students') || '[]')
          } catch (e) {}
          if (localStudents.length > 0) {
            cloudStudents = localStudents
            setDoc(userRef, { students: localStudents }, { merge: true }).catch(console.error)
          }
        }

        // Auto-seed for configured test user
        if (isTestUser && !safeStorage.get('tutor:seeded_demo_v45') && cloudStudents.length === 0) {
          const mock = generateMockData()
          cloudStudents = mock.students
          saveDocs(mock.documents)
          safeStorage.set('tutor:seeded_demo_v45', 'done')
          setDoc(userRef, { students: mock.students, preferences: data.preferences || prefs }, { merge: true })
            .catch(e => console.error('Auto-seed error:', e))
          showToast(t.account_filled_success || "Ο λογαριασμός φουλαρίστηκε με δοκιμαστικά δεδομένα!", "success")
        }

        // Source of truth is Cloud
        setStudents(cloudStudents)

        const cloudPrefs = data.preferences || {}
        if (cloudPrefs.profilePhoto !== undefined || cloudPrefs.hidePhoto !== undefined) {
          const newPrefs = {
            profilePhoto: cloudPrefs.profilePhoto || '',
            hidePhoto: !!cloudPrefs.hidePhoto
          };
          setPrefs(newPrefs);
          if (newPrefs.profilePhoto) safeStorage.set('tutor:profile_photo', newPrefs.profilePhoto);
          else safeStorage.remove('tutor:profile_photo');
          if (newPrefs.hidePhoto) safeStorage.set('tutor:hide_photo', 'true');
          else safeStorage.remove('tutor:hide_photo');
        }
      } else {
        // Document doesn't exist at all → initialize from localStorage
        // Protect privacy: if switching users, do NOT upload user A's local students to user B!
        let local = []
        if (!isDifferentUser) {
          try {
            local = JSON.parse(safeStorage.get('tutor:students') || '[]')
          } catch (e) {
            local = []
          }
        }
        if (isTestUser && !safeStorage.get('tutor:seeded_demo_v45') && local.length === 0) {
          const mock = generateMockData()
          local = mock.students
          saveDocs(mock.documents)
          safeStorage.set('tutor:seeded_demo_v45', 'done')
          showToast(t.account_filled_success || "Ο λογαριασμός φουλαρίστηκε με δοκιμαστικά δεδομένα!", "success")
        }
        const currentPrefs = { profilePhoto: prefs.profilePhoto, hidePhoto: prefs.hidePhoto }
        setDoc(userRef, { students: local, preferences: currentPrefs })
          .catch(e => console.error('Init doc error:', e))
      }
    }, (err) => {
      console.error('Firestore snapshot error:', err)
    })
    return () => unsub()
  }, [user])

  // Write ONLY students field to cloud
  const saveStudents = useCallback(async (newStudents) => {
    localWriteTs.current = Date.now()
    safeStorage.set('tutor:students', JSON.stringify(newStudents))
    if (!auth.currentUser) return
    const userRef = doc(db, 'users', auth.currentUser.uid)
    try {
      await updateDoc(userRef, { students: newStudents })
    } catch (err) {
      if (err.code === 'not-found' || err.code === 'UNIMPLEMENTED') {
        // Doc doesn't exist: create it fresh WITHOUT documents (to avoid quota/size issues)
        try {
          await setDoc(userRef, { students: newStudents, preferences: prefs })
        } catch (e) {
          console.error('Create doc error:', e)
        }
      } else if (err.code === 'unavailable' || (typeof navigator !== 'undefined' && !navigator.onLine)) {
        // Normal offline mode: safeStorage already saved the data locally
        console.log('App is offline: students saved in local safeStorage.')
      } else {
        console.error('Students sync error:', err.code, err.message)
        showToast(t.sync_error || "Sync Error", "error")
      }
    }
  }, [prefs, t, showToast])

  // Documents are kept LOCAL ONLY (too large for Firestore free tier, no cross-device)
  function saveDocs(newDocs) {
    safeStorage.set('tutor:documents', JSON.stringify(newDocs))
    setDocuments(newDocs)
  }

  // Write ONLY preferences field to cloud
  async function savePrefs(newPrefs) {
    localWriteTs.current = Date.now()
    setPrefs(newPrefs)
    if (!user || !auth.currentUser) return
    const userRef = doc(db, 'users', user.uid)
    try {
      await updateDoc(userRef, { preferences: newPrefs })
    } catch (err) {
      if (err.code === 'not-found') {
        try {
          await setDoc(userRef, { students, preferences: newPrefs })
        } catch (e) {
          console.error('Create doc for prefs error:', e)
        }
      } else if (err.code === 'unavailable' || (typeof navigator !== 'undefined' && !navigator.onLine)) {
        console.log('App is offline: preferences saved in local safeStorage.')
      } else {
        console.error('Prefs sync error:', err.code, err.message)
        showToast(t.sync_error || "Sync Error", "error")
      }
    }
  }

  // 3. Persist Changes (Local Only)
  useEffect(() => {
    safeStorage.set('tutor:students', JSON.stringify(students))
  }, [students])

  function addStudent(firstName, lastName, address) {
    const s = {
      id: 's_' + Date.now(),
      firstName, lastName, address,
      rate: 0,
      subjects: [],
      createdAt: new Date().toISOString()
    }
    const newStudents = [s, ...students]
    setStudents(newStudents)
    saveStudents(newStudents)
  }

  const updateStudent = useCallback((id, data) => {
    setStudents(prev => {
      const newStudents = prev.map(s => s.id === id ? { ...s, ...data } : s)
      saveStudents(newStudents)
      return newStudents
    })
  }, [saveStudents])

  const removeStudent = useCallback((id) => {
    showConfirm(t.confirm_delete_student, () => {
      setStudents(prev => {
        const newStudents = prev.filter(p => p.id !== id)
        saveStudents(newStudents)
        return newStudents
      })
      showToast(t.student_removed, "success")
      haptic('heavy')
    })
  }, [showConfirm, t.confirm_delete_student, t.student_removed, saveStudents, showToast])

  const handleSeedData = useCallback((skipConfirm = false) => {
    const doSeed = () => {
      const mock = generateMockData()
      setStudents(mock.students)
      saveStudents(mock.students)
      saveDocs(mock.documents)
      safeStorage.set('tutor:seeded_demo_v45', 'done')
      showToast(t.account_filled_success || "Ο λογαριασμός φουλαρίστηκε επιτυχώς με δοκιμαστικά δεδομένα!", "success")
      haptic('success')
    }

    if (skipConfirm || students.length === 0) {
      doSeed()
    } else {
      showConfirm(
        t.confirm_fill_account || "Φόρτωση δοκιμαστικών δεδομένων; Θα αντικατασταθούν οι υπάρχοντες μαθητές με 6 πλήρεις μαθητές, πρόγραμμα και οφειλές.",
        doSeed
      )
    }
  }, [students.length, saveStudents, t, showToast, showConfirm])

  const handleClearAllData = useCallback(() => {
    showConfirm(
      t.confirm_clear_all || "Είστε σίγουροι ότι θέλετε να διαγράψετε ΟΛΟΥΣ τους μαθητές και τα δεδομένα;",
      () => {
        setStudents([])
        saveStudents([])
        saveDocs([])
        safeStorage.set('tutor:seeded_demo_v45', 'cleared')
        showToast(t.all_data_cleared || "Όλα τα δεδομένα διαγράφηκαν.", "success")
        haptic('heavy')
      }
    );
  }, [saveStudents, t, showToast, showConfirm])

  useEffect(() => {
    if (typeof window !== 'undefined' && isTestUser) {
      window.seedTutorioData = () => handleSeedData(true)
      window.clearTutorioData = () => handleClearAllData()
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete window.seedTutorioData
        delete window.clearTutorioData
      }
    }
  }, [handleSeedData, handleClearAllData, isTestUser])

  const filtered = useMemo(() => {
    const normalize = str => str ? String(str).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() : ""
    const q = normalize(search.trim())
    if (!q) return students
    return students.filter(s => {
      if (normalize(s.firstName).includes(q) || normalize(s.lastName).includes(q) || normalize(s.address).includes(q)) return true
      return (s.subjects || []).some(sub => normalize(sub.name).includes(q) || normalize(sub.grade).includes(q))
    })
  }, [students, search])

  const LangSwitch = () => (
    <div className="lang-switch">
      <button className={lang === 'en' ? 'active' : ''} onClick={() => setLang('en')}>EN</button>
      <button className={lang === 'el' ? 'active' : ''} onClick={() => setLang('el')}>EL</button>
    </div>
  )

  const totals = useMemo(() => {
    return students.reduce((acc, s) => {
      const { totalWeeklyHrs, totalWeeklyFee } = calculateStudentTotals(s)
      acc.hours += totalWeeklyHrs
      acc.fees += totalWeeklyFee
      return acc
    }, { hours: 0, fees: 0 })
  }, [students])

  useEffect(() => {
    if (loading) return;
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
    const key = isStandalone
      ? (user ? `tutor:tour_seen_pwa_${user.uid}` : 'tutor:tour_seen_pwa_local')
      : (user ? `tutor:tour_seen_web_${user.uid}` : 'tutor:tour_seen_web_local');
    if (safeStorage.get(key) !== 'true') {
      setShowTour(true);
    }
  }, [user, loading]);

  useEffect(() => {
    if (loading || appLocked) return;
    if (safeStorage.get('tutor:lastSeenVersion') !== APP_VERSION) {
      setShowReleaseNotes(true);
    }
  }, [loading, appLocked]);

  const closeTour = () => {
    setShowTour(false);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
    const key = isStandalone
      ? (user ? `tutor:tour_seen_pwa_${user.uid}` : 'tutor:tour_seen_pwa_local')
      : (user ? `tutor:tour_seen_web_${user.uid}` : 'tutor:tour_seen_web_local');
    safeStorage.set(key, 'true');
  };

  if (loading) {
    return (
      <div className="splash-screen">
        <img src="/tutorio-final-icon.png" className="splash-logo" alt="Logo" />
        <h1 className="splash-title">Tutorio</h1>
        <div className="splash-subtitle">Personal Tutor Assistant</div>
      </div>
    )
  }

  if (!user) {
    return (
      <div className="container center" style={{
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        alignItems: 'center',
        textAlign: 'center',
        maxWidth: '460px',
        marginInline: 'auto',
        padding: '24px 16px',
        boxSizing: 'border-box'
      }}>
        <div style={{ marginBottom: '20px' }}>
          <LangSwitch />
        </div>
        <div className="animate-fade-in" style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
          <img src="/tutorio-final-icon.png" alt="Tutorio Logo" style={{ width: '110px', height: '110px', marginBottom: '16px', borderRadius: '30px', boxShadow: '0 16px 36px rgba(0,0,0,0.4)', border: '2px solid rgba(255,255,255,0.1)' }} />
          <h1 style={{ fontSize: '2.6rem', marginBottom: '6px', fontWeight: '800', background: 'linear-gradient(135deg, var(--primary), var(--secondary))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>{t.title}</h1>
          <p style={{ fontSize: '0.95rem', color: 'var(--text-muted)', marginBottom: '24px', maxWidth: '380px', marginInline: 'auto', lineHeight: 1.5 }}>{t.signin_desc}</p>
          
          {authError && (
            <div style={{
              background: 'rgba(239, 68, 68, 0.15)',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              color: '#f87171',
              padding: '14px 16px',
              borderRadius: '14px',
              maxWidth: '380px',
              margin: '0 auto 24px auto',
              fontSize: '0.88rem',
              lineHeight: 1.45,
              textAlign: 'left'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <span style={{ fontWeight: '600' }}>⚠️ {lang === 'el' ? 'Ειδοποίηση Σύνδεσης' : 'Sign-in Notice'}</span>
                <button
                  type="button"
                  onClick={() => setAuthError('')}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: '#f87171',
                    fontSize: '1.2rem',
                    cursor: 'pointer',
                    padding: '0 4px',
                    lineHeight: 1
                  }}
                  aria-label="Close"
                >
                  ×
                </button>
              </div>
              <div>{authError}</div>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', alignItems: 'center', width: '100%' }}>
            <button
              type="button"
              className="btn-primary"
              onClick={handleGoogleSignIn}
              disabled={isSigningIn}
              style={{
                width: '100%',
                maxWidth: '320px',
                padding: '16px 24px',
                fontSize: '1.05rem',
                borderRadius: '20px',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '12px',
                opacity: isSigningIn ? 0.7 : 1,
                cursor: isSigningIn ? 'wait' : 'pointer'
              }}
            >
              {isSigningIn ? (
                <span>⏳ {t.signing_in || (lang === 'el' ? 'Σύνδεση...' : 'Signing in...')}</span>
              ) : (
                <>
                  <svg width="22" height="22" viewBox="0 0 24 24" style={{ flexShrink: 0 }}>
                    <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
                    <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
                    <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z" fill="#FBBC05"/>
                    <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" fill="#EA4335"/>
                  </svg>
                  <span style={{ fontWeight: '600' }}>{t.signin_google}</span>
                </>
              )}
            </button>

            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', textAlign: 'center', maxWidth: '300px', marginTop: '6px' }}>
              {lang === 'el' ? 'Όλα τα δεδομένα σας αποθηκεύονται τοπικά και συγχρονίζονται με ασφάλεια.' : 'All your data will be saved safely on your device and synced.'}
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (appLocked) {
    return (
      <LockScreen
        t={t}
        onUnlock={() => setAppLocked(false)}
      />
    )
  }

  return (
    <div className="container">
      <header>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
          <img src="/tutorio-final-icon.png" alt="Logo" style={{ width: '36px', height: '36px', borderRadius: '8px', flexShrink: 0 }} />
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <h1 style={{ margin: 0, lineHeight: 1.2 }}>{t.title}</h1>
            <span className="header-email" style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: '600' }} title={user.email || 'Tutorio'}>
              {user.email || 'Tutorio'}
            </span>
          </div>
        </div>
        <div className="header-right" style={{ flexShrink: 0 }}>
          {activeTab === 'students' && (
            <input
              placeholder={t.search_placeholder}
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{ width: search ? '150px' : '110px', transition: 'width 0.3s', padding: '10px 14px', fontSize: '0.85rem' }}
            />
          )}
        </div>
      </header>

      <main className="animate-fade-in">
        {activeTab === 'students' && (
          <div className="tab-content">
            {isTestUser && (
              <div style={{
                background: 'linear-gradient(135deg, rgba(59, 130, 246, 0.14), rgba(139, 92, 246, 0.14))',
                border: '1px solid rgba(99, 102, 241, 0.3)',
                borderRadius: '16px',
                padding: '12px 18px',
                marginBottom: '16px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                flexWrap: 'wrap'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '1.4rem' }}>⚡</span>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.9rem', color: 'var(--text-main)' }}>
                      {lang === 'el' ? 'Λογαριασμός Δοκιμών' : 'Testing Account'}
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                      {lang === 'el' ? '6 μαθητές, πλήρες εβδομαδιαίο πρόγραμμα, ιστορικό & οφειλές' : '6 students, full weekly schedule, history & debts'}
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    className="btn-primary"
                    onClick={() => handleSeedData(false)}
                    style={{ fontSize: '0.8rem', padding: '6px 14px', borderRadius: '10px', whiteSpace: 'nowrap' }}
                  >
                    ⚡ {lang === 'el' ? 'Φουλάρισμα' : 'Refill'}
                  </button>
                  <button
                    className="btn-secondary"
                    onClick={handleClearAllData}
                    style={{ fontSize: '0.8rem', padding: '6px 12px', borderRadius: '10px', whiteSpace: 'nowrap' }}
                    title={t.clear_data}
                  >
                    🧹
                  </button>
                </div>
              </div>
            )}

            <div className="stat-grid">
              <div className="stat-card">
                <span className="value">{students.length}</span>
                <span className="label">{t.tab_students}</span>
              </div>
              <div className="stat-card">
                <span className="value">{totals.hours.toFixed(1)}</span>
                <span className="label">{t.weekly_hours}</span>
              </div>
              <div className="stat-card">
                <span className="value">{currency(totals.fees * 4)}</span>
                <span className="label">{t.monthly_projection}</span>
              </div>
            </div>

            <div className="students">
              {students.length === 0 && (
                <div style={{ textAlign: 'center', padding: '60px 20px' }}>
                  <span style={{ fontSize: '4rem', display: 'block', marginBottom: '20px' }}>👨‍🏫</span>
                  <p className="muted">{t.no_students}</p>
                  <div style={{ marginTop: '20px', display: 'flex', gap: '12px', justifyContent: 'center', flexWrap: 'wrap' }}>
                    <button className="btn-primary" onClick={() => setIsModalOpen(true)}>{t.add_student}</button>
                    {isTestUser && (
                      <button className="btn-secondary" onClick={() => handleSeedData(true)}>⚡ {t.fill_account || 'Φουλάρισμα με Δοκιμαστικά'}</button>
                    )}
                  </div>
                </div>
              )}
              {filtered.map(s => (
                <StudentCard
                  key={s.id}
                  t={t}
                  lang={lang}
                  student={s}
                  allStudents={students}
                  onUpdate={(data) => updateStudent(s.id, data)}
                  onRemove={() => removeStudent(s.id)}
                  onPrint={() => handlePrint(s)}
                  onGenerateReport={handleGenerateReport}
                  showToast={showToast}
                  showConfirm={showConfirm}
                />
              ))}
            </div>
          </div>
        )}

        {activeTab === 'calendar' && (
          <div className="tab-content animate-fade-in">
            <h2 style={{ marginBottom: '24px', fontSize: '1.8rem' }}>{t.tab_schedule}</h2>
            <WeeklyCalendar t={t} students={students} />
          </div>
        )}

        {activeTab === 'documents' && (
          <div className="tab-content animate-fade-in">
            <h2 style={{ marginBottom: '24px', fontSize: '1.8rem' }}>{t.tab_docs}</h2>
            <DocumentsTab
              t={t}
              documents={documents}
              showConfirm={showConfirm}
              onRemoveDoc={(id) => {
                const newDocs = documents.filter(d => d.id !== id)
                saveDocs(newDocs)
              }}
              onPrintDoc={(docData) => {
                setReportData(docData);
                setTimeout(() => {
                  window.print();
                  setReportData(null);
                }, 300);
              }}
            />
          </div>
        )}

        {activeTab === 'profile' && (
          <div className="tab-content animate-fade-in">
            <h2 style={{ marginBottom: '24px', fontSize: '1.8rem' }}>{t.tab_profile}</h2>
            <div className="card">
              <div style={{ padding: '24px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '24px', marginBottom: '40px' }}>
                  <div style={{ position: 'relative' }}>
                    <div style={{
                      width: '100px',
                      height: '100px',
                      borderRadius: '35px',
                      background: 'var(--surface-opaque)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      overflow: 'hidden',
                      boxShadow: '0 12px 30px rgba(0,0,0,0.4)',
                      border: '2px solid rgba(255,255,255,0.1)',
                      position: 'relative'
                    }}>
                      {(!prefs.hidePhoto && (user.photoURL || prefs.profilePhoto)) ? (
                        <img
                          src={prefs.profilePhoto || user.photoURL}
                          alt="Profile"
                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        />
                      ) : (
                        <span style={{ fontSize: '3.5rem' }}>👤</span>
                      )}

                      <label style={{
                        position: 'absolute',
                        inset: 0,
                        cursor: 'pointer',
                        padding: 0, border: 'none', background: 'transparent'
                      }}>
                        <input
                          type="file"
                          accept="image/*"
                          style={{ display: 'none' }}
                          onChange={(e) => {
                            const file = e.target.files && e.target.files[0];
                            if (file) {
                              if (!file.type.startsWith('image/')) {
                                showToast(lang === 'el' ? "Παρακαλώ επιλέξτε αρχείο εικόνας" : "Please select an image file", "error");
                                return;
                              }
                              if (file.size > 15 * 1024 * 1024) {
                                showToast(lang === 'el' ? "Η εικόνα είναι πολύ μεγάλη (μέγιστο 15MB)" : "Image too large (max 15MB)", "error");
                                return;
                              }
                              const reader = new FileReader();
                              reader.onerror = () => {
                                showToast(lang === 'el' ? "Σφάλμα ανάγνωσης αρχείου" : "Error reading file", "error");
                              };
                              reader.onloadend = () => {
                                const img = new window.Image();
                                img.onerror = () => {
                                  showToast(lang === 'el' ? "Μη έγκυρη εικόνα" : "Invalid image format", "error");
                                };
                                img.onload = () => {
                                  const canvas = document.createElement('canvas');
                                  let { width, height } = img;
                                  const max = 120; // Drastically smaller for quota safety
                                  if (width > height) { if (width > max) { height *= max / width; width = max; } }
                                  else { if (height > max) { width *= max / height; height = max; } }
                                  canvas.width = width; canvas.height = height;
                                  const ctx = canvas.getContext('2d');
                                  ctx.drawImage(img, 0, 0, width, height);
                                  const resizedOptions = canvas.toDataURL('image/jpeg', 0.7);

                                  safeStorage.set('tutor:profile_photo', resizedOptions);
                                  safeStorage.remove('tutor:hide_photo');
                                  
                                  const newPrefs = { ...prefs, profilePhoto: resizedOptions, hidePhoto: false };
                                  setPrefs(newPrefs);
                                  savePrefs(newPrefs);
                                  showToast(lang === 'el' ? "Η φωτογραφία ενημερώθηκε!" : "Photo updated!", "success");
                                };
                                img.src = reader.result;
                              };
                              reader.readAsDataURL(file);
                            }
                          }}
                        />
                      </label>
                    </div>
                    <div style={{
                      position: 'absolute', bottom: '-5px', right: '-5px', width: '32px', height: '32px', borderRadius: '12px', background: 'var(--primary)', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.2rem', border: '3px solid #0f172a', pointerEvents: 'none'
                    }}>+</div>
                  </div>
                  <div style={{ flex: 1 }}>
                    <h3 style={{ fontSize: '1.6rem', fontWeight: '800', marginBottom: '4px', letterSpacing: '-0.02em', wordBreak: 'break-word' }}>{user.displayName || 'Tutor Assistant'}</h3>
                    <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', fontWeight: '500', marginBottom: '8px' }}>
                      {user.email || '—'}
                    </p>
                    {(!prefs.hidePhoto && (prefs.profilePhoto || user.photoURL)) && (
                      <button
                        className="btn-danger"
                        onClick={() => {
                          safeStorage.remove('tutor:profile_photo');
                          safeStorage.set('tutor:hide_photo', 'true');
                          const newPrefs = { ...prefs, profilePhoto: '', hidePhoto: true };
                          setPrefs(newPrefs);
                          savePrefs(newPrefs);
                          showToast(lang === 'el' ? "Η φωτογραφία αφαιρέθηκε!" : "Photo removed!", "success");
                        }}
                        style={{
                          marginTop: '4px',
                          fontSize: '0.75rem',
                          padding: '4px 10px',
                          borderRadius: '10px'
                        }}
                      >
                        {lang === 'el' ? "Αφαίρεση" : "Remove"}
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                  <section>
                    <h4 style={{ fontSize: '0.85rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '16px' }}>{t.account_settings}</h4>
                    <div style={{ background: 'rgba(255,255,255,0.03)', borderRadius: '20px', overflow: 'hidden', border: '1px solid var(--border-light)' }}>
                      <div style={{ padding: '16px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-light)' }}>
                        <span style={{ fontWeight: 600 }}>Language / Γλώσσα</span>
                        <LangSwitch />
                      </div>
                      <div
                        style={{ padding: '16px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}
                        onClick={handleSignOut}
                      >
                        <span style={{ fontWeight: 600, color: 'var(--danger)' }}>{t.signout}</span>
                        <span style={{ color: 'var(--danger)' }}>➔</span>
                      </div>
                    </div>
                  </section>

                  {isTestUser && (
                    <section>
                      <h4 style={{ fontSize: '0.85rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '16px' }}>{t.test_mode || "Εργαλεία Δοκιμών"}</h4>
                      <div style={{ background: 'rgba(255,255,255,0.03)', borderRadius: '20px', padding: '20px', border: '1px solid var(--border-light)' }}>
                        <div style={{ marginBottom: '16px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                            <span style={{ fontSize: '1.2rem' }}>⚡</span>
                            <span style={{ fontWeight: 700, fontSize: '0.95rem' }}>{t.fill_account || "Φουλάρισμα Λογαριασμού"}</span>
                            <span className="badge badge-success" style={{ fontSize: '0.7rem' }}>Demo</span>
                          </div>
                          <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: 0 }}>
                            {t.fill_account_desc || "Φόρτωση 6 ρεαλιστικών μαθητών με πλήρες εβδομαδιαίο πρόγραμμα, ιστορικό μαθημάτων, οφειλές και αποδείξεις για δοκιμές."}
                          </p>
                        </div>
                        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                          <button
                            className="btn-primary"
                            onClick={() => handleSeedData(false)}
                            style={{ flex: 1, minWidth: '160px', fontSize: '0.85rem', padding: '10px 16px' }}
                          >
                            ⚡ {t.fill_account || "Φουλάρισμα Δεδομένων"}
                          </button>
                          <button
                            className="btn-danger"
                            onClick={handleClearAllData}
                            style={{ fontSize: '0.85rem', padding: '10px 16px', borderRadius: '14px' }}
                          >
                            🧹 {t.clear_data || "Εκκαθάριση"}
                          </button>
                        </div>
                      </div>
                    </section>
                  )}

                  <section>
                    <h4 style={{ fontSize: '0.85rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '16px' }}>{t.security}</h4>
                    <div style={{ background: 'rgba(255,255,255,0.03)', borderRadius: '20px', overflow: 'hidden', border: '1px solid var(--border-light)' }}>
                      <div style={{ padding: '16px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <span style={{ fontWeight: 600, display: 'block' }}>{t.app_lock}</span>
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t.app_lock_desc}</span>
                        </div>
                        <label className="toggle-switch">
                          <input
                            type="checkbox"
                            checked={securityEnabled}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setShowLockMethod(true)
                              } else {
                                setShowVerifyToDisable(true)
                              }
                            }}
                          />
                          <span className="toggle-slider"></span>
                        </label>
                      </div>
                    </div>
                  </section>

                  <section>
                    <h4 style={{ fontSize: '0.85rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: '16px' }}>{t.app_info}</h4>
                    <div style={{ background: 'rgba(255,255,255,0.03)', borderRadius: '20px', padding: '20px', border: '1px solid var(--border-light)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px' }}>
                        <span style={{ color: 'var(--text-muted)' }}>{t.version}</span>
                        <span style={{ fontWeight: 700 }}>{APP_VERSION}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: 'var(--text-muted)' }}>Status</span>
                        <span className="badge badge-success">{t.app_status_live}</span>
                      </div>
                      <button 
                        className="btn-secondary" 
                        onClick={() => setShowTour(true)} 
                        style={{ width: '100%', marginTop: '16px', fontSize: '0.9rem' }}
                      >
                        ✨ {lang === 'el' ? "Ξενάγηση στην Εφαρμογή" : "Product Tour"}
                      </button>
                      <button 
                        type="button"
                        className="btn-secondary" 
                        onClick={async () => {
                          haptic('medium');
                          showToast(lang === 'el' ? "Εκκαθάριση cache & ανανέωση..." : "Clearing cache & reloading...", "success");
                          try {
                            if ('caches' in window) {
                              const keys = await caches.keys();
                              await Promise.all(keys.map(k => caches.delete(k)));
                            }
                            if ('serviceWorker' in navigator) {
                              const regs = await navigator.serviceWorker.getRegistrations();
                              for (const r of regs) {
                                await r.unregister();
                              }
                            }
                          } catch (e) {}
                          setTimeout(() => {
                            window.location.reload(true);
                          }, 500);
                        }} 
                        style={{ width: '100%', marginTop: '10px', fontSize: '0.85rem' }}
                      >
                        🔄 {lang === 'el' ? "Άμεση Ανανέωση & Καθαρισμός Cache" : "Force Refresh & Clear Cache"}
                      </button>
                    </div>
                  </section>

                  <div style={{ textAlign: 'center', marginTop: '12px' }}>
                    <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>© {new Date().getFullYear()} Tutorio App</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Floating Action Button */}
      {activeTab === 'students' && (
        <button className="fab" onClick={() => setIsModalOpen(true)} aria-label="Add Student">+</button>
      )}

      <nav className="bottom-nav">
        <button className={`nav-item ${activeTab === 'students' ? 'active' : ''}`} onClick={() => { setActiveTab('students'); haptic('light'); }}>
          <span className="icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>
          </span>
          <span>{t.tab_students}</span>
        </button>
        <button className={`nav-item ${activeTab === 'calendar' ? 'active' : ''}`} onClick={() => { setActiveTab('calendar'); haptic('light'); }}>
          <span className="icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
          </span>
          <span>{t.tab_schedule}</span>
        </button>
        <button className={`nav-item ${activeTab === 'documents' ? 'active' : ''}`} onClick={() => { setActiveTab('documents'); haptic('light'); }}>
          <span className="icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
          </span>
          <span>{t.tab_docs}</span>
        </button>
        <button className={`nav-item ${activeTab === 'profile' ? 'active' : ''}`} onClick={() => { setActiveTab('profile'); haptic('light'); }}>
          <span className="icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
          </span>
          <span>{t.tab_profile}</span>
        </button>
      </nav>

      {/* Add Student Modal */}
      {isModalOpen && (
        <div className="overlay" onClick={() => setIsModalOpen(false)}>
          <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '480px', width: '95%' }}>
            <div className="modal-header-styled">
              <div className="modal-title-group">
                <div className="modal-icon-badge">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="8.5" cy="7" r="4"></circle><line x1="20" y1="8" x2="20" y2="14"></line><line x1="23" y1="11" x2="17" y2="11"></line></svg>
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>{t.add_student}</h3>
                  <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                    {t.add_student_desc}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setIsModalOpen(false)}
                aria-label={t.cancel}
              >✕</button>
            </div>
            <div className="modal-body-scrollable" style={{ padding: '24px' }}>
              <AddStudentForm
                t={t}
                showToast={showToast}
                onAdd={(f, l, a) => {
                  addStudent(f, l, a);
                  setIsModalOpen(false);
                  showToast(lang === 'el' ? "Ο μαθητής προστέθηκε!" : "Student added!", "success");
                }}
                onCancel={() => setIsModalOpen(false)}
              />
            </div>
          </div>
        </div>
      )}

      {/* Lock Method Modal */}
      {showLockMethod && (
        <LockMethodModal
          t={t}
          onClose={() => setShowLockMethod(false)}
          onSelectBio={async () => {
            const success = await registerBiometrics();
            if (success) {
              setShowLockMethod(false);
              setSecurityEnabled(true);
              showToast(lang === 'el' ? "Η ασφάλεια συσκευής ενεργοποιήθηκε" : "Device Security Enabled", "success");
            } else {
              showToast(t.bio_not_supported, "error");
            }
          }}
          onSelectPin={() => {
            setShowLockMethod(false);
            setShowPinSetup(true);
          }}
        />
      )}

      {/* Pin Setup Modal */}
      {showPinSetup && (
        <PinSetupModal
          t={t}
          onClose={() => setShowPinSetup(false)}
          onSave={async (pin) => {
            safeStorage.set('tutor:lock_type', 'pin');
            const hash = await hashPin(pin);
            safeStorage.set('tutor:pin_hash', hash);
            safeStorage.set('tutor:pin_len', String(pin.length));
            safeStorage.remove('tutor:pin');
            setShowPinSetup(false);
            setAppLocked(false);
            setSecurityEnabled(true);
            showToast(t.pin_saved, "success");
          }}
        />
      )}

      {/* Verify to Disable Modal */}
      {showVerifyToDisable && (
        <LockScreen
          t={t}
          isVerifyMode={true}
          onUnlock={() => {
            safeStorage.remove('tutor:lock_type');
            safeStorage.remove('tutor:pin');
            safeStorage.remove('tutor:pin_hash');
            safeStorage.remove('tutor:pin_len');
            safeStorage.remove('tutor:bio_id');
            setAppLocked(false);
            setSecurityEnabled(false);
            setShowVerifyToDisable(false);
            showToast(lang === 'el' ? "Η ασφάλεια απενεργοποιήθηκε" : "Security disabled", "success");
          }}
          onCancel={() => setShowVerifyToDisable(false)}
        />
      )}

      {/* Release Notes Modal - shown on first open after update */}
      {showReleaseNotes && (
        <div className="overlay" onClick={() => { safeStorage.set('tutor:lastSeenVersion', APP_VERSION); setShowReleaseNotes(false); haptic('light'); }}>
          <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '440px', width: '95%' }}>
            <div className="modal-header-styled">
              <div className="modal-title-group">
                <div className="modal-icon-badge">
                  <span>🚀</span>
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>{t.version_2_0_1}</h3>
                  <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                    Tutorio v{APP_VERSION}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => { safeStorage.set('tutor:lastSeenVersion', APP_VERSION); setShowReleaseNotes(false); haptic('light'); }}
                aria-label="Close"
              >✕</button>
            </div>
            <div className="modal-body-scrollable" style={{ padding: '20px 24px' }}>
              <ul style={{ margin: 0, paddingLeft: '20px', lineHeight: 1.8, color: 'var(--text-muted)', fontSize: '0.92rem' }}>
                {(t.changelog_2_0_1 || []).map((point, i) => (
                  <li key={i} style={{ marginBottom: '8px' }}>{point}</li>
                ))}
              </ul>
            </div>
            <div className="modal-footer-styled">
              <button
                type="button"
                className="btn-primary"
                style={{ width: '100%', padding: '12px' }}
                onClick={() => { safeStorage.set('tutor:lastSeenVersion', APP_VERSION); setShowReleaseNotes(false); haptic('light'); }}
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notifications */}
      <div className="toast-container">
        {toasts.map(toast => (
          <div key={toast.id} className={`toast ${toast.type} ${toast.hiding ? 'hiding' : ''}`}>
            <span>{toast.type === 'success' ? '✅' : '⚠️'}</span>
            <span>{toast.message}</span>
          </div>
        ))}
      </div>

      {/* Custom Confirmation Modal */}
      {confirmData && (
        <div className="confirm-modal-overlay">
          <div className="confirm-modal">
            <h3>{lang === 'el' ? "Επιβεβαίωση" : "Confirm"}</h3>
            <p>{confirmData.message}</p>
            <div className="confirm-modal-actions">
              <button className="btn-secondary" onClick={() => setConfirmData(null)}>{t.cancel}</button>
              <button className="btn-danger" onClick={() => { confirmData.onConfirm(); setConfirmData(null); }}>{t.delete}</button>
            </div>
          </div>
        </div>
      )}

      {exportPending && (
        <div className="overlay" onClick={() => setExportPending(null)}>
          <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '440px', width: '95%' }}>
            <div className="modal-header-styled">
              <div className="modal-title-group">
                <div className="modal-icon-badge">
                  <PdfIcon size={20} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>{t.select_pdf_lang}</h3>
                  <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                    {t.select_pdf_lang_desc}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setExportPending(null)}
                aria-label={t.cancel}
              >✕</button>
            </div>
            <div className="modal-body-scrollable" style={{ padding: '20px' }}>
              <div className="pdf-choice-grid">
                <div
                  className="pdf-choice-card"
                  onClick={() => { haptic('medium'); finalizeExport('el'); }}
                >
                  <span className="flag-badge">🇬🇷</span>
                  <span className="title">{t.greek_lang || "Ελληνικά (EL)"}</span>
                  <span className="desc">{t.greek_lang_desc || "Ελληνική μορφή και σύμβολα"}</span>
                </div>
                <div
                  className="pdf-choice-card"
                  onClick={() => { haptic('medium'); finalizeExport('en'); }}
                >
                  <span className="flag-badge">🇬🇧</span>
                  <span className="title">{t.english_lang || "English (EN)"}</span>
                  <span className="desc">{t.english_lang_desc || "English format and layout"}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Hidden Print Template */}
      <div className="print-template-container">
        {printData && (
          <div ref={printRef} style={{ width: '190mm', padding: '10mm', background: 'white', color: 'black', fontFamily: "'Outfit', 'Helvetica', 'Arial', sans-serif" }}>
            <div className="print-header" style={{ marginBottom: '20px', borderBottom: '2px solid #3182ce', paddingBottom: '15px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <h1 style={{ color: '#3182ce', marginBottom: '5px', fontSize: '24pt', fontWeight: '800' }}>{translations[pdfLang].schedule}</h1>
                <h2 style={{ fontSize: '1.4rem', margin: '5px 0', color: '#2d3748' }}>{printData.firstName} {printData.lastName}</h2>
                <p style={{ color: '#4a5568', margin: 0, fontSize: '10pt' }}>{translations[pdfLang].address}: {printData.address || '-'}</p>
              </div>
              <div style={{ textAlign: 'right' }}>
                <img src="/tutorio-final-icon.png" alt="Logo" style={{ width: '50px', height: '50px', marginBottom: '8px', objectFit: 'contain' }} />
                <p style={{ margin: 0, fontSize: '10pt', fontWeight: '600', color: '#2d3748' }}>{translations[pdfLang].teacher}:</p>
                <p style={{ margin: 0, fontSize: '11pt', color: '#3182ce', fontWeight: '700' }}>{user?.displayName || 'Tutor'}</p>
              </div>
            </div>

            {(printData.subjects || []).map(sub => {
              const r = sub.rate !== undefined ? sub.rate : printData.rate
              return (
                <div key={sub.id} className="print-subject" style={{ marginBottom: '30px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', borderBottom: '1px solid #e2e8f0', paddingBottom: '4px' }}>
                    <h3 style={{ fontSize: '1.2rem', margin: 0 }}>{sub.name} ({sub.grade})</h3>
                    <span style={{ color: '#4a5568' }}>{currency(r)} / h</span>
                  </div>
                  <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: '10px' }}>
                    <thead>
                      <tr style={{ background: '#f7fafc' }}>
                        <th style={{ textAlign: 'left', padding: '8px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].day}</th>
                        <th style={{ textAlign: 'left', padding: '8px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].hours}</th>
                        <th style={{ textAlign: 'right', padding: '8px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].hrs}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(sub.schedule || []).map(item => (
                        <tr key={item.id}>
                          <td style={{ padding: '8px', border: '1px solid #e2e8f0' }}>{(translations[pdfLang].days && translations[pdfLang].days[item.dayIndex]) || ''}</td>
                          <td style={{ padding: '8px', border: '1px solid #e2e8f0' }}>{item.from} - {item.to}</td>
                          <td style={{ textAlign: 'right', padding: '8px', border: '1px solid #e2e8f0' }}>{calculateDuration(item.from, item.to).toFixed(1)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            })}

            {(() => {
              const { totalWeeklyHrs, totalWeeklyFee } = calculateStudentTotals(printData)
              return (
                <div style={{ marginTop: '20px', borderTop: '2px solid #e2e8f0', paddingTop: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '40px', marginBottom: '8px' }}>
                    <span style={{ fontWeight: 600 }}>{translations[pdfLang].weekly_total}</span>
                    <span>{(Number(totalWeeklyHrs) || 0).toFixed(1)} {translations[pdfLang].hrs}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '40px' }}>
                    <h2 style={{ color: '#3182ce', margin: 0 }}>{translations[pdfLang].weekly_fee}</h2>
                    <h2 style={{ color: '#3182ce', margin: 0 }}>{currency(totalWeeklyFee)}</h2>
                  </div>
                </div>
              )
            })()}

            <div style={{ marginTop: '40px', textAlign: 'center', color: '#a0aec0', fontSize: '0.8rem' }}>
              <p>{(translations[pdfLang] || translations.el).generated_by}</p>
            </div>
          </div>
        )}

        {reportData && (
          <div ref={reportRef} style={{ width: '190mm', padding: '10mm', background: 'white', color: 'black', fontFamily: "'Outfit', 'Helvetica', 'Arial', sans-serif" }}>
            <div className="print-header" style={{ marginBottom: '20px', borderBottom: '2px solid #3182ce', paddingBottom: '15px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <h1 style={{ color: '#3182ce', marginBottom: '5px', fontSize: '24pt', fontWeight: '800' }}>{translations[pdfLang].title}</h1>
                <h2 style={{ fontSize: '1.4rem', margin: '5px 0', color: '#2d3748' }}>{reportData.title}</h2>
                <div style={{ marginTop: '10px' }}>
                  <p style={{ margin: '2px 0', fontSize: '10pt' }}><strong>{translations[pdfLang].first_name} {translations[pdfLang].last_name}:</strong> {reportData.studentName}</p>
                  {reportData.studentAddress && <p style={{ margin: '2px 0', fontSize: '10pt' }}><strong>{translations[pdfLang].address}:</strong> {reportData.studentAddress}</p>}
                  <p style={{ margin: '2px 0', fontSize: '10pt' }}><strong>{translations[pdfLang].date}:</strong> {reportData.date ? new Date(reportData.date).toLocaleDateString() : '–'}</p>
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <img src="/tutorio-final-icon.png" alt="Logo" style={{ width: '50px', height: '50px', marginBottom: '8px', objectFit: 'contain' }} />
                <p style={{ margin: 0, fontSize: '10pt', fontWeight: '600', color: '#2d3748' }}>{translations[pdfLang].teacher}:</p>
                <p style={{ margin: 0, fontSize: '11pt', color: '#3182ce', fontWeight: '700' }}>{user?.displayName || 'Tutor'}</p>
              </div>
            </div>

            <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: '20px' }}>
              <thead>
                <tr style={{ background: '#f7fafc' }}>
                  <th style={{ textAlign: 'left', padding: '10px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].date}</th>
                  <th style={{ textAlign: 'left', padding: '10px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].subject_name}</th>
                  <th style={{ textAlign: 'left', padding: '10px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].hours}</th>
                  <th style={{ textAlign: 'right', padding: '10px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].total_fee}</th>
                </tr>
              </thead>
              <tbody>
                {(reportData.items || []).map((item, idx) => (
                  <tr key={idx}>
                    <td style={{ padding: '10px', border: '1px solid #e2e8f0' }}>{formatDate(item.date)}</td>
                    <td style={{ padding: '10px', border: '1px solid #e2e8f0' }}>{item.subjectName}</td>
                    <td style={{ padding: '10px', border: '1px solid #e2e8f0' }}>{item.from} - {item.to} ({(Number(item.duration) || 0).toFixed(1)}h)</td>
                    <td style={{ textAlign: 'right', padding: '10px', border: '1px solid #e2e8f0' }}>{item.status === 'cancelled' ? currency(0) : currency(item.charge)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr style={{ background: '#f8fafc' }}>
                  <th colSpan="3" style={{ textAlign: 'right', padding: '12px', border: '1px solid #e2e8f0' }}>{translations[pdfLang].total}</th>
                  <th style={{ textAlign: 'right', padding: '12px', border: '1px solid #e2e8f0' }}>{currency(reportData.amount)}</th>
                </tr>
              </tfoot>
            </table>

            <div style={{ marginTop: '40px', textAlign: 'center', color: '#a0aec0', fontSize: '0.8rem' }}>
              <p>{(translations[pdfLang] || translations.el).generated_by}</p>
            </div>
          </div>
        )}
      </div>

      {showTour && <ProductTour lang={lang} t={t} onClose={closeTour} />}
    </div>
  )
}

function AddStudentForm({ t, onAdd, onCancel, showToast }) {
  const [fName, setFName] = useState('');
  const [lName, setLName] = useState('');
  const [addr, setAddr] = useState('');

  function save() {
    if (!fName.trim() || !lName.trim()) {
      if (showToast) showToast(t.fill_fields_error, "error");
      return;
    }
    onAdd(fName.trim(), lName.trim(), addr.trim());
    setFName(''); setLName(''); setAddr('');
  }

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') save();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="form-group">
        <label className="input-label-styled">{t.first_name} *</label>
        <input
          autoFocus
          placeholder={t.first_name}
          value={fName}
          onChange={e => setFName(e.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>
      <div className="form-group">
        <label className="input-label-styled">{t.last_name} *</label>
        <input
          placeholder={t.last_name}
          value={lName}
          onChange={e => setLName(e.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>
      <div className="form-group">
        <label className="input-label-styled">{t.address}</label>
        <div style={{ position: 'relative' }}>
          <input
            placeholder={t.address}
            value={addr}
            onChange={e => setAddr(e.target.value)}
            onKeyDown={handleKeyDown}
            style={{ paddingLeft: '38px' }}
          />
          <span style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', opacity: 0.6, display: 'flex', alignItems: 'center' }}>
            <LocationPinIcon size={16} />
          </span>
        </div>
      </div>
      <div style={{ display: 'flex', gap: '12px', marginTop: '12px' }}>
        <button type="button" className="btn-secondary" style={{ flex: 1 }} onClick={onCancel}>{t.cancel}</button>
        <button type="button" className="btn-primary" style={{ flex: 1 }} onClick={save}>{t.save}</button>
      </div>
    </div>
  );
}

const StudentCard = React.memo(function StudentCard({ t, lang, student, allStudents, onUpdate, onRemove, onPrint, onGenerateReport, showToast, showConfirm }) {
  const [expanded, setExpanded] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [editFirstName, setEditFirstName] = useState(student.firstName)
  const [editLastName, setEditLastName] = useState(student.lastName)
  const [editAddress, setEditAddress] = useState(student.address)

  useEffect(() => {
    setEditFirstName(student.firstName || '')
    setEditLastName(student.lastName || '')
    setEditAddress(student.address || '')
  }, [student.firstName, student.lastName, student.address, showSettings])
  const [showAddSubject, setShowAddSubject] = useState(false)
  const [subName, setSubName] = useState(''); const [subGrade, setSubGrade] = useState('')
  const [subDay, setSubDay] = useState(0)
  const [subFrom, setSubFrom] = useState('16:00')
  const [subTo, setSubTo] = useState('17:00')

  const [selectedSubId, setSelectedSubId] = useState(() => (student.subjects && student.subjects[0]) ? student.subjects[0].id : '')

  useEffect(() => {
    if (!selectedSubId && student.subjects && student.subjects.length > 0) {
      setSelectedSubId(student.subjects[0].id);
    }
  }, [student.subjects, selectedSubId])
  const [exDate, setExDate] = useState('')
  const [exType, setExType] = useState('cancel') // 'cancel', 'change'
  const [exDuration, setExDuration] = useState('')
  const [exNewDate, setExNewDate] = useState('')
  const [exNewFrom, setExNewFrom] = useState('')
  const [exNewTo, setExNewTo] = useState('')
  const [exReason, setExReason] = useState('')
  const [showSettlement, setShowSettlement] = useState(false)
  const [showExceptionModal, setShowExceptionModal] = useState(false)

  function saveException() {
    if (!selectedSubId) {
      showToast(t.fill_fields_error, "error");
      return;
    }
    const sub = (student.subjects || []).find(s => s.id === selectedSubId)
    if (!sub) return

    if (exType === 'extra') {
      if (!exDate || !exNewFrom || !exNewTo) {
        showToast(t.fill_fields_error, "error");
        return;
      }
      if (timeToMin(exNewTo) <= timeToMin(exNewFrom)) {
        showToast(t.invalid_time_range, "error");
        return;
      }
      const dayIndex = getDayIndexFromDate(exDate);
      const conflict = getConflict({ dayIndex, from: exNewFrom, to: exNewTo }, allStudents);
      if (conflict) {
        showToast(`${t.conflict_msg} ${conflict}`, "error");
        return;
      }
      const newEx = {
        id: 'ex_' + Date.now() + Math.random().toString(36).slice(2, 7),
        date: exDate.trim(),
        type: 'extra',
        newDurationHrs: calculateDuration(exNewFrom, exNewTo),
        newDate: null,
        newFrom: exNewFrom,
        newTo: exNewTo,
        reason: exReason
      };
      const updatedSub = { ...sub, exceptions: [...(sub.exceptions || []), newEx] }
      onUpdate({ subjects: (student.subjects || []).map(s => s.id === updatedSub.id ? updatedSub : s) })
      setExDate(''); setExType('cancel'); setExNewFrom(''); setExNewTo(''); setExReason('')
      setShowExceptionModal(false)
      showToast(t.save_exception, "success")
      haptic('medium')
      return;
    }

    if (exType === 'reschedule') {
      if (!exDate || !exNewDate || !exNewFrom || !exNewTo) {
        showToast(t.fill_fields_error, "error");
        return;
      }
      if (timeToMin(exNewTo) <= timeToMin(exNewFrom)) {
        showToast(t.invalid_time_range, "error");
        return;
      }
      const newDayIndex = getDayIndexFromDate(exNewDate);
      const conflict = getConflict({ dayIndex: newDayIndex, from: exNewFrom, to: exNewTo }, allStudents);
      if (conflict) {
        showToast(`${t.conflict_msg} ${conflict}`, "error");
        return;
      }
    }

    if (exType === 'change') {
      if (exNewFrom && exNewTo && timeToMin(exNewTo) <= timeToMin(exNewFrom)) {
        showToast(t.invalid_time_range, "error");
        return;
      }
      if (exDuration && Number(exDuration) <= 0) {
        showToast(t.invalid_time_range, "error");
        return;
      }
    }

    if (!exDate) {
      showToast(t.fill_fields_error, "error");
      return;
    }
    haptic('medium')
    const dates = exDate.split(',').map(d => d.trim()).filter(d => Boolean(d))

    const newExceptions = dates.map(date => {
      let duration = 0;
      if (exType === 'change') {
        duration = (exNewFrom && exNewTo) ? calculateDuration(exNewFrom, exNewTo) : (Number(exDuration) || 0);
      } else if (exType === 'reschedule') {
        duration = calculateDuration(exNewFrom, exNewTo);
      }

      return {
        id: 'ex_' + Date.now() + Math.random().toString(36).slice(2, 7),
        date: date,
        type: exType,
        newDurationHrs: duration,
        newDate: exType === 'reschedule' ? exNewDate : null,
        newFrom: (exType === 'reschedule' || exType === 'change') ? exNewFrom : null,
        newTo: (exType === 'reschedule' || exType === 'change') ? exNewTo : null,
        reason: exReason
      }
    })

    const updatedSub = { ...sub, exceptions: [...(sub.exceptions || []), ...newExceptions] }
    onUpdate({ subjects: (student.subjects || []).map(s => s.id === updatedSub.id ? updatedSub : s) })

    setExDate('')
    setExType('cancel')
    setExDuration('')
    setExNewDate('')
    setExNewFrom('')
    setExNewTo('')
    setExReason('')
    setShowExceptionModal(false)
    showToast(t.save_exception, "success")
  }

  const { totalWeeklyHrs, totalWeeklyFee, totalOwed } = useMemo(() => {
    let hrs = 0, fee = 0
    ;(student.subjects || []).forEach(sub => {
      const subHrs = (sub.schedule || []).reduce((s, i) => s + calculateDuration(i.from, i.to), 0)
      const subRate = sub.rate !== undefined ? sub.rate : (student.rate || 0)
      hrs += subHrs
      fee += subHrs * subRate
    })
    return {
      totalWeeklyHrs: hrs,
      totalWeeklyFee: fee,
      totalOwed: calculateOwed(student)
    }
  }, [student])

  const [showHistory, setShowHistory] = useState(false)

  const [subRate, setSubRate] = useState(student.rate || 0)

  useEffect(() => {
    setSubRate(student.rate || 0)
  }, [student.rate])

  function addSubject() {
    if (!subName.trim()) {
      showToast(t.fill_fields_error, "error");
      return;
    }
    if (timeToMin(subTo) <= timeToMin(subFrom)) {
      showToast(t.invalid_time_range, "error");
      return;
    }
    const newSlot = { id: 'slot_' + Date.now() + Math.random().toString(36).slice(2, 7), dayIndex: subDay, from: subFrom, to: subTo }

    // Check conflict for the first slot
    const conflict = getConflict(newSlot, allStudents)
    if (conflict) {
      showToast(`${t.conflict_msg}: ${conflict}`, "error")
      return
    }

    const newSub = {
      id: 'sub_' + Date.now(),
      name: subName.trim(),
      grade: subGrade.trim(),
      rate: Number(subRate) >= 0 ? Number(subRate) : (student.rate || 0),
      schedule: [newSlot],
      createdAt: new Date().toISOString()
    }
    onUpdate({ subjects: [...(student.subjects || []), newSub] })
    setSubName(''); setSubGrade(''); setSubRate(student.rate || 0); setSubDay(0); setSubFrom('16:00'); setSubTo('17:00'); setShowAddSubject(false)
  }

  function saveSettings() {
    if (!editFirstName.trim() || !editLastName.trim()) {
      showToast(t.fill_fields_error, "error");
      return;
    }
    onUpdate({ firstName: editFirstName.trim(), lastName: editLastName.trim(), address: editAddress ? editAddress.trim() : '' })
    setShowSettings(false)
  }

  return (
    <>
      <article className={`card ${expanded ? 'expanded' : ''}`} style={{ borderLeft: `4px solid ${(student.subjects || []).length > 0 ? 'var(--primary)' : 'var(--text-muted)'}` }}>
        <div
          className="card-header"
          style={{ cursor: 'pointer', marginBottom: (expanded || showSettings) ? '20px' : '0' }}
          onClick={() => { haptic('light'); setExpanded(!expanded); }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center', gap: '12px' }}>
            <div style={{ flex: '1 1 auto', minWidth: 0 }}>
              <h3 style={{ margin: 0, fontSize: '1.4rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{student.firstName} {student.lastName}</h3>
              <div className="address" style={{ marginTop: '4px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                <LocationPinIcon size={14} />
                <span>{student.address || '-'}</span>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }} onClick={e => e.stopPropagation()}>
              {totalOwed > 0 ? (
                <button
                  type="button"
                  className="btn-settle-pill"
                  onClick={() => { haptic('medium'); setShowSettlement(true); }}
                  title={t.settle_debt}
                >
                  <MoneyIcon size={15} />
                  <span>{currency(totalOwed)}</span>
                </button>
              ) : (
                <span className="btn-settle-pill settled" title={t.remaining_debt}>
                  {currency(0)}
                </span>
              )}
              <div
                className="card-chevron"
                onClick={() => { haptic('light'); setExpanded(!expanded); }}
                title={expanded ? (t.collapse || "Σύμπτυξη") : (t.expand || "Ανάπτυξη")}
                style={{ cursor: 'pointer' }}
              >
                <ChevronDownIcon size={18} />
              </div>
            </div>
          </div>

          <div className="card-actions" onClick={e => e.stopPropagation()}>
            <button
              type="button"
              className="card-action-btn"
              onClick={() => {
                haptic('light');
                if (!selectedSubId && (student.subjects || []).length > 0) {
                  setSelectedSubId(student.subjects[0].id);
                }
                setShowExceptionModal(true);
              }}
              title={t.adjust_schedule}
              aria-label={t.adjust_schedule}
            >
              <CalendarIcon size={16} />
              <span>{t.adjust_schedule}</span>
            </button>

            {totalOwed > 0 && (
              <button
                type="button"
                className="card-action-btn primary-action"
                onClick={() => { haptic('medium'); setShowSettlement(true); }}
                title={t.settle_debt}
                aria-label={t.settle_debt}
              >
                <MoneyIcon size={16} />
                <span>{t.settle || "Εξόφληση"}</span>
              </button>
            )}

            <button
              type="button"
              className="card-action-btn"
              onClick={() => {
                haptic('light');
                const unpaid = getLessonHistory(student).filter(i => i.status === 'completed' && !i.paid);
                if (unpaid.length === 0) { showToast(t.no_unpaid_debt || t.no_lessons, "warning"); return; }
                onGenerateReport(student, unpaid, t.debt_report);
                showToast(t.export_pdf);
              }}
              title={t.debt_report}
              aria-label={t.debt_report}
            >
              <PdfIcon size={16} />
              <span>{t.debt_report}</span>
            </button>

            <button
              type="button"
              className="card-action-btn"
              onClick={() => { haptic('light'); onPrint(student); }}
              title={t.schedule}
              aria-label={t.schedule}
            >
              <PrintIcon size={16} />
              <span>{t.schedule}</span>
            </button>

            <button
              type="button"
              className="card-action-btn"
              onClick={() => { haptic('light'); setShowHistory(true); }}
              title={t.history}
              aria-label={t.history}
            >
              <HistoryIcon size={16} />
              <span>{t.history}</span>
            </button>

            <button
              type="button"
              className={`card-action-btn ${showSettings ? "active" : ""}`}
              onClick={() => { haptic('light'); setShowSettings(!showSettings); }}
              title={t.settings}
              aria-label={t.settings}
            >
              <SettingsIcon size={16} />
              <span>{t.settings}</span>
            </button>
          </div>

          {!expanded && !showSettings && (
            <div style={{ display: 'flex', gap: '12px', marginTop: '14px', alignItems: 'center', flexWrap: 'wrap', width: '100%' }}>
              <span className="badge badge-success" style={{ padding: '4px 10px' }}>
                {student.subjects.length} {t.lessons}
              </span>
              <div style={{ marginLeft: 'auto', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                {totalWeeklyHrs.toFixed(1)} {t.hrs} / {t.weekly_total.toLowerCase()}
              </div>
            </div>
          )}
        </div>

        {showSettings && (
          <section className="panel-box">
            <div className="panel-header-styled">
              <h4 className="panel-header-title">
                <SettingsIcon size={18} />
                <span>{t.edit_student_details || t.edit_student}</span>
              </h4>
              <button
                type="button"
                className="modal-close-btn"
                style={{ width: '30px', height: '30px', fontSize: '0.85rem' }}
                onClick={() => setShowSettings(false)}
                aria-label={t.cancel}
              >✕</button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 140px' }}>
                  <label className="input-label-styled">{t.first_name} *</label>
                  <input
                    placeholder={t.first_name}
                    value={editFirstName}
                    onChange={e => setEditFirstName(e.target.value)}
                  />
                </div>
                <div style={{ flex: '1 1 140px' }}>
                  <label className="input-label-styled">{t.last_name} *</label>
                  <input
                    placeholder={t.last_name}
                    value={editLastName}
                    onChange={e => setEditLastName(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label className="input-label-styled">{t.address}</label>
                <div style={{ position: 'relative' }}>
                  <input
                    placeholder={t.address}
                    value={editAddress}
                    onChange={e => setEditAddress(e.target.value)}
                    style={{ paddingLeft: '38px' }}
                  />
                  <span style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', opacity: 0.6, display: 'flex', alignItems: 'center' }}>
                    <LocationPinIcon size={16} />
                  </span>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '6px' }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setShowSettings(false)}
                  style={{ padding: '8px 18px' }}
                >
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={saveSettings}
                  style={{ padding: '8px 22px' }}
                >
                  {t.save}
                </button>
              </div>

              {/* Danger Zone */}
              <div className="danger-zone-box">
                <div style={{ fontSize: '0.8rem', color: 'var(--danger)', opacity: 0.9 }}>
                  ⚠️ {t.delete_student_warning || "Οριστική διαγραφή μαθητή"}
                </div>
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() => showConfirm(t.confirm_delete_student, onRemove)}
                  style={{ padding: '7px 14px', fontSize: '0.8rem', whiteSpace: 'nowrap' }}
                >
                  {t.delete}
                </button>
              </div>
            </div>
          </section>
        )}

        {expanded && (
          <section className="card-body" style={{ marginTop: '20px' }}>
            {student.subjects.map(sub => (
              <SubjectBlock
                key={sub.id}
                t={t}
                lang={lang}
                sub={sub}
                student={student}
                allStudents={allStudents}
                onUpdateSub={(updatedSub) => {
                  onUpdate({ subjects: student.subjects.map(s => s.id === sub.id ? updatedSub : s) })
                }}
                onRemoveSub={() => {
                  onUpdate({ subjects: student.subjects.filter(s => s.id !== sub.id) })
                }}
                onUpdateStudent={onUpdate}
                onGenerateReport={onGenerateReport}
                showToast={showToast}
                showConfirm={showConfirm}
              />
            ))}

            {showAddSubject ? (
              <div className="panel-box" style={{ marginBottom: '16px', marginTop: '8px' }}>
                <div className="panel-header-styled">
                  <h4 className="panel-header-title">
                    <span style={{ fontSize: '1.2rem' }}>📚</span>
                    <span>{t.add_subject_title || t.add_lesson}</span>
                  </h4>
                  <button
                    type="button"
                    className="modal-close-btn"
                    style={{ width: '30px', height: '30px', fontSize: '0.85rem' }}
                    onClick={() => setShowAddSubject(false)}
                    aria-label={t.cancel}
                  >✕</button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                    <div style={{ flex: '1 1 140px' }}>
                      <label className="input-label-styled">{t.subject_name} *</label>
                      <input
                        placeholder={t.subject_name}
                        value={subName}
                        onChange={e => setSubName(e.target.value)}
                      />
                    </div>
                    <div style={{ flex: '1 1 100px' }}>
                      <label className="input-label-styled">{t.grade_level}</label>
                      <input
                        placeholder={t.grade_level}
                        value={subGrade}
                        onChange={e => setSubGrade(e.target.value)}
                      />
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-end', flexWrap: 'wrap' }}>
                    <div style={{ flex: '1 1 120px' }}>
                      <label className="input-label-styled">{t.day}</label>
                      <select value={subDay} onChange={e => setSubDay(Number(e.target.value))} style={{ width: '100%' }}>
                        {t.days.map((d, i) => <option key={i} value={i}>{d}</option>)}
                      </select>
                    </div>
                    <div style={{ flex: '1 1 100px' }}>
                      <label className="input-label-styled">{t.rate} (€/h)</label>
                      <input
                        type="number"
                        value={subRate}
                        onChange={e => setSubRate(e.target.value)}
                        style={{ width: '100%' }}
                      />
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-end', flexWrap: 'wrap' }}>
                    <div style={{ flex: '1 1 120px' }}><TimePicker label={t.from} value={subFrom} onChange={setSubFrom} /></div>
                    <div style={{ flex: '1 1 120px' }}><TimePicker label={t.to} value={subTo} onChange={setSubTo} /></div>
                  </div>

                  <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '4px' }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setShowAddSubject(false)}
                      style={{ padding: '8px 18px' }}
                    >
                      {t.cancel}
                    </button>
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={addSubject}
                      style={{ padding: '8px 22px' }}
                    >
                      {t.save}
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn-primary"
                style={{ width: '100%', justifyContent: 'center', marginTop: '12px' }}
                onClick={() => setShowAddSubject(true)}
              >
                + {t.add_lesson}
              </button>
            )}

            <div className="totals" style={{ marginTop: '24px' }}>
              <span>{t.weekly_total}</span>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>{totalWeeklyHrs.toFixed(1)} {t.hrs}</div>
                <div className="fee">{currency(totalWeeklyFee)}</div>
              </div>
            </div>
          </section>
        )}
      </article>

      {showExceptionModal && (
        <div className="overlay" onClick={() => setShowExceptionModal(false)}>
          <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '520px', width: '95%' }}>
            
            {/* Header */}
            <div className="modal-header-styled">
              <div className="modal-title-group">
                <div className="modal-icon-badge">
                  <CalendarIcon size={20} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>{t.adjust_schedule}</h3>
                  <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                    {student.firstName} {student.lastName}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowExceptionModal(false)}
                aria-label={t.cancel}
              >✕</button>
            </div>

            {/* Scrollable Body */}
            <div className="modal-body-scrollable">
              
              {/* Select Subject */}
              <div className="form-group">
                <label style={{ fontSize: '0.82rem', fontWeight: '600', color: 'var(--text-muted)', marginBottom: '6px' }}>{t.select_subject}</label>
                <select
                  value={selectedSubId}
                  onChange={e => setSelectedSubId(e.target.value)}
                  style={{ width: '100%', padding: '12px 14px', borderRadius: 'var(--radius)', background: 'var(--bg)', border: '1px solid var(--border)' }}
                >
                  <option value="" disabled>-</option>
                  {(student.subjects || []).map(s => <option key={s.id} value={s.id}>{s.name} ({s.grade})</option>)}
                </select>
              </div>

              {/* Action Type Chips */}
              <div className="form-group">
                <label style={{ fontSize: '0.82rem', fontWeight: '600', color: 'var(--text-muted)', marginBottom: '8px' }}>
                  {lang === 'el' ? 'Είδος Αλλαγής' : 'Change Type'}
                </label>
                <div className="action-chip-grid">
                  <div
                    className={`action-chip ${exType === 'cancel' ? 'active danger' : ''}`}
                    onClick={() => { haptic('light'); setExType('cancel'); }}
                  >
                    <span style={{ fontSize: '1.25rem' }}>🚫</span>
                    <span>{t.mark_cancelled}</span>
                  </div>
                  <div
                    className={`action-chip ${exType === 'change' ? 'active warning' : ''}`}
                    onClick={() => { haptic('light'); setExType('change'); }}
                  >
                    <span style={{ fontSize: '1.25rem' }}>⏱️</span>
                    <span>{t.change_duration}</span>
                  </div>
                  <div
                    className={`action-chip ${exType === 'extra' ? 'active success' : ''}`}
                    onClick={() => {
                      haptic('light');
                      setExType('extra');
                      const sub = (student.subjects || []).find(s => s.id === selectedSubId);
                      if (sub && sub.schedule && sub.schedule[0]) {
                        setExNewFrom(sub.schedule[0].from);
                        setExNewTo(sub.schedule[0].to);
                      }
                    }}
                  >
                    <span style={{ fontSize: '1.25rem' }}>➕</span>
                    <span>{t.extra_lesson}</span>
                  </div>
                  {exDate && !exDate.includes(',') && (
                    <div
                      className={`action-chip ${exType === 'reschedule' ? 'active purple' : ''}`}
                      onClick={() => {
                        haptic('light');
                        setExType('reschedule');
                        const sub = (student.subjects || []).find(s => s.id === selectedSubId);
                        if (sub && sub.schedule && sub.schedule[0]) {
                          setExNewFrom(sub.schedule[0].from);
                          setExNewTo(sub.schedule[0].to);
                        }
                        setExNewDate(exDate);
                      }}
                    >
                      <span style={{ fontSize: '1.25rem' }}>🔄</span>
                      <span>{t.reschedule}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Date Selection */}
              <div className="form-group">
                <label style={{ fontSize: '0.82rem', fontWeight: '600', color: 'var(--text-muted)', marginBottom: '6px' }}>
                  {exType === 'extra' ? (lang === 'el' ? 'Ημερομηνία Έκτακτου Μαθήματος' : 'Extra Lesson Date') : t.select_date}
                </label>
                {exType === 'extra' ? (
                  <input
                    type="date"
                    value={exDate}
                    onChange={e => setExDate(e.target.value)}
                    style={{ width: '100%', padding: '12px 14px', background: 'var(--bg)', borderRadius: 'var(--radius)', border: '1px solid var(--border)' }}
                  />
                ) : (
                  <MultiDatePicker value={exDate} onChange={setExDate} t={t} />
                )}
              </div>

              {/* Conditional Panels */}
              {exType === 'reschedule' && (
                <div className="modal-section-card">
                  <div className="form-group">
                    <label style={{ fontSize: '0.82rem', fontWeight: '600', color: 'var(--text-muted)' }}>{t.new_date}</label>
                    <input type="date" value={exNewDate} onChange={e => setExNewDate(e.target.value)} style={{ width: '100%', padding: '12px 14px', background: 'var(--bg)', borderRadius: 'var(--radius)', border: '1px solid var(--border)' }} />
                  </div>
                  <div style={{ display: 'flex', gap: '12px' }}>
                    <div style={{ flex: 1 }}><TimePicker label={t.from} value={exNewFrom} onChange={setExNewFrom} /></div>
                    <div style={{ flex: 1 }}><TimePicker label={t.to} value={exNewTo} onChange={setExNewTo} /></div>
                  </div>
                </div>
              )}

              {exType === 'change' && (
                <div className="modal-section-card">
                  <div className="form-group">
                    <label style={{ fontSize: '0.82rem', fontWeight: '600', color: 'var(--text-muted)' }}>{t.new_duration} ({t.hrs})</label>
                    <input type="number" step="0.5" placeholder="e.g. 1.5" value={exDuration} onChange={e => setExDuration(e.target.value)} style={{ width: '100%', padding: '12px 14px', background: 'var(--bg)', borderRadius: 'var(--radius)', border: '1px solid var(--border)' }} />
                  </div>
                  <div style={{ display: 'flex', gap: '12px' }}>
                    <div style={{ flex: 1 }}><TimePicker label={t.from} value={exNewFrom} onChange={setExNewFrom} /></div>
                    <div style={{ flex: 1 }}><TimePicker label={t.to} value={exNewTo} onChange={setExNewTo} /></div>
                  </div>
                </div>
              )}

              {exType === 'extra' && (
                <div className="modal-section-card">
                  <div style={{ display: 'flex', gap: '12px' }}>
                    <div style={{ flex: 1 }}><TimePicker label={t.from} value={exNewFrom} onChange={setExNewFrom} /></div>
                    <div style={{ flex: 1 }}><TimePicker label={t.to} value={exNewTo} onChange={setExNewTo} /></div>
                  </div>
                </div>
              )}

              {/* Optional Reason */}
              <div className="form-group">
                <label style={{ fontSize: '0.82rem', fontWeight: '600', color: 'var(--text-muted)', marginBottom: '6px' }}>{t.reason_optional}</label>
                <input
                  type="text"
                  placeholder={lang === 'el' ? 'π.χ. Ασθένεια, αργία, μεταφορά...' : 'e.g. Sick leave, holiday...'}
                  value={exReason}
                  onChange={e => setExReason(e.target.value)}
                  style={{ width: '100%', padding: '12px 14px', background: 'var(--bg)', borderRadius: 'var(--radius)', border: '1px solid var(--border)' }}
                />
              </div>

            </div>

            {/* Footer */}
            <div className="modal-footer-styled">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowExceptionModal(false)}
                style={{ padding: '12px 20px', borderRadius: '14px' }}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={saveException}
                style={{ padding: '12px 28px', borderRadius: '14px', display: 'inline-flex', alignItems: 'center', gap: '8px' }}
              >
                <span>✓</span>
                <span>{t.save}</span>
              </button>
            </div>

          </div>
        </div>
      )}
      {showHistory && (
        <HistoryModal
          t={t}
          student={student}
          onClose={() => setShowHistory(false)}
          onUpdate={onUpdate}
        />
      )}
      {showSettlement && (
        <SettlementModal
          t={t}
          lang={lang}
          student={student}
          onClose={() => setShowSettlement(false)}
          onUpdate={onUpdate}
          onGenerateReport={onGenerateReport}
          showConfirm={showConfirm}
          showToast={showToast}
        />
      )}
    </>
  )
})

const SubjectBlock = React.memo(function SubjectBlock({ t, lang, sub, student, allStudents, onUpdateSub, onRemoveSub, onUpdateStudent, onGenerateReport, showToast, showConfirm }) {
  const [showSubSettings, setShowSubSettings] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const subOwed = useMemo(() => calculateOwed(student, sub.id), [student, sub.id])
  const [editName, setEditName] = useState(sub.name || '')
  const [editGrade, setEditGrade] = useState(sub.grade || '')
  const [editRate, setEditRate] = useState(sub.rate !== undefined ? sub.rate : student.rate)
  const [localSchedule, setLocalSchedule] = useState(sub.schedule || [])
  const [showQuickAdd, setShowQuickAdd] = useState(false)
  const [quickDay, setQuickDay] = useState(0)
  const [quickFrom, setQuickFrom] = useState('16:00')
  const [quickTo, setQuickTo] = useState('17:00')

  useEffect(() => {
    if (!showSubSettings) {
      setEditName(sub.name || '')
      setEditGrade(sub.grade || '')
      setEditRate(sub.rate !== undefined ? sub.rate : student.rate)
      setLocalSchedule(sub.schedule || [])
    }
  }, [sub, showSubSettings, student.rate])

  function saveSubSettings() {
    if (!(editName || '').trim()) {
      showToast(t.fill_fields_error, "error");
      return;
    }
    // Duplicate day check
    const days = (localSchedule || []).map(s => s.dayIndex);
    if (new Set(days).size !== days.length) {
      showToast(t.duplicate_day_msg, "error");
      return;
    }

    for (const item of (localSchedule || [])) {
      if (timeToMin(item.to) <= timeToMin(item.from)) {
        showToast(t.invalid_time_range, "error");
        return;
      }
      const conflict = getConflict(item, allStudents)
      if (conflict) {
        showToast(`${t.conflict_msg}: ${conflict}`, "error")
        return
      }
    }
    onUpdateSub({ ...sub, name: (editName || '').trim(), grade: (editGrade || '').trim(), rate: Math.max(0, Number(editRate) || 0), schedule: localSchedule })
    setShowSubSettings(false)
  }

  function quickSave() {
    if (timeToMin(quickTo) <= timeToMin(quickFrom)) {
      showToast(t.invalid_time_range, "error");
      return;
    }
    const newSlot = { id: 'slot_' + Date.now() + Math.random().toString(36).slice(2, 7), dayIndex: quickDay, from: quickFrom, to: quickTo }
    if ((sub.schedule || []).some(s => s.dayIndex === quickDay)) {
      showToast(t.duplicate_day_msg, "error");
      return;
    }
    const conflict = getConflict(newSlot, allStudents)
    if (conflict) {
      showToast(`${t.conflict_msg}: ${conflict}`, "error")
      return
    }
    onUpdateSub({ ...sub, schedule: [...(sub.schedule || []), newSlot] })
    setShowQuickAdd(false)
  }

  return (
    <div className="subject-block" style={{ marginBottom: '24px', padding: '16px', background: 'rgba(255,255,255,0.03)', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-light)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', marginBottom: '16px', alignItems: 'flex-start' }}>
        <div style={{ flex: 1 }}>
          <h4 style={{ margin: 0, color: 'var(--primary)', wordBreak: 'break-word', lineHeight: '1.3' }}>
            {sub.name} <small className="muted" style={{ fontWeight: '400', display: 'block', marginTop: '4px' }}>{sub.grade}</small>
          </h4>
          <div style={{ marginTop: '8px', fontSize: '0.85rem', fontWeight: '700' }}>
            <span style={{ color: subOwed > 0 ? 'var(--danger)' : 'var(--success)' }}>{currency(subOwed)}</span>
            <span className="muted" style={{ opacity: 0.6, marginLeft: '6px' }}>{t.owed_amount}</span>
          </div>
        </div>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
          <button
            className="subject-action-btn"
            onClick={() => {
              haptic('light');
              const unpaid = getLessonHistory(student, sub.id).filter(i => i.status === 'completed' && !i.paid);
              if (unpaid.length === 0) { showToast(t.no_unpaid_debt || t.no_lessons, "warning"); return; }
              onGenerateReport(student, unpaid, `${t.debt_report}: ${sub.name}`);
              showToast(t.export_pdf);
            }}
            title={t.debt_report}
            aria-label={t.debt_report}
          >
            <PdfIcon size={16} />
          </button>
          <button
            className="subject-action-btn"
            onClick={() => { haptic('light'); setShowHistory(true); }}
            title={t.history}
            aria-label={t.history}
          >
            <HistoryIcon size={16} />
          </button>
          <button
            className={`subject-action-btn ${showSubSettings ? 'active' : ''}`}
            onClick={() => { haptic('light'); setShowSubSettings(!showSubSettings); }}
            title={t.settings}
            aria-label={t.settings}
          >
            <SettingsIcon size={16} />
          </button>
        </div>
      </div>

      {showSubSettings ? (
        <div className="panel-box" style={{ marginBottom: '20px' }}>
          <div className="panel-header-styled">
            <h4 className="panel-header-title">
              <SettingsIcon size={18} />
              <span>{t.edit_subject || "Επεξεργασία Μαθήματος"}</span>
            </h4>
            <button
              type="button"
              className="modal-close-btn"
              style={{ width: '30px', height: '30px', fontSize: '0.85rem' }}
              onClick={() => setShowSubSettings(false)}
              aria-label={t.cancel}
            >✕</button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 140px' }}>
                <label className="input-label-styled">{t.subject_name} *</label>
                <input
                  placeholder={t.subject_name}
                  value={editName}
                  onChange={e => setEditName(e.target.value)}
                />
              </div>
              <div style={{ flex: '1 1 100px' }}>
                <label className="input-label-styled">{t.grade_level}</label>
                <input
                  placeholder={t.grade_level}
                  value={editGrade}
                  onChange={e => setEditGrade(e.target.value)}
                />
              </div>
              <div style={{ flex: '1 1 100px' }}>
                <label className="input-label-styled">{t.rate} (€/h)</label>
                <div style={{ position: 'relative' }}>
                  <input
                    type="number"
                    style={{ width: '100%', paddingRight: '35px' }}
                    value={editRate}
                    onChange={e => setEditRate(e.target.value)}
                    placeholder={t.rate}
                  />
                  <span style={{ position: 'absolute', right: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', fontSize: '0.8rem' }}>€</span>
                </div>
              </div>
            </div>

            <div style={{ borderTop: '1px solid var(--border-light)', paddingTop: '14px', marginTop: '4px' }}>
              <div className="panel-section-title" style={{ marginBottom: '10px' }}>{t.schedule}</div>
              <ScheduleEditor
                t={t}
                schedule={localSchedule}
                studentId={student.id}
                subjectId={sub.id}
                allStudents={allStudents}
                onUpdate={setLocalSchedule}
                readOnly={false}
              />
            </div>

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '6px' }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowSubSettings(false)}
                style={{ padding: '8px 18px' }}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={saveSubSettings}
                style={{ padding: '8px 22px' }}
              >
                {t.save}
              </button>
            </div>

            {/* Danger Zone */}
            <div className="danger-zone-box">
              <div style={{ fontSize: '0.8rem', color: 'var(--danger)', opacity: 0.9 }}>
                ⚠️ {t.delete_subject_warning || "Διαγραφή μαθήματος"}
              </div>
              <button
                type="button"
                className="btn-danger"
                style={{ padding: '7px 14px', fontSize: '0.8rem', whiteSpace: 'nowrap' }}
                onClick={() => showConfirm(t.confirm_delete_subject, onRemoveSub)}
              >
                {t.delete}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <ScheduleEditor
          t={t}
          schedule={sub.schedule}
          studentId={student.id}
          subjectId={sub.id}
          allStudents={allStudents}
          onUpdate={() => { }}
          readOnly={true}
        />
      )}

      {showQuickAdd ? (
        <div className="panel-box" style={{ marginTop: '16px' }}>
          <div className="panel-header-styled">
            <h4 className="panel-header-title">
              <span>🕒</span>
              <span>{t.add_day || "Προσθήκη Ώρας / Ημέρας"}</span>
            </h4>
            <button
              type="button"
              className="modal-close-btn"
              style={{ width: '30px', height: '30px', fontSize: '0.85rem' }}
              onClick={() => setShowQuickAdd(false)}
              aria-label={t.cancel}
            >✕</button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 140px' }}>
                <label className="input-label-styled">{t.day}</label>
                <select value={quickDay} onChange={e => setQuickDay(Number(e.target.value))} style={{ width: '100%' }}>
                  {t.days.map((d, i) => <option key={i} value={i}>{d}</option>)}
                </select>
              </div>
              <div style={{ flex: '1 1 110px' }}><TimePicker label={t.from} value={quickFrom} onChange={setQuickFrom} /></div>
              <div style={{ flex: '1 1 110px' }}><TimePicker label={t.to} value={quickTo} onChange={setQuickTo} /></div>
            </div>

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '4px' }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowQuickAdd(false)}
                style={{ padding: '8px 18px' }}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={quickSave}
                style={{ padding: '8px 22px' }}
              >
                {t.save}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="muted"
          onClick={() => setShowQuickAdd(true)}
          style={{
            padding: '10px 16px',
            fontSize: '0.85rem',
            background: 'rgba(255,255,255,0.04)',
            border: '1px dashed var(--border-light)',
            borderRadius: 'var(--radius-md)',
            marginTop: '16px',
            width: '100%',
            justifyContent: 'center',
            cursor: 'pointer',
            transition: 'all 0.2s ease'
          }}
        >
          + {t.add_day}
        </button>
      )}

      {showHistory && (
        <HistoryModal
          t={t}
          lang={lang}
          student={student}
          subjectId={sub.id}
          onClose={() => setShowHistory(false)}
          onUpdate={onUpdateStudent}
        />
      )}
    </div>
  )
})

function ScheduleEditor({ t, schedule, studentId, subjectId, allStudents, onUpdate, readOnly }) {
  function updateItem(id, field, value) {
    onUpdate(schedule.map(i => i.id === id ? { ...i, [field]: value } : i))
  }

  return (
    <div>
      {(schedule || []).map(item => {
        const conflict = getConflict(item, allStudents)
        if (readOnly) {
          return (
            <div
              key={item.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '9px 12px',
                borderRadius: 'var(--radius-sm)',
                background: 'rgba(255,255,255,0.02)',
                marginBottom: '6px',
                border: '1px solid rgba(255,255,255,0.03)'
              }}
            >
              <span style={{ fontWeight: '600', color: 'var(--text-main)', fontSize: '0.9rem' }}>
                {t.days[item.dayIndex]}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  {item.from} - {item.to}
                </span>
                <span style={{
                  fontSize: '0.72rem',
                  fontWeight: '700',
                  background: 'rgba(56, 189, 248, 0.12)',
                  color: 'var(--primary)',
                  padding: '2px 8px',
                  borderRadius: '10px'
                }}>
                  {calculateDuration(item.from, item.to).toFixed(1)}h
                </span>
              </div>
            </div>
          )
        }
        return (
          <div key={item.id} className={`slot-card ${conflict ? 'has-conflict' : ''}`}>
            <div className="slot-card-row">
              <div style={{ flex: '1 1 130px' }}>
                <label className="input-label-styled">{t.day}</label>
                <select value={item.dayIndex} onChange={e => updateItem(item.id, 'dayIndex', Number(e.target.value))} style={{ width: '100%' }}>
                  {t.days.map((d, i) => <option key={i} value={i}>{d}</option>)}
                </select>
              </div>
              <div style={{ flex: '1 1 100px' }}><TimePicker label={t.from} value={item.from} onChange={v => updateItem(item.id, 'from', v)} /></div>
              <div style={{ flex: '1 1 100px' }}><TimePicker label={t.to} value={item.to} onChange={v => updateItem(item.id, 'to', v)} /></div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto', paddingBottom: '4px' }}>
                <span style={{ fontWeight: '700', color: conflict ? 'var(--danger)' : 'var(--primary)', fontSize: '0.88rem' }}>
                  {calculateDuration(item.from, item.to).toFixed(1)}h
                </span>
                <button
                  type="button"
                  className="btn-danger"
                  style={{ width: '38px', height: '38px', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}
                  onClick={() => onUpdate(schedule.filter(i => i.id !== item.id))}
                  disabled={schedule.length <= 1}
                  title={schedule.length <= 1 ? (t.at_least_one_slot || "Κάθε μάθημα πρέπει να έχει τουλάχιστον μία ώρα") : t.delete}
                  aria-label={t.delete}
                >✕</button>
              </div>
            </div>
            {conflict && (
              <div style={{ color: '#ef4444', fontSize: '0.75rem', fontWeight: '600', display: 'flex', alignItems: 'center', gap: '4px', marginTop: '2px' }}>
                ⚠️ {t.conflict_msg} {conflict}
              </div>
            )}
          </div>
        )
      })}
      {!readOnly && (
        <button
          type="button"
          className="btn-secondary"
          style={{
            width: '100%',
            justifyContent: 'center',
            padding: '10px 14px',
            fontSize: '0.85rem',
            borderRadius: 'var(--radius-sm)',
            marginTop: '8px'
          }}
          onClick={() => {
            const usedDays = new Set((schedule || []).map(s => s.dayIndex));
            let nextDay = 0;
            for (let i = 0; i < 7; i++) {
              if (!usedDays.has(i)) { nextDay = i; break; }
            }
            const newSlot = {
              id: 'slot_' + Date.now() + Math.random().toString(36).slice(2, 7),
              dayIndex: nextDay,
              from: '16:00',
              to: '17:00'
            };
            onUpdate([...(schedule || []), newSlot]);
          }}
        >
          + {t.add_slot || "Προσθήκη Ώρας"}
        </button>
      )}
    </div>
  )
}

function WeeklyCalendar({ t, students }) {
  const todayIndex = (new Date().getDay() + 6) % 7;
  const [openDay, setOpenDay] = useState(todayIndex);

  const weeklyData = useMemo(() => {
    const days = [0, 1, 2, 3, 4, 5, 6].map(idx => ({ dayIndex: idx, lessons: [] }))

    ;(students || []).forEach(s => {
      ;(s.subjects || []).forEach(sub => {
        ;(sub.schedule || []).forEach(slot => {
          if (slot && slot.dayIndex !== undefined && days[slot.dayIndex]) {
            days[slot.dayIndex].lessons.push({
              studentName: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
              subjectName: sub.name || '',
              grade: sub.grade || '',
              from: slot.from,
              to: slot.to,
              rate: (sub.rate !== undefined && sub.rate !== null && sub.rate !== '') ? Number(sub.rate) : (Number(s.rate) || 0)
            })
          }
        })
      })
    })

    // Sort lessons in each day by time
    days.forEach(d => {
      d.lessons.sort((a, b) => timeToMin(a.from) - timeToMin(b.from))
    })

    return days
  }, [students])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', paddingBottom: '40px' }}>
      {weeklyData.map(day => (
        <div
          key={day.dayIndex}
          className="animate-fade-in card"
          style={{
            padding: '16px',
            background: 'var(--surface-opaque)',
            cursor: 'pointer',
            border: day.dayIndex === todayIndex ? '1px solid var(--primary)' : undefined
          }}
          onClick={() => setOpenDay(openDay === day.dayIndex ? null : day.dayIndex)}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div style={{ width: '12px', height: '12px', borderRadius: '50%', background: day.lessons.length > 0 ? 'var(--primary)' : 'rgba(255,255,255,0.1)' }}></div>
            <h3 style={{ fontSize: '1.2rem', fontWeight: '700', flex: 1, margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
              {t.days[day.dayIndex]}
              {day.dayIndex === todayIndex && (
                <span className="badge badge-success" style={{ fontSize: '0.72rem', padding: '2px 8px' }}>{t.today}</span>
              )}
            </h3>
            <span className="badge badge-success" style={{ background: 'rgba(255,255,255,0.05)', color: 'var(--text-muted)' }}>
              {day.lessons.length} {t.lessons}
            </span>
            <span style={{ transform: openDay === day.dayIndex ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.3s ease', marginLeft: '6px', color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center' }}>
              <ChevronDownIcon size={16} />
            </span>
          </div>

          {openDay === day.dayIndex && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '20px' }} onClick={e => e.stopPropagation()}>
              {day.lessons.length === 0 ? (
                <div style={{ padding: '20px', textAlign: 'center', background: 'rgba(255,255,255,0.02)', borderRadius: '20px', border: '1px dashed var(--border-light)' }}>
                  <p className="muted" style={{ fontSize: '0.9rem', margin: 0 }}>{t.no_lessons_today}</p>
                </div>
              ) : (
                day.lessons.map((lesson, idx) => (
                  <div key={idx} className="card" style={{ padding: '16px 20px', borderLeft: '4px solid var(--secondary)', background: 'var(--base-bg)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                      <div style={{ display: 'flex', gap: '16px', alignItems: 'center' }}>
                        <div style={{ textAlign: 'center', minWidth: '60px' }}>
                          <div style={{ fontWeight: '800', fontSize: '1rem', color: 'var(--primary)' }}>{lesson.from}</div>
                          <div style={{ fontWeight: '600', fontSize: '0.75rem', color: 'var(--text-muted)' }}>{lesson.to}</div>
                        </div>
                        <div style={{ width: '1px', height: '30px', background: 'var(--border-light)' }}></div>
                        <div>
                          <h4 style={{ fontSize: '1.05rem', fontWeight: '700', margin: '0 0 4px 0' }}>{lesson.studentName}</h4>
                          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: 0 }}>{lesson.subjectName} • {lesson.grade}</p>
                        </div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <div className="badge badge-success" style={{ display: 'inline-block', marginBottom: '4px' }}>{currency(lesson.rate * calculateDuration(lesson.from, lesson.to))}</div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

async function registerBiometrics() {
  try {
    const challenge = new Uint8Array(32);
    window.crypto.getRandomValues(challenge);
    const userId = new Uint8Array(16);
    window.crypto.getRandomValues(userId);
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: "Tutorio" },
        user: { id: userId, name: "tutor", displayName: "Tutor" },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 }
        ],
        authenticatorSelection: { userVerification: "required" },
        timeout: 60000
      }
    });

    if (cred) {
      const credId = Array.from(new Uint8Array(cred.rawId)).map(b => b.toString(16).padStart(2, '0')).join('');
      safeStorage.set('tutor:bio_id', credId);
      safeStorage.set('tutor:lock_type', 'bio');
      return true;
    }
  } catch (err) {
    console.error(err);
  }
  return false;
}

async function verifyBiometrics() {
  try {
    const challenge = new Uint8Array(32);
    window.crypto.getRandomValues(challenge);
    const savedIdStr = safeStorage.get('tutor:bio_id');
    if (!savedIdStr) return false;

    const matches = savedIdStr.match(/.{1,2}/g);
    if (!matches) return false;
    const credId = new Uint8Array(matches.map(byte => parseInt(byte, 16)));
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        allowCredentials: [{
          type: "public-key",
          id: credId,
          transports: ["internal"] // Hint to use device internal biometrics directly
        }],
        userVerification: "required", // Force user verification (FaceID) immediately
        timeout: 60000
      }
    });
    return !!assertion;
  } catch (err) {
    console.error(err);
  }
  return false;
}

function LockMethodModal({ t, onClose, onSelectBio, onSelectPin }) {
  const hasWebAuthn = window.PublicKeyCredential !== undefined;

  return (
    <div className="overlay" onClick={onClose} style={{ zIndex: 4000 }}>
      <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '440px', width: '95%' }}>
        <div className="modal-header-styled">
          <div className="modal-title-group">
            <div className="modal-icon-badge purple">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>{t.lock_method}</h3>
              <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                {t.security || "Ασφάλεια Εφαρμογής"}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label={t.cancel}
          >✕</button>
        </div>

        <div className="modal-body-scrollable" style={{ padding: '24px 20px' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <button
              type="button"
              className={hasWebAuthn ? "btn-primary" : "btn-secondary"}
              onClick={hasWebAuthn ? onSelectBio : null}
              style={{
                padding: '16px 20px',
                opacity: hasWebAuthn ? 1 : 0.5,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '4px',
                borderRadius: 'var(--radius-md)',
                cursor: hasWebAuthn ? 'pointer' : 'not-allowed'
              }}
            >
              <span style={{ fontSize: '1.05rem', fontWeight: 700 }}>{t.device_security}</span>
              {!hasWebAuthn && <span style={{ fontSize: '0.8rem', opacity: 0.8 }}>{t.bio_not_supported}</span>}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={onSelectPin}
              style={{
                padding: '16px 20px',
                fontSize: '1.05rem',
                fontWeight: 700,
                borderRadius: 'var(--radius-md)',
                cursor: 'pointer'
              }}
            >
              {t.custom_pin}
            </button>
          </div>
        </div>

        <div className="modal-footer-styled">
          <button type="button" className="btn-secondary" onClick={onClose} style={{ width: '100%', padding: '10px' }}>
            {t.cancel}
          </button>
        </div>
      </div>
    </div>
  )
}

function LockScreen({ t, onUnlock, onCancel, isVerifyMode }) {
  const [pinInput, setPinInput] = useState('')
  const [error, setError] = useState(false)
  const [isBioActive, setIsBioActive] = useState(false)
  const [failedAttempts, setFailedAttempts] = useState(0)
  const [lockoutSeconds, setLockoutSeconds] = useState(0)
  const lockType = safeStorage.get('tutor:lock_type')
  const isBio = lockType === 'bio'
  const savedHash = safeStorage.get('tutor:pin_hash')
  const legacyPin = safeStorage.get('tutor:pin')
  const storedLen = safeStorage.get('tutor:pin_len')
  const pinLen = storedLen ? parseInt(storedLen, 10) : (legacyPin ? legacyPin.length : 4)

  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = setInterval(() => {
      setLockoutSeconds(s => (s > 1 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [lockoutSeconds]);

  const handleBioUnlock = async () => {
    if (lockoutSeconds > 0) return;
    setIsBioActive(true)
    const success = await verifyBiometrics()
    setIsBioActive(false)
    if (success) {
      setFailedAttempts(0)
      onUnlock()
    } else {
      setError(true)
      const next = failedAttempts + 1;
      setFailedAttempts(next);
      if (next >= 5) setLockoutSeconds(30);
      setTimeout(() => setError(false), 2000)
    }
  }

  const handleUnlock = async (valToCheck) => {
    if (lockoutSeconds > 0) return;
    const input = valToCheck !== undefined ? valToCheck : pinInput
    let isValid = false
    if (savedHash) {
      const inputHash = await hashPin(input)
      isValid = (inputHash === savedHash)
    } else if (legacyPin) {
      if (input === legacyPin) {
        isValid = true
        // Seamlessly auto-migrate plaintext PIN to salted SHA-256 hash
        const h = await hashPin(legacyPin)
        safeStorage.set('tutor:pin_hash', h)
        safeStorage.set('tutor:pin_len', String(legacyPin.length))
        safeStorage.remove('tutor:pin')
      }
    }

    if (isValid) {
      setFailedAttempts(0)
      setLockoutSeconds(0)
      onUnlock()
    } else {
      setError(true)
      const next = failedAttempts + 1;
      setFailedAttempts(next);
      if (next >= 5) setLockoutSeconds(30);
      setTimeout(() => setError(false), 800)
      setPinInput('')
    }
  }

  useEffect(() => {
    if (isBio) {
      const timer = setTimeout(handleBioUnlock, 400)
      return () => clearTimeout(timer)
    }
  }, [isBio])

  const content = (
    <div className="locked-wrapper" style={{ justifyContent: 'flex-start', paddingTop: '15vh' }}>
      <div className="locked-icon-wrapper" style={{ marginBottom: '60px' }}>
        <img src="/tutorio-final-icon.png" alt="Logo" className={`locked-app-icon ${isBioActive ? "logoGlow" : ""}`} />
        <div className="locked-lock-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
        </div>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', width: '100%', paddingBottom: '30vh' }}>
        <h2 className="locked-title" style={{ marginBottom: '60px' }}>
          {isVerifyMode ? t.verify_to_disable : t.app_locked}
        </h2>

        {isBio ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', position: 'absolute', bottom: '80px' }}>
            {error && <span style={{ color: '#ff4b4b', fontSize: '0.9rem', marginBottom: '24px', fontWeight: '600' }}>{t.auth_failed}</span>}
            {lockoutSeconds > 0 && <span style={{ color: '#ff4b4b', fontSize: '0.85rem', marginBottom: '16px' }}>{lockoutSeconds}s cooldown</span>}
            {!isBioActive && (
              <button className="btn-unlock" onClick={handleBioUnlock} disabled={lockoutSeconds > 0}>
                {t.unlock}
              </button>
            )}
            {isVerifyMode && <button className="muted" onClick={onCancel} style={{ fontSize: '1rem', marginTop: '20px', color: '#0a84ff', fontWeight: '600' }}>{t.cancel}</button>}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', position: 'absolute', bottom: '80px' }}>
            {lockoutSeconds > 0 && (
              <span style={{ color: '#f87171', fontSize: '0.85rem', marginBottom: '16px', fontWeight: '600' }}>
                {t.auth_failed} — {lockoutSeconds}s
              </span>
            )}
            <input
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={pinLen}
              disabled={lockoutSeconds > 0}
              autoFocus
              value={pinInput}
              onChange={async (e) => {
                if (lockoutSeconds > 0) return;
                const val = e.target.value.replace(/\D/g, '').substring(0, pinLen);
                setPinInput(val);
                if (val.length === pinLen) {
                  await handleUnlock(val);
                }
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && pinInput.length === pinLen) handleUnlock();
              }}
              placeholder={"-".repeat(pinLen)}
              style={{
                fontSize: '2rem',
                textAlign: 'center',
                width: pinLen === 8 ? '250px' : '150px',
                letterSpacing: '8px',
                background: 'transparent',
                border: error ? '1px solid var(--danger)' : 'none',
                color: 'white',
                marginBottom: '40px',
                opacity: lockoutSeconds > 0 ? 0.4 : 1
              }}
            />
            <button className="btn-unlock" onClick={() => handleUnlock()} disabled={lockoutSeconds > 0} style={{ opacity: lockoutSeconds > 0 ? 0.5 : 1 }}>
              {t.unlock}
            </button>
            {isVerifyMode && <button className="muted" onClick={onCancel} style={{ fontSize: '1rem', marginTop: '24px', color: '#0a84ff', fontWeight: '600' }}>{t.cancel}</button>}
          </div>
        )}
      </div>
    </div>
  );

  if (isVerifyMode) {
    return (
      <div className="overlay" style={{ zIndex: 10001, background: 'rgba(0,0,0,0.95)' }}>
        {content}
      </div>
    );
  }

  return content;
}

function PinSetupModal({ t, onClose, onSave }) {
  const [step, setStep] = useState(0) // 0: length, 1: set, 2: confirm
  const [pinLen, setPinLen] = useState(4)
  const [pin1, setPin1] = useState('')
  const [pin2, setPin2] = useState('')
  const [error, setError] = useState('')

  function handleNext() {
    if (step === 0) {
      setStep(1)
    } else if (step === 1) {
      if (pin1.length < pinLen) { setError(t.pin_setup_msg); return; }
      setError('')
      setStep(2)
    } else {
      if (pin2.length < pinLen) { setError(t.pin_confirm_msg || t.pin_setup_msg); return; }
      if (pin1 !== pin2) { setError(t.pin_mismatch); setPin2(''); return; }
      onSave(pin1)
    }
  }

  return (
    <div className="overlay" onClick={onClose} style={{ zIndex: 4000 }}>
      <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '440px', width: '95%' }}>
        <div className="modal-header-styled">
          <div className="modal-title-group">
            <div className="modal-icon-badge purple">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 2l-2 2m-1.5 1.5L16 7m-1.5 1.5L13 10m-1.5 1.5L10 13l-4 4-2 2-2-2 2-2 4-4 1.5-1.5M13 10l1.5-1.5M16 7l1.5-1.5M19 4l2-2"></path><circle cx="7.5" cy="16.5" r="3.5"></circle></svg>
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>
                {step === 0 ? t.pin_length : t.set_pin}
              </h3>
              <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                {step === 0 ? (t.security || "Ασφάλεια Εφαρμογής") : (step === 1 ? t.pin_setup_msg : t.pin_confirm_msg)}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label={t.cancel}
          >✕</button>
        </div>

        <div className="modal-body-scrollable" style={{ padding: '24px 20px', textAlign: 'center' }}>
          {step === 0 ? (
            <div style={{ display: 'flex', gap: '14px' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, padding: '20px 14px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px', borderRadius: 'var(--radius-md)' }}
                onClick={() => { setPinLen(4); setStep(1); }}
              >
                <span style={{ fontSize: '1.5rem', fontWeight: 800 }}>4</span>
                <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>{t.digits_4}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, padding: '20px 14px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px', borderRadius: 'var(--radius-md)' }}
                onClick={() => { setPinLen(8); setStep(1); }}
              >
                <span style={{ fontSize: '1.5rem', fontWeight: 800 }}>8</span>
                <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>{t.digits_8}</span>
              </button>
            </div>
          ) : (
            <div>
              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={pinLen}
                autoFocus
                value={step === 1 ? pin1 : pin2}
                onChange={e => {
                  const val = e.target.value.replace(/\D/g, '').substring(0, pinLen)
                  if (step === 1) setPin1(val)
                  else setPin2(val)
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') handleNext();
                }}
                placeholder={"•".repeat(pinLen)}
                style={{
                  fontSize: '2.4rem',
                  textAlign: 'center',
                  width: '100%',
                  letterSpacing: '12px',
                  background: 'rgba(255,255,255,0.03)',
                  border: error ? '1px solid var(--danger)' : '1px solid var(--border-light)',
                  borderRadius: 'var(--radius-md)',
                  padding: '12px',
                  color: 'white'
                }}
              />
              {error && <div style={{ color: 'var(--danger)', fontSize: '0.85rem', marginTop: '12px', fontWeight: 600 }}>{error}</div>}
            </div>
          )}
        </div>

        <div className="modal-footer-styled" style={{ justifyContent: 'space-between' }}>
          <button type="button" className="btn-secondary" onClick={onClose} style={{ padding: '8px 18px' }}>
            {t.cancel}
          </button>
          {step > 0 && (
            <button type="button" className="btn-primary" onClick={handleNext} style={{ padding: '8px 22px' }}>
              {step === 1 ? (t.tour && t.tour.next ? t.tour.next : "Επόμενο") : t.save}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function HistoryModal({ t, student, subjectId, onClose, onUpdate }) {
  const history = useMemo(() => getLessonHistory(student, subjectId), [student, subjectId]);
  const [filter, setFilter] = useState('all'); // 'all', 'unpaid', 'paid', 'cancelled'

  function togglePaid(instanceId) {
    const current = student.paidInstances || [];
    const updated = current.includes(instanceId)
      ? current.filter(id => id !== instanceId)
      : Array.from(new Set([...current, instanceId]));
    onUpdate({ paidInstances: updated });
  }

  const filteredHistory = useMemo(() => {
    if (filter === 'unpaid') return history.filter(h => h.status === 'completed' && !h.paid);
    if (filter === 'paid') return history.filter(h => h.status === 'completed' && h.paid);
    if (filter === 'cancelled') return history.filter(h => h.status === 'cancelled');
    return history;
  }, [history, filter]);

  const totalCount = history.length;
  const unpaidCount = history.filter(h => h.status === 'completed' && !h.paid).length;
  const paidCount = history.filter(h => h.status === 'completed' && h.paid).length;
  const cancelledCount = history.filter(h => h.status === 'cancelled').length;
  const totalOwedAmount = Math.round(history.filter(h => h.status === 'completed' && !h.paid).reduce((sum, h) => sum + (h.charge || 0), 0) * 100) / 100;

  const currentSubject = subjectId ? (student.subjects || []).find(s => s.id === subjectId) : null;
  const titleText = currentSubject ? `${currentSubject.name} (${t.history || 'Ιστορικό'})` : (t.lesson_history || 'Ιστορικό Μαθημάτων');

  return (
    <div className="overlay" onClick={onClose} style={{ zIndex: 1100 }}>
      <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '640px', width: '95%' }}>
        
        {/* Header */}
        <div className="modal-header-styled">
          <div className="modal-title-group">
            <div className="modal-icon-badge purple">
              <HistoryIcon size={20} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>{titleText}</h3>
              <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                {student.firstName} {student.lastName} {currentSubject && currentSubject.grade ? `• ${currentSubject.grade}` : ''}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label={t.cancel}
          >✕</button>
        </div>

        {/* Filter Bar */}
        <div className="filter-bar">
          <button
            type="button"
            className={`filter-tab ${filter === 'all' ? 'active' : ''}`}
            onClick={() => { haptic('light'); setFilter('all'); }}
          >
            <span>{t.all_filter || 'Όλα'}</span>
            <span className="tab-badge">{totalCount}</span>
          </button>
          <button
            type="button"
            className={`filter-tab ${filter === 'unpaid' ? 'active' : ''}`}
            onClick={() => { haptic('light'); setFilter('unpaid'); }}
          >
            <span>{t.unpaid_filter || 'Εκκρεμή'}</span>
            {unpaidCount > 0 && <span className="tab-badge" style={{ background: 'rgba(245, 158, 11, 0.25)', color: '#fbbf24' }}>{unpaidCount}</span>}
          </button>
          <button
            type="button"
            className={`filter-tab ${filter === 'paid' ? 'active' : ''}`}
            onClick={() => { haptic('light'); setFilter('paid'); }}
          >
            <span>{t.paid_filter || 'Εξοφλημένα'}</span>
            <span className="tab-badge">{paidCount}</span>
          </button>
          <button
            type="button"
            className={`filter-tab ${filter === 'cancelled' ? 'active' : ''}`}
            onClick={() => { haptic('light'); setFilter('cancelled'); }}
          >
            <span>{t.cancelled_filter || 'Ακυρωμένα'}</span>
            <span className="tab-badge">{cancelledCount}</span>
          </button>
        </div>

        {/* List Body */}
        <div className="modal-body-scrollable" style={{ padding: '0', gap: '0' }}>
          {filteredHistory.length === 0 ? (
            <div style={{ padding: '48px 24px', textAlign: 'center', color: 'var(--text-muted)' }}>
              <span style={{ fontSize: '2.5rem', display: 'block', marginBottom: '8px' }}>📂</span>
              <div>{t.no_lessons}</div>
            </div>
          ) : (
            <div>
              {filteredHistory.map(inst => {
                const isCancelled = inst.status === 'cancelled';
                const isPaid = inst.paid;
                const dayName = (t.days && t.days[inst.dayIndex]) || '';

                return (
                  <div
                    key={inst.instanceId}
                    className={`history-card-item ${isCancelled ? 'cancelled' : ''}`}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '0', flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: '700', fontSize: '0.95rem' }}>
                          {formatDate(inst.date)}
                        </span>
                        {dayName && (
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', background: 'rgba(255,255,255,0.05)', padding: '2px 8px', borderRadius: '8px' }}>
                            {dayName}
                          </span>
                        )}
                        {!subjectId && inst.subjectName && (
                          <span className="badge badge-success" style={{ fontSize: '0.72rem', padding: '2px 8px' }}>
                            {inst.subjectName}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                        {inst.from} - {inst.to}
                        {inst.isException && <span style={{ marginLeft: '6px', color: 'var(--secondary)' }}>• {t.adjust_schedule}</span>}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexShrink: 0 }}>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{
                          fontSize: '1rem',
                          fontWeight: '800',
                          color: isCancelled ? 'var(--text-muted)' : (isPaid ? 'var(--text-muted)' : 'var(--success)'),
                          textDecoration: isCancelled ? 'line-through' : 'none'
                        }}>
                          {isCancelled ? currency(0) : currency(inst.charge)}
                        </div>
                      </div>

                      {isCancelled ? (
                        <span className="status-pill cancelled">
                          {t.cancelled}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`payment-toggle-btn ${isPaid ? 'paid' : 'unpaid'}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            haptic('light');
                            togglePaid(inst.instanceId);
                          }}
                          title={isPaid ? (t.mark_unpaid || "Αλλαγή σε εκκρεμές") : (t.mark_paid || "Εξόφληση")}
                        >
                          {isPaid ? (
                            <><span>✓</span> <span>{t.paid_label || 'Εξοφλήθηκε'}</span></>
                          ) : (
                            <><span>⏳</span> <span>{t.unpaid_filter || 'Εκκρεμεί'}</span></>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Sticky Footer */}
        <div className="modal-footer-styled" style={{ justifyContent: 'space-between' }}>
          <div style={{ fontSize: '0.85rem' }}>
            <span style={{ color: 'var(--text-muted)' }}>{t.total_owed}: </span>
            <strong style={{ color: totalOwedAmount > 0 ? 'var(--danger)' : 'var(--success)', fontSize: '1.05rem', marginLeft: '4px' }}>
              {currency(totalOwedAmount)}
            </strong>
          </div>
          <button
            type="button"
            className="btn-secondary"
            onClick={onClose}
            style={{ padding: '8px 20px' }}
          >
            {t.cancel}
          </button>
        </div>

      </div>
    </div>
  );
}

function SettlementModal({ t, lang, student, onClose, onUpdate, onGenerateReport, showConfirm, showToast }) {
  const history = useMemo(() => getLessonHistory(student), [student]);
  const unpaidItems = useMemo(() => history.filter(inst => inst.status === 'completed' && !inst.paid), [history]);

  // Positive selection: starts empty so the user explicitly selects the lessons to pay
  const [selectedIds, setSelectedIds] = useState([]);

  const toggleSelection = (id) => {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  };

  const handleSelectAll = () => {
    if (selectedIds.length === unpaidItems.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(unpaidItems.map(inst => inst.instanceId));
    }
  };

  const totalUnpaid = useMemo(() => Math.round(unpaidItems.reduce((sum, inst) => sum + inst.charge, 0) * 100) / 100, [unpaidItems]);
  const totalToPay = useMemo(() => Math.round(unpaidItems.reduce((sum, inst) => selectedIds.includes(inst.instanceId) ? sum + inst.charge : sum, 0) * 100) / 100, [unpaidItems, selectedIds]);
  const remainingDebt = Math.max(0, Math.round((totalUnpaid - totalToPay) * 100) / 100);

  function handleConfirm() {
    const itemsToPay = unpaidItems.filter(inst => selectedIds.includes(inst.instanceId));
    if (itemsToPay.length === 0) {
      if (showToast) {
        showToast(t.no_lessons_selected || "Παρακαλώ επιλέξτε τουλάχιστον ένα μάθημα προς εξόφληση", "warning");
      }
      return;
    }

    const countText = itemsToPay.length === 1 ? (lang === 'el' ? '1 επιλεγμένο μάθημα' : '1 selected lesson') : `${itemsToPay.length} ${lang === 'el' ? 'επιλεγμένα μαθήματα' : 'selected lessons'}`;
    const confirmMsg = `${t.settlement_confirm || "Επιβεβαίωση εξόφλησης; Θα δημιουργηθεί απόδειξη."} (${countText} - ${currency(totalToPay)})`;

    showConfirm(confirmMsg, () => {
      const payingIds = itemsToPay.map(inst => inst.instanceId);
      const updated = Array.from(new Set([...(student.paidInstances || []), ...payingIds]));
      onUpdate({ paidInstances: updated });

      // Export Report (PDF)
      onGenerateReport(student, itemsToPay, t.receipt, 'receipt');
      if (showToast) showToast(t.export_pdf);

      onClose();
    });
  }

  const allSelected = unpaidItems.length > 0 && selectedIds.length === unpaidItems.length;

  return (
    <div className="overlay" onClick={onClose} style={{ zIndex: 1200 }}>
      <div className="modal modal-pane" onClick={e => e.stopPropagation()} style={{ maxWidth: '640px', width: '95%' }}>
        
        {/* Header */}
        <div className="modal-header-styled">
          <div className="modal-title-group">
            <div className="modal-icon-badge success">
              <MoneyIcon size={20} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700' }}>{t.settle_debt}</h3>
              <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                {student.firstName} {student.lastName}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label={t.cancel}
          >✕</button>
        </div>

        {/* Toolbar: Counter & Select/Deselect All button */}
        {unpaidItems.length > 0 && (
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '12px 24px',
            background: 'rgba(255,255,255,0.02)',
            borderBottom: '1px solid var(--border-light)',
            fontSize: '0.85rem'
          }}>
            <span style={{ color: 'var(--text-muted)' }}>
              {t.selected_count || 'Επιλεγμένα'}: <strong style={{ color: 'var(--text-main)' }}>{selectedIds.length}</strong> / {unpaidItems.length}
            </span>
            <button
              onClick={handleSelectAll}
              className="btn-secondary"
              style={{
                fontSize: '0.8rem',
                padding: '5px 14px',
                borderRadius: '10px',
                cursor: 'pointer'
              }}
            >
              {allSelected ? (t.deselect_all || 'Αποεπιλογή όλων') : (t.select_all || 'Επιλογή όλων')}
            </button>
          </div>
        )}

        {/* Lessons List */}
        <div style={{ padding: '0', overflowY: 'auto', flex: 1 }}>
          {unpaidItems.length === 0 ? (
            <div style={{ padding: '48px 24px', textAlign: 'center', color: 'var(--text-muted)' }}>
              <span style={{ fontSize: '3rem', display: 'block', marginBottom: '12px' }}>🎉</span>
              {t.no_unpaid_debt || t.no_lessons}
            </div>
          ) : (
            <table className="settlement-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
              <tbody>
                {unpaidItems.map(inst => {
                  const isSelected = selectedIds.includes(inst.instanceId);
                  const dayName = (t.days && t.days[inst.dayIndex]) || '';
                  const formattedDate = formatDate(inst.date);
                  const timeRange = inst.from && inst.to ? `${inst.from} - ${inst.to}` : '';

                  return (
                    <tr
                      key={inst.instanceId}
                      onClick={() => toggleSelection(inst.instanceId)}
                      style={{
                        borderBottom: '1px solid rgba(255,255,255,0.04)',
                        cursor: 'pointer',
                        background: isSelected ? 'rgba(34, 197, 94, 0.08)' : 'transparent',
                        transition: 'background 0.15s ease'
                      }}
                      className="settlement-row"
                    >
                      {/* Visual Checkbox */}
                      <td style={{ padding: '16px 12px 16px 20px', width: '40px', verticalAlign: 'middle' }}>
                        <div style={{
                          width: '22px',
                          height: '22px',
                          borderRadius: '7px',
                          border: isSelected ? '2px solid var(--success, #22c55e)' : '2px solid rgba(255,255,255,0.25)',
                          background: isSelected ? 'var(--success, #22c55e)' : 'transparent',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: '#fff',
                          fontSize: '13px',
                          fontWeight: 'bold',
                          transition: 'all 0.15s ease',
                          flexShrink: 0
                        }}>
                          {isSelected ? '✓' : ''}
                        </div>
                      </td>

                      {/* Lesson Details */}
                      <td style={{ padding: '16px 8px 16px 0', verticalAlign: 'middle' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span style={{
                            fontWeight: '600',
                            color: isSelected ? 'var(--text-main, #fff)' : 'var(--text-muted, #94a3b8)',
                            fontSize: '0.95rem'
                          }}>
                            {inst.subjectName}
                          </span>
                          <span style={{
                            fontSize: '0.7rem',
                            padding: '2px 6px',
                            borderRadius: '6px',
                            background: isSelected ? 'rgba(34, 197, 94, 0.15)' : 'rgba(255,255,255,0.05)',
                            color: isSelected ? 'var(--success, #22c55e)' : 'var(--text-muted, #94a3b8)',
                            fontWeight: '600'
                          }}>
                            {isSelected ? (t.to_settle || 'Προς εξόφληση') : (t.pending || 'Εκκρεμεί')}
                          </span>
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                          📅 {formattedDate} {dayName ? `(${dayName})` : ''} {timeRange ? `• ⏰ ${timeRange}` : ''} {inst.duration ? `(${inst.duration}h)` : ''}
                        </div>
                      </td>

                      {/* Fee / Charge */}
                      <td style={{ padding: '16px 20px 16px 8px', textAlign: 'right', fontWeight: '800', fontSize: '1rem', verticalAlign: 'middle' }}>
                        <span style={{ color: isSelected ? 'var(--success, #22c55e)' : 'var(--text-muted, #94a3b8)' }}>
                          {currency(inst.charge)}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer Summary & Action */}
        <div className="modal-footer-styled" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
              {t.new_remaining_debt || 'Νέο Υπόλοιπο'}
            </div>
            <div style={{ fontSize: '1.1rem', fontWeight: '800', color: remainingDebt > 0 ? 'var(--danger, #ef4444)' : 'var(--success, #22c55e)' }}>
              {currency(remainingDebt)}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                {t.amount_to_pay || 'Ποσό'}
              </div>
              <div style={{ fontSize: '1.3rem', fontWeight: '800', color: totalToPay > 0 ? 'var(--success, #22c55e)' : 'var(--text-muted)' }}>
                {currency(totalToPay)}
              </div>
            </div>

            <button
              type="button"
              className="btn-primary"
              onClick={handleConfirm}
              disabled={selectedIds.length === 0}
              style={{
                padding: '12px 24px',
                borderRadius: '14px',
                fontSize: '0.95rem',
                fontWeight: '700',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                opacity: selectedIds.length === 0 ? 0.4 : 1,
                cursor: selectedIds.length === 0 ? 'not-allowed' : 'pointer',
                background: totalToPay > 0 ? 'linear-gradient(135deg, #10b981, #059669)' : undefined,
                boxShadow: totalToPay > 0 ? '0 4px 18px rgba(16, 185, 129, 0.35)' : undefined
              }}
            >
              <span>✓</span>
              <span>{t.settle || 'Εξόφληση'}</span>
            </button>
          </div>
        </div>

      </div>
    </div>
  );
}

function DocumentsTab({ t, documents, onRemoveDoc, onPrintDoc, showConfirm }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', paddingBottom: '40px' }}>
      {documents.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '60px 20px' }}>
          <span style={{ fontSize: '4rem', display: 'block', marginBottom: '20px' }}>📁</span>
          <p className="muted" style={{ marginTop: '16px' }}>{t.no_docs}</p>
        </div>
      ) : (
        documents.map(doc => (
          <div key={doc.id} className="card animate-fade-in" style={{ padding: '20px', borderLeft: `4px solid ${doc.type === 'receipt' ? 'var(--success)' : 'var(--primary)'}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}>
              <div onClick={() => onPrintDoc(doc)} style={{ cursor: 'pointer', flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' }}>
                  <span className={doc.type === 'receipt' ? "badge badge-success" : "badge badge-primary"} style={{ fontSize: '0.72rem' }}>
                    {doc.type === 'receipt' ? (t.receipt || "Απόδειξη") : (t.debt_report || "Αναφορά")}
                  </span>
                  <h3 style={{ margin: 0, fontSize: '1.1rem', color: 'var(--text-main)', wordBreak: 'break-word' }}>{doc.title}</h3>
                </div>
                <p style={{ margin: '0 0 10px 0', fontSize: '0.88rem', color: 'var(--text-muted)' }}>{doc.studentName}</p>
                <div style={{ display: 'flex', gap: '16px', fontSize: '0.78rem', color: 'var(--text-muted)', flexWrap: 'wrap' }}>
                  <span>📅 {doc.date ? new Date(doc.date).toLocaleDateString() : '–'}</span>
                  <span style={{ fontWeight: 700, color: 'var(--text-main)' }}>💰 {currency(doc.amount)}</span>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexShrink: 0 }}>
                <button
                  type="button"
                  className="subject-action-btn"
                  onClick={() => onPrintDoc(doc)}
                  title={t.export_pdf || t.schedule}
                  aria-label={t.export_pdf || t.schedule}
                >
                  <PrintIcon size={16} />
                </button>
                <button
                  type="button"
                  className="subject-action-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (showConfirm) {
                      showConfirm(t.confirm_delete_doc, () => onRemoveDoc(doc.id));
                    } else if (window.confirm(t.confirm_delete_doc)) {
                      onRemoveDoc(doc.id);
                    }
                  }}
                  style={{ color: 'var(--danger)' }}
                  title={t.delete}
                  aria-label={t.delete}
                >
                  ✕
                </button>
              </div>
            </div>
          </div>
        ))
      )}
    </div>
  );
}