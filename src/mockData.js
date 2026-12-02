// Test Data Generator for Tutorio (Demo / Testing data)

function timeToMin(timeStr) {
  if (!timeStr) return 0;
  const [h, m] = timeStr.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function calculateDuration(from, to) {
  if (!from || !to) return 0;
  const s = timeToMin(from);
  const e = timeToMin(to);
  if (e <= s) return 0;
  return Math.round(((e - s) / 60) * 100) / 100;
}

function getDayIndexFromDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return (date.getDay() + 6) % 7;
}

function getDateOfPastDay(weeksAgoCount, targetDayIndex, baseDate = new Date()) {
  const d = new Date(baseDate.getTime());
  const currentDayIndex = (d.getDay() + 6) % 7; // 0=Mon..6=Sun
  const diff = currentDayIndex - targetDayIndex;
  d.setDate(d.getDate() - diff - (weeksAgoCount * 7));
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function generateMockHistory(student, now = new Date()) {
  const instances = [];

  (student?.subjects || []).forEach(sub => {
    const subCreated = sub.createdAt || student.createdAt;
    const subStartDate = subCreated ? new Date(subCreated) : new Date(now.getTime() - (60 * 24 * 60 * 60 * 1000));
    subStartDate.setHours(12, 0, 0, 0);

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

export function generateMockData(now = new Date()) {
  const weeksAgo6 = new Date(now.getTime() - (42 * 24 * 60 * 60 * 1000)).toISOString();
  const weeksAgo5 = new Date(now.getTime() - (35 * 24 * 60 * 60 * 1000)).toISOString();

  // Exact relative past dates for exceptions:
  const mon2WeeksAgo = getDateOfPastDay(2, 0, now);
  const thu3WeeksAgo = getDateOfPastDay(3, 3, now);
  const fri3WeeksAgo = getDateOfPastDay(3, 4, now);
  const wed1WeekAgo = getDateOfPastDay(1, 2, now);
  const sun1WeekAgo = getDateOfPastDay(1, 6, now);

  // Raw student definitions
  const rawStudents = [
    {
      id: 's_demo_alexandros',
      firstName: 'Αλέξανδρος',
      lastName: 'Παπαδόπουλος',
      address: 'Τσιμισκή 45, Θεσσαλονίκη',
      rate: 20,
      createdAt: weeksAgo6,
      paidRatio: 0.65, // ~65% paid, ~35% unpaid debt to test settlement
      subjects: [
        {
          id: 'sub_demo_alex_math',
          name: 'Μαθηματικά Προσανατολισμού',
          grade: 'Γ΄ Λυκείου',
          rate: 20,
          createdAt: weeksAgo6,
          schedule: [
            { id: 'slot_alex_m1', dayIndex: 0, from: '16:00', to: '17:30' }, // Δευτέρα 16:00-17:30
            { id: 'slot_alex_m2', dayIndex: 3, from: '17:00', to: '18:30' }  // Πέμπτη 17:00-18:30
          ],
          exceptions: [
            {
              id: 'ex_alex_1',
              type: 'cancel',
              date: mon2WeeksAgo,
              reason: 'Ασθένεια μαθητή (Ίωση)'
            },
            {
              id: 'ex_alex_2',
              type: 'reschedule',
              date: thu3WeeksAgo,
              newDate: fri3WeeksAgo,
              newFrom: '17:00',
              newTo: '18:30',
              reason: 'Σχολική εκδήλωση'
            }
          ]
        },
        {
          id: 'sub_demo_alex_phys',
          name: 'Φυσική Προσανατολισμού',
          grade: 'Γ΄ Λυκείου',
          rate: 22,
          createdAt: weeksAgo6,
          schedule: [
            { id: 'slot_alex_p1', dayIndex: 1, from: '18:00', to: '19:30' } // Τρίτη 18:00-19:30
          ],
          exceptions: []
        }
      ]
    },
    {
      id: 's_demo_maria',
      firstName: 'Μαρία',
      lastName: 'Καραγιάννη',
      address: 'Λεωφ. Κηφισίας 120, Αθήνα',
      rate: 18,
      createdAt: weeksAgo6,
      paidRatio: 0.60,
      subjects: [
        {
          id: 'sub_demo_maria_math',
          name: 'Άλγεβρα & Γεωμετρία',
          grade: 'Β΄ Λυκείου',
          rate: 18,
          createdAt: weeksAgo6,
          schedule: [
            { id: 'slot_mar_m1', dayIndex: 0, from: '18:00', to: '19:30' }, // Δευτέρα 18:00-19:30
            { id: 'slot_mar_m2', dayIndex: 2, from: '16:30', to: '18:00' }  // Τετάρτη 16:30-18:00
          ],
          exceptions: [
            {
              id: 'ex_mar_1',
              type: 'change',
              date: wed1WeekAgo,
              newFrom: '16:30',
              newTo: '18:30',
              newDurationHrs: 2,
              reason: 'Επίλυση επιπλέον αποριών'
            }
          ]
        },
        {
          id: 'sub_demo_maria_chem',
          name: 'Χημεία',
          grade: 'Β΄ Λυκείου',
          rate: 20,
          createdAt: weeksAgo6,
          schedule: [
            { id: 'slot_mar_c1', dayIndex: 5, from: '11:00', to: '12:30' } // Σάββατο 11:00-12:30
          ],
          exceptions: []
        }
      ]
    },
    {
      id: 's_demo_dimitris',
      firstName: 'Δημήτρης',
      lastName: 'Νικολάου',
      address: 'Μητροπόλεως 12, Θεσσαλονίκη',
      rate: 16,
      createdAt: weeksAgo5,
      paidRatio: 0.60,
      subjects: [
        {
          id: 'sub_demo_dim_math',
          name: 'Μαθηματικά',
          grade: 'Α΄ Λυκείου',
          rate: 16,
          createdAt: weeksAgo5,
          schedule: [
            { id: 'slot_dim_1', dayIndex: 1, from: '16:00', to: '17:30' }, // Τρίτη 16:00-17:30
            { id: 'slot_dim_2', dayIndex: 4, from: '16:00', to: '17:30' }  // Παρασκευή 16:00-17:30
          ],
          exceptions: [
            {
              id: 'ext_dim_1',
              type: 'extra',
              date: sun1WeekAgo,
              newFrom: '11:00',
              newTo: '12:30',
              reason: 'Προετοιμασία διαγωνίσματος'
            }
          ]
        }
      ]
    },
    {
      id: 's_demo_eleni',
      firstName: 'Ελένη',
      lastName: 'Κωνσταντινίδη',
      address: 'Αγίας Σοφίας 28, Θεσσαλονίκη',
      rate: 18,
      createdAt: weeksAgo5,
      paidRatio: 1.0, // 100% paid - 0€ debt for testing all-paid state
      subjects: [
        {
          id: 'sub_demo_eleni_anc',
          name: 'Αρχαία Ελληνικά & Έκθεση',
          grade: 'Γ΄ Γυμνασίου',
          rate: 18,
          createdAt: weeksAgo5,
          schedule: [
            { id: 'slot_el_1', dayIndex: 2, from: '18:30', to: '20:00' }, // Τετάρτη 18:30-20:00
            { id: 'slot_el_2', dayIndex: 4, from: '18:00', to: '19:30' }  // Παρασκευή 18:00-19:30
          ],
          exceptions: []
        }
      ]
    },
    {
      id: 's_demo_nikolaos',
      firstName: 'Νικόλαος',
      lastName: 'Στεφάνου',
      address: 'Πανεπιστημιούπολη, Ζωγράφου',
      rate: 25,
      createdAt: weeksAgo6,
      paidRatio: 0.60,
      subjects: [
        {
          id: 'sub_demo_nik_code',
          name: 'Προγραμματισμός Python',
          grade: 'Πανεπιστήμιο',
          rate: 25,
          createdAt: weeksAgo6,
          schedule: [
            { id: 'slot_nik_1', dayIndex: 5, from: '13:00', to: '15:00' } // Σάββατο 13:00-15:00 (2 ώρες)
          ],
          exceptions: []
        }
      ]
    },
    {
      id: 's_demo_sofia',
      firstName: 'Σοφία',
      lastName: 'Βασιλείου',
      address: 'Βασιλίσσης Όλγας 84, Θεσσαλονίκη',
      rate: 15,
      createdAt: weeksAgo6,
      paidRatio: 0.60,
      subjects: [
        {
          id: 'sub_demo_sof_math',
          name: 'Μαθηματικά & Φυσική',
          grade: 'Β΄ Γυμνασίου',
          rate: 15,
          createdAt: weeksAgo6,
          schedule: [
            { id: 'slot_sof_1', dayIndex: 3, from: '19:00', to: '20:30' } // Πέμπτη 19:00-20:30
          ],
          exceptions: []
        }
      ]
    }
  ];

  // Process students to compute realistic paid instances & debts
  const students = rawStudents.map(raw => {
    const tempStudent = { ...raw, paidInstances: [] };
    const history = generateMockHistory(tempStudent, now);
    const completed = history.filter(inst => inst.status === 'completed');

    let paidInstances = [];
    if (raw.paidRatio >= 1.0) {
      paidInstances = completed.map(i => i.instanceId);
    } else {
      // History is sorted descending (most recent first, oldest last).
      // Older lessons (towards end of array) are marked paid.
      const paidCount = Math.floor(completed.length * raw.paidRatio);
      const paidSlice = completed.slice(completed.length - paidCount);
      paidInstances = paidSlice.map(i => i.instanceId);
    }

    const { paidRatio, ...studentData } = raw;
    return {
      ...studentData,
      paidInstances
    };
  });

  // Pre-generate 3 realistic documents in documents tab
  const alexStudent = students[0];
  const eleniStudent = students[3];
  const mariaStudent = students[1];

  const alexPaidHistory = generateMockHistory(alexStudent, now).filter(i => alexStudent.paidInstances.includes(i.instanceId));
  const eleniPaidHistory = generateMockHistory(eleniStudent, now).filter(i => eleniStudent.paidInstances.includes(i.instanceId));
  const mariaUnpaidHistory = generateMockHistory(mariaStudent, now).filter(i => i.status === 'completed' && !mariaStudent.paidInstances.includes(i.instanceId));

  const documents = [
    {
      id: 'doc_demo_alex_receipt',
      studentId: alexStudent.id,
      studentName: `${alexStudent.firstName} ${alexStudent.lastName}`,
      studentAddress: alexStudent.address,
      title: 'Απόδειξη Είσπραξης',
      date: new Date(now.getTime() - (14 * 24 * 60 * 60 * 1000)).toISOString(),
      amount: Math.round(alexPaidHistory.slice(0, 4).reduce((s, i) => s + i.charge, 0) * 100) / 100,
      type: 'receipt',
      items: alexPaidHistory.slice(0, 4)
    },
    {
      id: 'doc_demo_eleni_receipt',
      studentId: eleniStudent.id,
      studentName: `${eleniStudent.firstName} ${eleniStudent.lastName}`,
      studentAddress: eleniStudent.address,
      title: 'Απόδειξη Είσπραξης',
      date: new Date(now.getTime() - (7 * 24 * 60 * 60 * 1000)).toISOString(),
      amount: Math.round(eleniPaidHistory.slice(0, 4).reduce((s, i) => s + i.charge, 0) * 100) / 100,
      type: 'receipt',
      items: eleniPaidHistory.slice(0, 4)
    },
    {
      id: 'doc_demo_maria_debt',
      studentId: mariaStudent.id,
      studentName: `${mariaStudent.firstName} ${mariaStudent.lastName}`,
      studentAddress: mariaStudent.address,
      title: 'Αναφορά Οφειλής: Μαρία Καραγιάννη',
      date: new Date(now.getTime() - (3 * 24 * 60 * 60 * 1000)).toISOString(),
      amount: Math.round(mariaUnpaidHistory.reduce((s, i) => s + i.charge, 0) * 100) / 100,
      type: 'report',
      items: mariaUnpaidHistory
    }
  ];

  return { students, documents };
}
