import { PrismaClient } from '@prisma/client';
import { config } from 'dotenv';
import * as XLSX from '../../../TASKMANAGER-FE/node_modules/xlsx';

config();

const FILE =
  process.argv[2] || 'C:\\Users\\basko\\Downloads\\KPI_Dwi_Astono_Final.xlsx';
/** Opsional: batasi import ke NIK tertentu (comma-separated), contoh: 00004429 */
const ONLY_NIKS = (process.argv[3] || process.env.ONLY_NIK || '')
  .split(',')
  .map((value) => value.trim().replace(/\.0+$/, '').padStart(8, '0'))
  .filter((value) => /^\d{8}$/.test(value));

/** Nama panggilan di Excel → NIK HRIS (bila kolom NIK kosong). */
const NAME_TO_NIK: Record<string, string> = {
  rico: '00002886',
  'rico nur eden': '00002886',
  nanda: '00003840',
  'nanda setyawan': '00003840',
  sakha: '00003984',
  'muhammad sakha marami': '00003984',
  suci: '00002973',
  'suci lestari': '00002973',
  renaldi: '00004043',
  'renaldi haditiatmadja': '00004043',
  rafly: '00004481',
  'rafly ahmad fahrezi': '00004481',
  bayu: '00003993',
  'bayu pamungkas': '00003993',
  'dwi astono': '00000117',
  marni: '00000063',
  'marni astuti': '00000063',
  tiara: '00003719',
  'tiara elsya medyana': '00003719',
};

const METHODS: Record<string, string> = {
  '≥ target': 'gte',
  '>= target': 'gte',
  '≤ target': 'lte',
  '<= target': 'lte',
  'tanggal pasti': 'fixed-date',
  'hari terlambat': 'late-days',
  'jumlah temuan': 'findings',
  'zero tolerance': 'zero',
  'kpi bawahan': 'subordinate',
};

type RelativeDate = { day: number; shift: number };
type Cadence = 'monthly' | 'weekly' | 'daily' | null;

type TargetRow = {
  text: string;
  pointText: string;
  pointDetail: string;
  pointWeight: number;
  methodId: string;
  targetValue: number | null;
  start: RelativeDate;
  due: RelativeDate;
  cadence: Cadence;
  seasonal: boolean;
};

type KpiRow = {
  title: string;
  weight: number;
  breakdown: string[];
  escalation: string[];
  seasonal: boolean;
  targets: TargetRow[];
};

type Person = { nik: string; name: string; kpis: KpiRow[] };

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function lines(value: unknown): string[] {
  return text(value)
    .split(/\r?\n/)
    .map((line) => line.replace(/^[•\-\u2022]\s*/, '').trim())
    .filter(Boolean);
}

function nikOf(value: unknown): string {
  const raw = text(value);
  if (!raw) return '';
  if (/^\d+(\.0+)?$/.test(raw)) return raw.replace(/\.0+$/, '').padStart(8, '0');
  return raw;
}

function percentOf(value: unknown): number | null {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const percent = number <= 1 ? number * 100 : number;
  return Math.round(percent * 100) / 100;
}

function targetValueOf(value: unknown): number | null {
  const raw = text(value);
  if (!raw || raw === '-') return null;
  const number = Number(raw.replace(',', '.'));
  return Number.isFinite(number) ? number : null;
}

function partsOf(value: unknown): { year: number; month: number; day: number } | null {
  const raw = text(value);
  if (!raw || raw === '-') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return { year: value.getFullYear(), month: value.getMonth() + 1, day: value.getDate() };
  }
  if (typeof value === 'number') {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (!parsed) return null;
    return { year: parsed.y, month: parsed.m, day: parsed.d };
  }
  return null;
}

function lastDay(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function relativeOf(
  value: unknown,
  period: { year: number; month: number },
  fallbackDay: number,
): RelativeDate {
  const parts = partsOf(value);
  if (!parts) return { day: fallbackDay, shift: 0 };
  const shift = (parts.year - period.year) * 12 + (parts.month - period.month);
  return { day: parts.day, shift };
}

function methodIdOf(value: unknown): string {
  const key = text(value).toLowerCase();
  if (!key) return 'gte';
  const mapped = METHODS[key];
  if (mapped) return mapped;
  // Rumus bebas (Sandra) / teks lain → capaian ≥ target
  return 'gte';
}

function resolveNik(nikCell: unknown, nameCell: unknown): string {
  const nik = nikOf(nikCell);
  if (/^\d{8}$/.test(nik)) return nik;
  const name = text(nameCell).toLowerCase();
  if (!name) return '';
  const exact = NAME_TO_NIK[name];
  if (exact) return exact;
  const hit = Object.entries(NAME_TO_NIK).find(
    ([alias]) => name.includes(alias) || alias.includes(name),
  );
  return hit?.[1] ?? '';
}

function dueMeta(
  value: unknown,
  period: { year: number; month: number },
  endDay: number,
): { due: RelativeDate; cadence: Cadence; seasonal: boolean } {
  const raw = text(value).toLowerCase();
  if (raw.includes('2 minggu') || raw.includes('dua minggu') || raw.includes('biweekly')) {
    return {
      due: { day: endDay, shift: 0 },
      cadence: 'weekly',
      seasonal: false,
    };
  }
  if (raw.includes('harian') || raw === 'daily') {
    return {
      due: { day: endDay, shift: 0 },
      cadence: 'daily',
      seasonal: false,
    };
  }
  if (
    raw.includes('3 bulan') ||
    raw.includes('kuartal') ||
    raw.includes('tahunan') ||
    raw === 'tahun'
  ) {
    return {
      due: { day: endDay, shift: 0 },
      cadence: 'monthly',
      seasonal: true,
    };
  }
  if (raw.includes('bulanan') || raw.includes('mingguan') || raw.includes('closing')) {
    return {
      due: { day: endDay, shift: 0 },
      cadence: raw.includes('mingguan') ? 'weekly' : 'monthly',
      seasonal: false,
    };
  }
  if (partsOf(value)) {
    const due = relativeOf(value, period, endDay);
    // Due lintas ≥2 bulan (kuartal/tahunan) → seasonal
    const seasonal = Math.abs(due.shift) >= 2;
    return {
      due,
      cadence: seasonal ? 'monthly' : null,
      seasonal,
    };
  }
  return {
    due: { day: endDay, shift: 0 },
    cadence: null,
    seasonal: false,
  };
}

function periodOf(book: XLSX.WorkBook): { year: number; month: number } {
  const sheet = book.Sheets.Rekap;
  if (!sheet) throw new Error('Sheet Rekap tidak ditemukan');
  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    raw: true,
    defval: '',
  }) as unknown[][];
  for (const row of rows.slice(0, 12)) {
    for (const cell of row.slice(0, 6)) {
      const parts = partsOf(cell);
      if (parts) return { year: parts.year, month: parts.month };
    }
  }
  throw new Error('Periode penilaian di sheet Rekap kosong');
}

function pickSheet(book: XLSX.WorkBook): XLSX.WorkSheet {
  const preferred = ['KPI Per Jabatan new', 'KPI Per Jabatan'];
  for (const name of preferred) {
    if (book.Sheets[name]) return book.Sheets[name];
  }
  const found = book.SheetNames.find((name) => name.toLowerCase().startsWith('kpi'));
  if (!found) throw new Error('Sheet KPI tidak ditemukan');
  return book.Sheets[found];
}

function headerRowIndex(rows: unknown[][]): number {
  const idx = rows.findIndex((row) => text(row[0]).toUpperCase() === 'DEPARTEMEN');
  if (idx < 0) throw new Error('Header DEPARTEMEN tidak ditemukan');
  return idx;
}

function parsePeople(
  rows: unknown[][],
  period: { year: number; month: number },
): Person[] {
  const endDay = lastDay(period.year, period.month);
  const start = headerRowIndex(rows) + 1;
  const people: Person[] = [];
  let current: Person | null = null;
  let kpi: KpiRow | null = null;

  for (const row of rows.slice(start)) {
    const department = text(row[0]);
    if (department.toLowerCase().startsWith('ringkasan')) {
      current = null;
      kpi = null;
      continue;
    }
    const nik = resolveNik(row[2], row[3]);
    if (/^\d{8}$/.test(nik) && (!current || current.nik !== nik)) {
      current = { nik, name: text(row[3]) || nik, kpis: [] };
      people.push(current);
      kpi = null;
    }
    if (!current) continue;

    const title = text(row[4]).replace(/^\d+\.\s*/, '');
    const point = text(row[5]);
    const ringkas = text(row[6]);
    if (title && !/^(total bobot|bobot kpi|jumlah nilai|nilai akhir|kategori)/i.test(title)) {
      kpi = {
        title,
        weight: percentOf(row[12]) ?? 0,
        breakdown: [],
        escalation: lines(row[11]),
        seasonal: false,
        targets: [],
      };
      current.kpis.push(kpi);
    }
    if (!point || !kpi) continue;
    if (kpi.escalation.length === 0) kpi.escalation = lines(row[11]);
    const label = ringkas || point;
    if (!kpi.breakdown.includes(label)) kpi.breakdown.push(label);
    const targetText = text(row[10]) || label;
    const due = dueMeta(row[9], period, endDay);
    const start = relativeOf(row[8], period, 1);
    // Start kuartal (shift negatif besar) juga seasonal meski due di akhir kuartal yang sama
    const seasonal = due.seasonal || Math.abs(start.shift) >= 2 || Math.abs(due.due.shift) >= 2;
    if (seasonal) kpi.seasonal = true;
    kpi.targets.push({
      text: targetText.slice(0, 1000),
      pointText: ringkas.slice(0, 1000),
      pointDetail: point,
      pointWeight: percentOf(row[7]) ?? 0,
      methodId: methodIdOf(row[13]),
      targetValue: targetValueOf(row[14]),
      start,
      due: due.due,
      cadence: seasonal ? due.cadence ?? 'monthly' : due.cadence,
      seasonal,
    });
  }
  return people.filter((person) => person.kpis.length > 0);
}

async function main() {
  const book = XLSX.readFile(FILE, { cellDates: true });
  const sheet = pickSheet(book);
  const period = periodOf(book);
  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    raw: true,
    defval: '',
  }) as unknown[][];
  let people = parsePeople(rows, period);
  if (ONLY_NIKS.length > 0) {
    people = people.filter((person) => ONLY_NIKS.includes(person.nik));
  }
  if (people.length === 0) {
    throw new Error(
      ONLY_NIKS.length
        ? `Tidak ada KPI untuk NIK: ${ONLY_NIKS.join(', ')}`
        : 'Tidak ada KPI yang terbaca',
    );
  }
  for (const person of people) {
    const empty = person.kpis.find((item) => item.targets.length === 0 || !item.title);
    if (empty) {
      throw new Error(`KPI ${person.nik} belum lengkap: ${empty.title || '(tanpa judul)'}`);
    }
  }

  const prisma = new PrismaClient();
  try {
    const niks = people.map((person) => person.nik);
    const summary = await prisma.$transaction(
      async (tx) => {
        // Hapus semua input lama per NIK (entry/file/check) + KPI lama, lalu insert ulang.
        const orphanEntries = await tx.dT_KPI_ENTRY.findMany({
          where: { nik: { in: niks } },
          select: { id: true },
        });
        const orphanEntryIds = orphanEntries.map((row) => row.id);
        if (orphanEntryIds.length) {
          await tx.dT_KPI_ENTRY_CHECK.deleteMany({ where: { entryId: { in: orphanEntryIds } } });
          await tx.dT_KPI_ENTRY_FILE.deleteMany({ where: { entryId: { in: orphanEntryIds } } });
          await tx.dT_KPI_ENTRY.deleteMany({ where: { id: { in: orphanEntryIds } } });
        }
        await tx.dT_KPI_REOPEN.deleteMany({ where: { nik: { in: niks } } });
        await tx.dT_TASK_KPI_LINK.deleteMany({ where: { assigneeNik: { in: niks } } });

        const existing = await tx.dT_KPI.findMany({
          where: { ownerNik: { in: niks } },
          select: { id: true },
        });
        const kpiIds = existing.map((row) => row.id);
        if (kpiIds.length) {
          const targets = await tx.dT_KPI_TARGET.findMany({
            where: { kpiId: { in: kpiIds } },
            select: { id: true },
          });
          const targetIds = targets.map((row) => row.id);
          if (targetIds.length) {
            await tx.dT_KPI_REOPEN.deleteMany({ where: { targetId: { in: targetIds } } });
            await tx.dT_TASK_KPI_LINK.deleteMany({ where: { targetId: { in: targetIds } } });
            await tx.dT_KPI_TARGET.deleteMany({ where: { id: { in: targetIds } } });
          }
          await tx.dT_KPI.deleteMany({ where: { id: { in: kpiIds } } });
        }

        for (const person of people) {
          for (const [index, item] of person.kpis.entries()) {
            await tx.dT_KPI.create({
              data: {
                ownerNik: person.nik,
                departmentId: null,
                title: item.title.slice(0, 500),
                weight: item.weight,
                seasonal: item.seasonal,
                breakdown: JSON.stringify(item.breakdown),
                escalation: JSON.stringify(item.escalation),
                sortOrder: index,
                createdBy: person.nik,
                updatedBy: person.nik,
                targets: {
                  create: item.targets.map((target, targetIndex) => ({
                    text: target.text,
                    pointText: target.pointText || null,
                    pointDetail: target.pointDetail,
                    pointWeight: target.pointWeight,
                    methodId: target.methodId,
                    targetValue: target.targetValue,
                    startDate: null,
                    startDay: target.start.day,
                    startShift: target.start.shift,
                    dueDate: null,
                    dueDay: target.due.day,
                    dueMonth: null,
                    dueShift: target.due.shift,
                    cadence: target.cadence,
                    sortOrder: targetIndex,
                  })),
                },
              },
            });
          }
        }

        const missing = await tx.dT_KPI_TARGET.count({
          where: {
            kpi: { ownerNik: { in: niks } },
            OR: [{ dueDay: null }, { startDay: null }],
          },
        });
        if (missing !== 0) {
          throw new Error(`Masih ada ${missing} target tanpa tanggal relatif`);
        }

        const byCadence = await tx.dT_KPI_TARGET.groupBy({
          by: ['cadence'],
          where: { kpi: { ownerNik: { in: niks } } },
          _count: { _all: true },
        });

        return {
          file: FILE,
          period: `${period.year}-${String(period.month).padStart(2, '0')}`,
          removedKpis: kpiIds.length,
          people: people.map((person) => ({
            nik: person.nik,
            name: person.name,
            kpis: person.kpis.length,
            targets: person.kpis.reduce((sum, item) => sum + item.targets.length, 0),
            seasonalKpis: person.kpis.filter((item) => item.seasonal).length,
          })),
          targets: people.reduce(
            (sum, person) =>
              sum + person.kpis.reduce((inner, item) => inner + item.targets.length, 0),
            0,
          ),
          cadence: Object.fromEntries(
            byCadence.map((row) => [row.cadence ?? 'null', row._count._all]),
          ),
        };
      },
      { timeout: 120000 },
    );
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
