import { PrismaClient } from '@prisma/client';
import { config } from 'dotenv';
import * as XLSX from '../../../TASKMANAGER-FE/node_modules/xlsx';

config();

const FILE = process.argv[2] || 'C:\\Users\\basko\\OneDrive\\Desktop\\KPI_ACCOUNTING_2026 Rev.xlsx';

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

type TargetRow = {
  text: string;
  pointText: string;
  pointDetail: string;
  pointWeight: number;
  methodId: string;
  targetValue: number | null;
  start: RelativeDate;
  due: RelativeDate;
};

type KpiRow = {
  title: string;
  weight: number;
  breakdown: string[];
  escalation: string[];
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

function targetValue(value: unknown): number | null {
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

function methodId(value: unknown, nik: string, target: string): string {
  const id = METHODS[text(value).toLowerCase()];
  if (!id) throw new Error(`Metode tidak dikenal untuk ${nik}: ${text(value)} (${target})`);
  return id;
}

function periodOf(book: XLSX.WorkBook): { year: number; month: number } {
  const sheet = book.Sheets.Rekap;
  if (!sheet) throw new Error('Sheet Rekap tidak ditemukan');
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' }) as unknown[][];
  const parts = partsOf(rows[3]?.[2]);
  if (!parts) throw new Error('Periode penilaian di sheet Rekap kosong');
  return { year: parts.year, month: parts.month };
}

function parsePeople(rows: unknown[][], period: { year: number; month: number }): Person[] {
  const endDay = lastDay(period.year, period.month);
  const people: Person[] = [];
  let current: Person | null = null;
  let kpi: KpiRow | null = null;

  for (const row of rows.slice(4)) {
    const department = text(row[0]);
    if (department.toLowerCase().startsWith('ringkasan')) {
      current = null;
      kpi = null;
      continue;
    }
    const nik = nikOf(row[2]);
    if (/^\d{8}$/.test(nik) && current?.nik !== nik) {
      current = { nik, name: text(row[3]), kpis: [] };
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
        targets: [],
      };
      current.kpis.push(kpi);
    }
    if (!point || !kpi) continue;
    if (kpi.escalation.length === 0) kpi.escalation = lines(row[11]);
    const label = ringkas || point;
    if (!kpi.breakdown.includes(label)) kpi.breakdown.push(label);
    const targetText = text(row[10]) || label;
    kpi.targets.push({
      text: targetText.slice(0, 1000),
      pointText: ringkas.slice(0, 1000),
      pointDetail: point,
      pointWeight: percentOf(row[7]) ?? 0,
      methodId: methodId(row[13], current.nik, targetText),
      targetValue: targetValue(row[14]),
      start: relativeOf(row[8], period, 1),
      due: relativeOf(row[9], period, endDay),
    });
  }
  return people.filter((person) => person.kpis.length > 0);
}

async function main() {
  const book = XLSX.readFile(FILE, { cellDates: true });
  const sheet = book.Sheets['KPI Per Jabatan new'];
  if (!sheet) throw new Error('Sheet KPI Per Jabatan new tidak ditemukan');
  const period = periodOf(book);
  const people = parsePeople(XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' }) as unknown[][], period);
  if (people.length !== 12) throw new Error(`Jumlah orang ${people.length}, diharapkan 12`);
  const targetCount = people.reduce((sum, person) => sum + person.kpis.reduce((inner, item) => inner + item.targets.length, 0), 0);
  if (targetCount !== 248) throw new Error(`Jumlah target ${targetCount}, diharapkan 248`);
  for (const person of people) {
    const empty = person.kpis.find((item) => item.targets.length === 0 || !item.title);
    if (empty) throw new Error(`KPI ${person.nik} belum lengkap: ${empty.title || '(tanpa judul)'}`);
  }

  const prisma = new PrismaClient();
  try {
    await prisma.$executeRawUnsafe(`
      IF COL_LENGTH('dbo.DT_KPI_TARGET', 'startDate') IS NULL
      ALTER TABLE dbo.DT_KPI_TARGET ADD startDate DATETIME2 NULL
    `);
    await prisma.$executeRawUnsafe(`
      IF COL_LENGTH('dbo.DT_KPI_TARGET', 'startDay') IS NULL
      ALTER TABLE dbo.DT_KPI_TARGET ADD startDay INT NULL
    `);
    await prisma.$executeRawUnsafe(`
      IF COL_LENGTH('dbo.DT_KPI_TARGET', 'startShift') IS NULL
      ALTER TABLE dbo.DT_KPI_TARGET ADD startShift INT NULL
    `);

    const niks = people.map((person) => person.nik);
    const summary = await prisma.$transaction(async (tx) => {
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
          const entries = await tx.dT_KPI_ENTRY.findMany({
            where: { targetId: { in: targetIds } },
            select: { id: true },
          });
          const entryIds = entries.map((row) => row.id);
          if (entryIds.length) {
            await tx.dT_KPI_ENTRY_FILE.deleteMany({ where: { entryId: { in: entryIds } } });
            await tx.dT_KPI_ENTRY.deleteMany({ where: { id: { in: entryIds } } });
          }
          await tx.dT_KPI_REOPEN.deleteMany({ where: { targetId: { in: targetIds } } });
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
              seasonal: false,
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
      if (missing !== 0) throw new Error(`Masih ada ${missing} target tanpa tanggal relatif`);

      return {
        period: `${period.year}-${String(period.month).padStart(2, '0')}`,
        removedKpis: kpiIds.length,
        people: people.map((person) => ({
          nik: person.nik,
          name: person.name,
          kpis: person.kpis.length,
          targets: person.kpis.reduce((sum, item) => sum + item.targets.length, 0),
        })),
        targets: people.reduce((sum, person) => sum + person.kpis.reduce((inner, item) => inner + item.targets.length, 0), 0),
      };
    }, { timeout: 120000 });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
