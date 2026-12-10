import { PrismaClient } from '@prisma/client';
import { config } from 'dotenv';
import * as XLSX from '../../../TASKMANAGER-FE/node_modules/xlsx';

config();

const FILE = process.argv[2] || 'C:\\Users\\basko\\Downloads\\KPI_FINANCE_2026 (1).xlsx';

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

type Cadence = 'monthly' | 'daily' | 'weekly';

type TargetRow = {
  text: string;
  pointText: string;
  pointDetail: string;
  pointWeight: number;
  methodId: string;
  targetValue: number | null;
  cadence: Cadence;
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

function cadenceOf(value: unknown): Cadence {
  const key = text(value).toLowerCase();
  if (key.includes('harian') || key === 'daily') return 'daily';
  if (key.includes('mingguan') || key === 'weekly') return 'weekly';
  return 'monthly';
}

function methodId(value: unknown, nik: string, target: string): string {
  const id = METHODS[text(value).toLowerCase()];
  if (!id) throw new Error(`Metode tidak dikenal untuk ${nik}: ${text(value)} (${target})`);
  return id;
}

function parsePeople(rows: unknown[][]): Person[] {
  const people: Person[] = [];
  const state: { current: Person | null; kpi: KpiRow | null } = { current: null, kpi: null };

  for (const row of rows.slice(4)) {
    const department = text(row[0]);
    if (department.toLowerCase().startsWith('ringkasan')) {
      state.current = null;
      state.kpi = null;
      continue;
    }
    const nik = nikOf(row[2]);
    if (/^\d{8}$/.test(nik) && state.current?.nik !== nik) {
      state.current = { nik, name: text(row[3]), kpis: [] };
      people.push(state.current);
      state.kpi = null;
    }
    const current = state.current;
    if (!current) continue;

    const title = text(row[4]).replace(/^\d+\.\s*/, '');
    const point = text(row[5]);
    const ringkas = text(row[6]);
    if (title && !/^(total bobot|bobot kpi|jumlah nilai|nilai akhir|kategori)/i.test(title)) {
      const created: KpiRow = {
        title,
        weight: percentOf(row[12]) ?? 0,
        breakdown: [],
        escalation: lines(row[11]),
        targets: [],
      };
      state.kpi = created;
      current.kpis.push(created);
    }
    const kpi = state.kpi;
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
      cadence: cadenceOf(row[9]),
    });
  }
  return people.filter((person) => person.kpis.length > 0);
}

async function main() {
  const book = XLSX.readFile(FILE, { cellDates: true });
  const sheet = book.Sheets['KPI Per Jabatan'];
  if (!sheet) throw new Error('Sheet KPI Per Jabatan tidak ditemukan');
  const people = parsePeople(
    XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' }) as unknown[][],
  );
  if (people.length !== 6) throw new Error(`Jumlah orang ${people.length}, diharapkan 6`);
  const targetCount = people.reduce(
    (sum, person) => sum + person.kpis.reduce((inner, item) => inner + item.targets.length, 0),
    0,
  );
  if (targetCount !== 95) throw new Error(`Jumlah target ${targetCount}, diharapkan 95`);

  const prisma = new PrismaClient();
  try {
    const niks = people.map((person) => person.nik);
    const summary = await prisma.$transaction(
      async (tx) => {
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
              await tx.dT_KPI_ENTRY_CHECK.deleteMany({ where: { entryId: { in: entryIds } } });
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
                    startDay: 1,
                    startShift: 0,
                    dueDate: null,
                    dueDay: 31,
                    dueMonth: null,
                    dueShift: 0,
                    cadence: target.cadence,
                    sortOrder: targetIndex,
                  })),
                },
              },
            });
          }
        }

        const byCadence = await tx.dT_KPI_TARGET.groupBy({
          by: ['cadence'],
          where: { kpi: { ownerNik: { in: niks } } },
          _count: { _all: true },
        });

        return {
          removedKpis: kpiIds.length,
          targets: targetCount,
          cadence: Object.fromEntries(
            byCadence.map((row) => [row.cadence ?? 'null', row._count._all]),
          ),
          people: people.map((person) => ({
            nik: person.nik,
            name: person.name,
            kpis: person.kpis.length,
            targets: person.kpis.reduce((sum, item) => sum + item.targets.length, 0),
          })),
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
