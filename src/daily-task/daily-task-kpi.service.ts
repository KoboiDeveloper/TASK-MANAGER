import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../notifications/push.service';
import { DropboxStorageService } from '../storage/dropbox.storage.service';
import { MailService } from '../utils/mail/mail.service';
import { DailyTaskService } from './daily-task.service';
import { KPI_CATEGORIES, KPI_METHODS } from './daily-task.seed';

type TargetInput = {
  id?: string;
  text: string;
  dueDate?: string | null;
  methodId?: string | null;
  targetValue?: number | null;
};

type KpiInput = {
  id?: string;
  title: string;
  weight: number;
  seasonal?: boolean;
  breakdown?: string[];
  escalation?: string[];
  targets: TargetInput[];
};

const WORK_STATUS = {
  todo: 'Belum dikerjakan',
  doing: 'Sedang dikerjakan',
  done: 'Selesai',
} as const;

type WorkStatus = keyof typeof WORK_STATUS;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7,
  agu: 8, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, des: 12, dec: 12,
};

@Injectable()
export class DailyTaskKpiService implements OnModuleInit {
  private readonly logger = new Logger(DailyTaskKpiService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dailyTask: DailyTaskService,
    private readonly storage: DropboxStorageService,
    private readonly pushService: PushService,
    private readonly mailService: MailService,
  ) {}

  async onModuleInit() {
    try {
      await this.ensureSeed();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Daily task seed skipped: ${message}`);
    }
  }

  async masters() {
    await this.ensureSeed();
    const [methods, categories] = await Promise.all([
      this.prisma.dT_KPI_METHOD.findMany({ orderBy: { sortOrder: 'asc' } }),
      this.prisma.dT_KPI_CATEGORY.findMany({ orderBy: { min: 'desc' } }),
    ]);
    return {
      methods: methods.map((method) => ({
        id: method.id,
        name: method.name,
        hint: method.hint,
        formula: method.formula,
      })),
      categories: categories.map((category) => ({
        id: category.id,
        min: category.min,
        label: category.label,
      })),
    };
  }

  async access(actorNik: string) {
    const profile = await this.profile(actorNik);
    return {
      nik: profile.nik,
      roleId: profile.roleId,
      kpiAdmin: profile.kpiAdmin,
      departmentId: profile.departmentId,
      departmentIds: profile.departmentIds,
      position: profile.position,
      /** HEAD/SUPER/ADMIN/kpiAdmin atau manager HRIS / SM → bisa lihat Tindak lanjut. */
      canSeeTeam: profile.canSeeTeam,
      /** department = seluruh anggota dept; subordinates = staf di bawah pangkatnya saja. */
      teamMode: profile.teamMode,
    };
  }

  async saveMethod(actorNik: string, input: { id?: string; name: string; hint?: string; formula: string }) {
    const name = input.name?.trim();
    const formula = input.formula?.trim();
    if (!name || !formula) throw new BadRequestException('Nama dan rumus wajib diisi');
    const id = (input.id?.trim() || crypto.randomUUID()).slice(0, 40);
    await this.assertMaster(actorNik);
    const hint = input.hint?.trim() ?? '';
    const before = await this.prisma.dT_KPI_METHOD.findUnique({ where: { id } });
    const saved = await this.prisma.$transaction(async (tx) => {
      const row = await tx.dT_KPI_METHOD.upsert({
        where: { id },
        create: { id, name, hint, formula, sortOrder: before?.sortOrder ?? 100 },
        update: { name, hint },
      });
      await this.writeLog(tx, {
        actorNik,
        entityType: 'method',
        entityId: id,
        action: before ? 'update' : 'create',
        summary: `${before ? 'Ubah' : 'Tambah'} metode ${name}`,
        before,
        after: row,
      });
      return row;
    });
    return { id: saved.id, name: saved.name, hint: saved.hint, formula: saved.formula };
  }

  async saveCategory(actorNik: string, input: { id?: string; min: number; label: string }) {
    const label = input.label?.trim();
    const min = Number(input.min);
    await this.assertMaster(actorNik);
    if (!label || !Number.isFinite(min)) throw new BadRequestException('Label dan nilai minimum wajib diisi');
    const id = (input.id?.trim() || `cat-${min}`).slice(0, 40);
    const before = await this.prisma.dT_KPI_CATEGORY.findUnique({ where: { id } });
    const saved = await this.prisma.$transaction(async (tx) => {
      const row = await tx.dT_KPI_CATEGORY.upsert({
        where: { id },
        create: { id, min, label },
        update: { min, label },
      });
      await this.writeLog(tx, {
        actorNik,
        entityType: 'category',
        entityId: id,
        action: before ? 'update' : 'create',
        summary: `${before ? 'Ubah' : 'Tambah'} kategori ${label}`,
        before,
        after: row,
      });
      return row;
    });
    return { id: saved.id, min: saved.min, label: saved.label };
  }

  async myProjects(actorNik: string) {
    const nik = this.assertNik(actorNik);
    const rows = await this.prisma.dT_PROJECT.findMany({
      where: {
        isArchive: false,
        OR: [
          { createdBy: nik },
          { members: { some: { nik } } },
          { tasks: { some: { assignees: { some: { nik } } } } },
        ],
      },
      select: { id: true, name: true, color: true },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => ({ id: row.id, name: row.name, color: row.color ?? null }));
  }

  async sheet(actorNik: string, departmentId: string, nik: string, month: string) {
    this.assertMonth(month);
    const departmentKey = departmentId.trim();
    const employeeNik = this.assertNik(nik);
    const profile = await this.profile(actorNik);
    const seesAll = profile.roleId === 'SUPER' || profile.roleId === 'ADMIN' || profile.kpiAdmin;
    if (!seesAll && !profile.departmentIds.includes(departmentKey)) {
      throw new ForbiddenException('KPI departemen ini tidak bisa dilihat');
    }
    if (employeeNik !== profile.nik) {
      const wideRole =
        profile.roleId === 'HEAD' ||
        profile.roleId === 'SUPER' ||
        profile.roleId === 'ADMIN' ||
        profile.kpiAdmin;
      if (!wideRole && !profile.isTeamLead) {
        throw new ForbiddenException('Karyawan hanya bisa melihat KPI sendiri');
      }
      if (profile.teamMode === 'subordinates') {
        const ok = await this.isSubordinateOf(profile, employeeNik);
        if (!ok) {
          throw new ForbiddenException('Hanya bisa melihat KPI staf bawahan');
        }
      }
    }
    await this.ensureSeed();
    const owned = await this.ownsTemplate(employeeNik);
    const kpis = await this.loadKpis(owned ? null : departmentKey, owned ? employeeNik : null, month);
    const targetIds = kpis.flatMap((kpi) => kpi.targets.map((target) => target.id));
    const [entries, reopens] = targetIds.length
      ? await Promise.all([
          this.prisma.dT_KPI_ENTRY.findMany({
            where: { nik: employeeNik, month, targetId: { in: targetIds } },
            include: {
              files: { orderBy: { uploadedAt: 'asc' } },
              checks: { orderBy: { slotKey: 'asc' } },
              project: { select: { id: true, name: true, color: true } },
            },
          }),
          this.prisma.dT_KPI_REOPEN.findMany({
            where: { nik: employeeNik, month, targetId: { in: targetIds } },
            orderBy: { requestedAt: 'desc' },
          }),
        ])
      : [[], []];
    const latestReopen = new Map<string, (typeof reopens)[number]>();
    for (const row of reopens) {
      if (!latestReopen.has(row.targetId)) latestReopen.set(row.targetId, row);
    }
    const byTarget = Object.fromEntries(
      entries.map((entry) => [
        entry.targetId,
        {
          realisasi: entry.realisasi,
          submittedAt: entry.submittedAt?.toISOString() ?? null,
          note: entry.note,
          workStatus: this.workStatusOf(entry.workStatus),
          project: entry.project
            ? { id: entry.project.id, name: entry.project.name, color: entry.project.color ?? null }
            : null,
          files: entry.files.map((file) => this.presentFile(file)),
          checks: entry.checks.map((check) => ({
            slotKey: check.slotKey,
            checked: Boolean(check.checked),
            note: check.note ?? null,
            checkedAt: check.checkedAt?.toISOString() ?? null,
            checkedBy: check.checkedBy?.trim() ?? null,
          })),
        },
      ]),
    );
    return {
      kpis,
      entries: byTarget,
      reopens: Object.fromEntries([...latestReopen].map(([id, row]) => [id, this.presentReopen(row)])),
      canSubmitRealisasi: await this.mayDecideReopen(profile, departmentKey, employeeNik),
      canDecideReopen: await this.mayDecideReopen(profile, departmentKey, employeeNik),
      canUploadFiles: actorNik.trim() === employeeNik,
      canEditKpi: this.mayEditKpi(profile, departmentKey),
      view:
        profile.roleId === 'STAFF' &&
        !profile.isTeamLead &&
        departmentKey === profile.departmentId &&
        employeeNik === profile.nik
          ? 'staff'
          : 'full',
    };
  }

  async progress(departmentId: string, month: string) {
    this.assertMonth(month);
    await this.ensureSeed();
    const employees = await this.dailyTask.employees(departmentId);
    const niks = employees.map((employee) => employee.nik.trim()).filter((nik) => nik.length === 8);
    const [departmentKpis, personal] = await Promise.all([
      this.loadKpis(departmentId, null, month),
      this.personalKpis(niks, month),
    ]);
    const targetIds = [
      ...departmentKpis,
      ...[...personal.values()].flat(),
    ].flatMap((kpi) => kpi.targets.map((target) => target.id));
    const entries = targetIds.length && niks.length
      ? await this.prisma.dT_KPI_ENTRY.findMany({
          where: {
            month,
            nik: { in: niks },
            targetId: { in: targetIds },
          },
          select: { nik: true, targetId: true, realisasi: true, workStatus: true },
        })
      : [];
    const done = new Set(
      entries
        .filter((entry) => entry.realisasi?.trim())
        .map((entry) => `${entry.nik.trim()}|${entry.targetId}`),
    );
    const statusByKey = new Map(
      entries.map((entry) => [
        `${entry.nik.trim()}|${entry.targetId}`,
        {
          status: this.workStatusOf(entry.workStatus),
          realisasi: entry.realisasi?.trim() || null,
        },
      ]),
    );
    const missingByNik = new Map<string, number>();
    const followUpByNik = new Map<string, number>();
    const onProgressByNik = new Map<string, number>();
    for (const employee of employees) {
      const nik = employee.nik.trim();
      const kpis = personal.get(nik) ?? departmentKpis;
      let missing = 0;
      let followUp = 0;
      let onProgress = 0;
      for (const kpi of kpis) {
        for (const target of kpi.targets) {
          const row = statusByKey.get(`${nik}|${target.id}`);
          const status = row?.status ?? 'todo';
          const needsRealisasi = status === 'done' && !row?.realisasi;
          const overdue = status !== 'done' && this.isPastDue(target.dueDate);
          if (status === 'doing') onProgress += 1;
          if (needsRealisasi) missing += 1;
          if (needsRealisasi || overdue) followUp += 1;
        }
      }
      missingByNik.set(nik, missing);
      followUpByNik.set(nik, followUp);
      onProgressByNik.set(nik, onProgress);
    }
    return employees.map((employee) => {
      const nik = employee.nik.trim();
      const kpis = personal.get(nik) ?? departmentKpis;
      return {
        nik,
        ...this.progressOf(kpis, nik, done),
        missingRealisasi: missingByNik.get(nik) ?? 0,
        followUp: followUpByNik.get(nik) ?? 0,
        onProgress: onProgressByNik.get(nik) ?? 0,
      };
    });
  }

  /**
   * Badge murah: 1 agregat / dept (tanpa fan-out sheet per NIK).
   * Return [{ departmentId, missingRealisasi }].
   */
  async missingRealisasiByDepartments(departmentIds: string[], month: string) {
    this.assertMonth(month);
    const ids = [...new Set(departmentIds.map((id) => id.trim()).filter((id) => /^\d+$/.test(id)))];
    if (!ids.length) return [] as { departmentId: string; missingRealisasi: number }[];

    const rows = await Promise.all(
      ids.map(async (departmentId) => {
        const employees = await this.dailyTask.employees(departmentId);
        const niks = employees.map((e) => e.nik.trim()).filter((nik) => nik.length === 8);
        if (!niks.length) return { departmentId, missingRealisasi: 0 };

        const [departmentKpis, personal] = await Promise.all([
          this.loadKpis(departmentId, null, month),
          this.personalKpis(niks, month),
        ]);
        const targetIds = [
          ...departmentKpis,
          ...[...personal.values()].flat(),
        ].flatMap((kpi) => kpi.targets.map((target) => target.id));
        if (!targetIds.length) return { departmentId, missingRealisasi: 0 };

        const doneEntries = await this.prisma.dT_KPI_ENTRY.findMany({
          where: {
            month,
            nik: { in: niks },
            targetId: { in: targetIds },
            workStatus: 'done',
          },
          select: { realisasi: true },
        });
        const missing = doneEntries.filter((entry) => !entry.realisasi?.trim()).length;
        return { departmentId, missingRealisasi: missing };
      }),
    );
    return rows;
  }

  async createKpi(actorNik: string, departmentId: string, employeeNik: string, month: string, input: KpiInput) {
    await this.assertCanEditKpi(actorNik, departmentId);
    const nik = this.assertNik(employeeNik);
    const period = this.assertMonth(month);
    const owned = await this.ownsTemplate(nik);
    const kpi = await this.prisma.$transaction(async (tx) => {
      const row = await tx.dT_KPI.create({
        data: {
          ...(input.id ? { id: input.id } : {}),
          departmentId: owned ? null : departmentId,
          ownerNik: owned ? nik : null,
          title: this.cleanTitle(input.title),
          weight: input.weight,
          seasonal: Boolean(input.seasonal),
          breakdown: JSON.stringify(this.cleanLines(input.breakdown)),
          escalation: JSON.stringify(this.cleanLines(input.escalation)),
          sortOrder: 1000,
          createdBy: actorNik,
          updatedBy: actorNik,
          targets: { create: await this.targetCreates(input.targets) },
        },
        include: { targets: true },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month: period,
        entityType: 'kpi',
        entityId: row.id,
        kpiId: row.id,
        action: 'create',
        summary: `Tambah KPI ${row.title}`,
        after: row,
      });
      return row;
    });
    const actorName = await this.displayName(actorNik);
    void this.notifyUsers(
      [nik],
      actorNik,
      'KPI Baru',
      `${actorName} menambahkan KPI "${kpi.title}"`,
      this.sheetPath(departmentId, nik),
      'kpi.realisasi',
    );
    return this.presentKpi(kpi, '');
  }

  async updateKpi(actorNik: string, kpiId: string, departmentId: string, employeeNik: string, month: string, input: KpiInput) {
    const existing = await this.prisma.dT_KPI.findUnique({
      where: { id: kpiId },
      include: { targets: true },
    });
    if (!existing) throw new NotFoundException('KPI tidak ditemukan');
    await this.assertCanEditKpi(actorNik, departmentId);
    const nik = this.assertNik(employeeNik);
    const period = this.assertMonth(month);
    const saved = await this.prisma.$transaction(async (tx) => {
      await tx.dT_KPI.update({
        where: { id: kpiId },
        data: {
          title: this.cleanTitle(input.title),
          weight: input.weight,
          seasonal: Boolean(input.seasonal),
          breakdown: JSON.stringify(this.cleanLines(input.breakdown)),
          escalation: JSON.stringify(this.cleanLines(input.escalation)),
          updatedBy: actorNik,
        },
      });
      const incoming = input.targets.filter((target) => target.text?.trim());
      const incomingIds = new Set(incoming.map((target) => target.id).filter(Boolean));
      for (const target of existing.targets) {
        if (incomingIds.has(target.id)) continue;
        const used = await tx.dT_KPI_ENTRY.count({ where: { targetId: target.id } });
        if (used === 0) await tx.dT_KPI_TARGET.delete({ where: { id: target.id } });
      }
      for (const [index, target] of incoming.entries()) {
        const data = await this.targetData(target, index);
        const current = target.id ? existing.targets.find((item) => item.id === target.id) : undefined;
        if (current) {
          await tx.dT_KPI_TARGET.update({
            where: { id: current.id },
            data: data.dueDate ? { ...data, dueDay: null, dueMonth: null, dueShift: null, dueWorkday: null } : data,
          });
        } else {
          await tx.dT_KPI_TARGET.create({
            data: { ...(target.id ? { id: target.id } : {}), kpiId, ...data },
          });
        }
      }
      const row = await tx.dT_KPI.findUnique({ where: { id: kpiId }, include: { targets: true } });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month: period,
        entityType: 'kpi',
        entityId: kpiId,
        kpiId,
        action: 'update',
        summary: `Ubah KPI ${input.title.trim()}`,
        before: existing,
        after: row,
      });
      return row;
    });
    if (!saved) throw new NotFoundException('KPI tidak ditemukan');
    const actorName = await this.displayName(actorNik);
    void this.notifyUsers(
      [nik],
      actorNik,
      'KPI Diperbarui',
      `${actorName} memperbarui KPI "${saved.title}"`,
      this.sheetPath(departmentId, nik),
      'kpi.realisasi',
    );
    return this.presentKpi(saved, '');
  }

  async submitRealisasi(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    realisasi: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    const value = realisasi?.trim();
    if (!value) throw new BadRequestException('Realisasi wajib diisi');
    const actor = await this.profile(actorNik);
    if (!(await this.mayDecideReopen(actor, departmentId, nik))) {
      throw new ForbiddenException('Hanya HEAD atau manager atasan yang bisa mengisi realisasi');
    }
    const target = await this.assertTarget(targetId);
    const current = await this.prisma.dT_KPI_ENTRY.findUnique({
      where: { targetId_nik_month: { targetId, nik, month } },
      select: { workStatus: true, realisasi: true },
    });
    if (this.workStatusOf(current?.workStatus) === 'todo') {
      throw new BadRequestException('Realisasi belum bisa diisi selama status Belum dikerjakan');
    }
    const pointLabel = await this.pointLabel(targetId);
    const previous = current?.realisasi?.trim() || null;
    const changing = Boolean(previous && previous !== value);
    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.dT_KPI_ENTRY.findUnique({
        where: { targetId_nik_month: { targetId, nik, month } },
      });
      const row = await tx.dT_KPI_ENTRY.upsert({
        where: { targetId_nik_month: { targetId, nik, month } },
        create: { targetId, nik, month, realisasi: value, submittedAt: new Date() },
        update: { realisasi: value, submittedAt: new Date() },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month,
        entityType: 'entry',
        entityId: row.id,
        kpiId: target.kpiId,
        action: 'submit',
        summary: changing
          ? `Ubah realisasi "${pointLabel}": ${previous} → ${value}`
          : `Isi realisasi "${pointLabel}": ${value}`,
        before,
        after: row,
      });
      return row;
    });
    const headName = await this.displayName(actorNik);
    void this.notifyUsers(
      [nik],
      actorNik,
      'Realisasi KPI',
      `${headName} ${changing ? 'mengubah' : 'mengisi'} realisasi "${pointLabel}": ${value}`,
      this.sheetPath(departmentId, nik),
      'kpi.realisasi',
    );
    return {
      realisasi: saved.realisasi,
      submittedAt: saved.submittedAt?.toISOString() ?? null,
    };
  }

  async setWorkStatus(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    status: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa mengubah status');
    }
    if (status !== 'todo' && status !== 'doing') {
      throw new BadRequestException('Status hanya bisa Belum dikerjakan atau Sedang dikerjakan');
    }
    const nextStatus: WorkStatus = status === 'doing' ? 'doing' : 'todo';
    const target = await this.assertTarget(targetId);
    const reopened = await this.isReopened(targetId, nik, month);
    if (reopened && nextStatus === 'todo') {
      throw new BadRequestException('Belum dikerjakan tidak bisa dipilih setelah pembukaan disetujui');
    }
    if (this.isPastDue(this.targetDue(month, target)) && !reopened) {
      throw new BadRequestException('Due date target sudah lewat');
    }
    const title = await this.kpiTitle(targetId);
    const targetText = await this.targetText(targetId);
    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.dT_KPI_ENTRY.findUnique({
        where: { targetId_nik_month: { targetId, nik, month } },
      });
      if (before?.workStatus === 'done' && !reopened) {
        throw new BadRequestException('Target yang sudah selesai tidak bisa diubah statusnya');
      }
      if ((before?.workStatus ?? 'todo') === nextStatus) return { row: before, changed: false };
      const row = await tx.dT_KPI_ENTRY.upsert({
        where: { targetId_nik_month: { targetId, nik, month } },
        create: { targetId, nik, month, workStatus: nextStatus },
        update: { workStatus: nextStatus },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month,
        entityType: 'entry',
        entityId: row.id,
        kpiId: target.kpiId,
        action: 'status',
        summary: `Status "${title}" menjadi ${WORK_STATUS[nextStatus]}`,
        before,
        after: row,
      });
      return { row, changed: true };
    });
    if (saved.changed) {
      const name = await this.displayName(nik);
      const supervisors = await this.supervisorsOf(departmentId, nik);
      void this.notifyUsers(
        supervisors.map((head) => head.nik),
        nik,
        'Status KPI',
        `${name} mengubah status "${targetText}" menjadi ${WORK_STATUS[nextStatus]}`,
        this.sheetPath(departmentId, nik),
        'kpi.status',
        supervisors,
      );
    }
    return { workStatus: this.workStatusOf(saved.row?.workStatus) };
  }

  async submitFiles(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    note: string,
    files: Express.Multer.File[],
    projectId?: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa mengunggah file');
    }
    const trimmed = note?.trim() ?? '';
    const cleanProjectId = projectId?.trim() || null;
    if (!trimmed && files.length === 0 && !cleanProjectId) {
      throw new BadRequestException('Isi keterangan, pilih project, atau lampirkan file');
    }
    let linkedProject: { id: string; name: string; color: string | null } | null = null;
    if (cleanProjectId) {
      const isUuid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanProjectId);
      const found = await this.prisma.dT_PROJECT.findFirst({
        where: {
          ...(isUuid ? { id: cleanProjectId } : { shortId: cleanProjectId }),
          OR: [
            { createdBy: nik },
            { members: { some: { nik } } },
            { tasks: { some: { assignees: { some: { nik } } } } },
          ],
        },
        select: { id: true, name: true, color: true },
      });
      if (!found) {
        throw new BadRequestException('Project tidak ditemukan atau tidak bisa diakses');
      }
      linkedProject = { id: found.id, name: found.name, color: found.color ?? null };
    }
    const target = await this.assertTarget(targetId);
    if (
      this.isPastDue(this.targetDue(month, target)) &&
      !(await this.isReopened(targetId, nik, month))
    ) {
      throw new BadRequestException('Due date target sudah lewat');
    }
    const current = await this.prisma.dT_KPI_ENTRY.findUnique({
      where: { targetId_nik_month: { targetId, nik, month } },
      select: { workStatus: true },
    });
    if (current?.workStatus !== 'doing') {
      throw new BadRequestException('Ubah status menjadi Sedang dikerjakan sebelum submit');
    }
    const targetLabel = await this.kpiTitle(targetId);
    const notifyLabel = await this.targetText(targetId);
    const uploaded: { url: string; filename: string; mimeType: string; bytes: number }[] = [];
    for (const file of files) {
      if (!file?.buffer?.length) continue;
      if (file.size > 15 * 1024 * 1024) throw new BadRequestException('Maksimum ukuran file 15MB');
      const filename = (file.originalname || 'file').slice(0, 255);
      const safe = filename.replace(/[^\w.-]+/g, '_');
      const stored = await this.storage.uploadFile(
        `daily-task/${nik}/${month}/${Date.now()}_${safe}`,
        file.buffer,
        file.mimetype || 'application/octet-stream',
      );
      uploaded.push({
        url: stored.url,
        filename,
        mimeType: file.mimetype || 'application/octet-stream',
        bytes: file.size,
      });
    }
    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.dT_KPI_ENTRY.findUnique({
        where: { targetId_nik_month: { targetId, nik, month } },
        include: { files: true },
      });
      const entry = await tx.dT_KPI_ENTRY.upsert({
        where: { targetId_nik_month: { targetId, nik, month } },
        create: {
          targetId,
          nik,
          month,
          note: trimmed || null,
          projectId: linkedProject?.id ?? null,
          workStatus: 'done',
        },
        update: {
          ...(trimmed ? { note: trimmed } : {}),
          ...(linkedProject ? { projectId: linkedProject.id } : {}),
          workStatus: 'done',
        },
      });
      if (uploaded.length) {
        await tx.dT_KPI_ENTRY_FILE.createMany({
          data: uploaded.map((file) => ({ ...file, entryId: entry.id, uploadedBy: actorNik, kind: 'task' })),
        });
      }
      const after = await tx.dT_KPI_ENTRY.findUnique({
        where: { id: entry.id },
        include: { files: true },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month,
        entityType: 'file',
        entityId: entry.id,
        kpiId: target.kpiId,
        action: 'upload',
        summary: trimmed
          ? `Selesai "${targetLabel}": ${trimmed}`
          : `Selesai "${targetLabel}" · unggah ${uploaded.length} file`,
        before,
        after,
      });
      return after;
    });
    const name = await this.displayName(nik);
    const supervisors = await this.supervisorsOf(departmentId, nik);
    void this.notifyUsers(
      supervisors.map((head) => head.nik),
      nik,
      'Status KPI',
      `${name} menyelesaikan target "${notifyLabel}"`,
      this.sheetPath(departmentId, nik),
      'kpi.status',
      supervisors,
    );
    return {
      note: saved?.note ?? null,
      workStatus: 'done' as const,
      project: linkedProject,
      files: (saved?.files ?? []).map((file) => this.presentFile(file)),
    };
  }

  async submitExtraFiles(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    files: Express.Multer.File[],
    slotKey?: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa menambah file');
    }
    if (!files.length) throw new BadRequestException('Lampirkan file tambahan');
    const target = await this.assertTarget(targetId);
    const periodic = target.cadence === 'daily' || target.cadence === 'weekly';
    const cleanSlot = slotKey?.trim() ? slotKey.trim().slice(0, 20) : null;
    let entry = await this.prisma.dT_KPI_ENTRY.findUnique({
      where: { targetId_nik_month: { targetId, nik, month } },
    });
    if (!periodic && entry?.workStatus !== 'done') {
      throw new BadRequestException('File tambahan hanya bisa ditambah setelah target selesai');
    }
    const extraLabel = await this.kpiTitle(targetId);
    const notifyLabel = await this.targetText(targetId);
    const uploaded = await this.storeUploads(nik, month, files);
    const saved = await this.prisma.$transaction(async (tx) => {
      if (!entry) {
        entry = await tx.dT_KPI_ENTRY.create({
          data: { targetId, nik, month, workStatus: 'doing' },
        });
      }
      await tx.dT_KPI_ENTRY_FILE.createMany({
        data: uploaded.map((file) => ({
          ...file,
          entryId: entry!.id,
          uploadedBy: actorNik,
          kind: cleanSlot ? 'task' : 'extra',
          slotKey: cleanSlot,
        })),
      });
      const after = await tx.dT_KPI_ENTRY.findUnique({
        where: { id: entry.id },
        include: { files: { orderBy: { uploadedAt: 'asc' } } },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month,
        entityType: 'file',
        entityId: entry.id,
        kpiId: target.kpiId,
        action: 'extra',
        summary: cleanSlot
          ? `Unggah ${uploaded.length} dokumen (${cleanSlot}) pada "${extraLabel}"`
          : `Tambah ${uploaded.length} file tambahan pada "${extraLabel}"`,
        after,
      });
      return after;
    });
    const name = await this.displayName(nik);
    const supervisors = await this.supervisorsOf(departmentId, nik);
    void this.notifyUsers(
      supervisors.map((head) => head.nik),
      nik,
      'File tambahan KPI',
      `${name} menambah file tambahan pada "${notifyLabel}"`,
      this.sheetPath(departmentId, nik),
      'kpi.status',
      supervisors,
    );
    return { files: (saved?.files ?? []).map((file) => this.presentFile(file)) };
  }

  private periodicSlotCount(cadence: string, month: string) {
    if (cadence === 'weekly') return 4;
    const [yearText, monthText] = month.split('-');
    const year = Number(yearText);
    const monthIndex = Number(monthText) - 1;
    const days = new Date(year, monthIndex + 1, 0).getDate();
    let count = 0;
    for (let day = 1; day <= days; day += 1) {
      const dow = new Date(year, monthIndex, day).getDay();
      if (dow !== 0 && dow !== 6) count += 1;
    }
    return count;
  }

  async toggleCheck(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    slotKey: string,
    checked: boolean,
    note?: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa mencentang ceklist');
    }
    const cleanSlot = slotKey?.trim().slice(0, 20);
    if (!cleanSlot) throw new BadRequestException('Slot ceklist wajib diisi');
    const target = await this.assertTarget(targetId);
    if (target.cadence !== 'daily' && target.cadence !== 'weekly') {
      throw new BadRequestException('Target ini bukan ceklist harian/mingguan');
    }
    const totalSlots = this.periodicSlotCount(target.cadence, month);
    const pointLabel = await this.pointLabel(targetId);
    const saved = await this.prisma.$transaction(async (tx) => {
      const entry = await tx.dT_KPI_ENTRY.upsert({
        where: { targetId_nik_month: { targetId, nik, month } },
        create: { targetId, nik, month, workStatus: checked ? 'doing' : 'todo' },
        update: {},
      });
      await tx.dT_KPI_ENTRY_CHECK.upsert({
        where: { entryId_slotKey: { entryId: entry.id, slotKey: cleanSlot } },
        create: {
          entryId: entry.id,
          slotKey: cleanSlot,
          checked: Boolean(checked),
          note: note?.trim() ? note.trim().slice(0, 500) : null,
          checkedAt: checked ? new Date() : null,
          checkedBy: checked ? actorNik.trim() : null,
        },
        update: {
          checked: Boolean(checked),
          ...(note !== undefined ? { note: note?.trim() ? note.trim().slice(0, 500) : null } : {}),
          checkedAt: checked ? new Date() : null,
          checkedBy: checked ? actorNik.trim() : null,
        },
      });
      const checks = await tx.dT_KPI_ENTRY_CHECK.findMany({
        where: { entryId: entry.id },
        orderBy: { slotKey: 'asc' },
      });
      const prevStatus = this.workStatusOf(entry.workStatus);
      const checkedCount = checks.filter((item) => item.checked).length;
      const nextStatus: WorkStatus =
        checkedCount === 0 ? 'todo' : checkedCount >= totalSlots ? 'done' : 'doing';
      await tx.dT_KPI_ENTRY.update({
        where: { id: entry.id },
        data: { workStatus: nextStatus },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month,
        entityType: 'entry',
        entityId: entry.id,
        kpiId: target.kpiId,
        action: 'check',
        summary: `${checked ? 'Ceklist' : 'Batal ceklist'} ${cleanSlot} "${pointLabel}" (${checkedCount}/${totalSlots})`,
      });
      return {
        completedNow: nextStatus === 'done' && prevStatus !== 'done',
        checkedCount,
        workStatus: nextStatus,
        checks: checks.map((item) => ({
          slotKey: item.slotKey,
          checked: Boolean(item.checked),
          note: item.note ?? null,
          checkedAt: item.checkedAt?.toISOString() ?? null,
          checkedBy: item.checkedBy?.trim() ?? null,
        })),
      };
    });
    if (saved.completedNow) {
      const name = await this.displayName(nik);
      const supervisors = await this.supervisorsOf(departmentId, nik);
      void this.notifyUsers(
        supervisors.map((head) => head.nik),
        nik,
        'Ceklist KPI Selesai',
        `${name} menyelesaikan seluruh ceklist "${pointLabel}" (${saved.checkedCount}/${totalSlots})`,
        this.sheetPath(departmentId, nik),
        'kpi.status',
        supervisors,
      );
    }
    return { workStatus: saved.workStatus, checks: saved.checks };
  }

  async requestReopen(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    file: Express.Multer.File | undefined,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa mengajukan pembukaan');
    }
    if (!file?.buffer?.length) throw new BadRequestException('Unggah BA terlebih dahulu');
    const target = await this.assertTarget(targetId);
    if (!this.isPastDue(this.targetDue(month, target))) {
      throw new BadRequestException('Target ini belum melewati due date');
    }
    const latest = await this.latestReopen(targetId, nik, month);
    if (latest?.status === 'pending') throw new BadRequestException('Permohonan BA masih menunggu keputusan');
    if (latest?.status === 'approved') throw new BadRequestException('Pembukaan upload sudah disetujui');
    const [stored] = await this.storeUploads(nik, month, [file]);
    const saved = await this.prisma.dT_KPI_REOPEN.create({
      data: {
        targetId,
        nik,
        month,
        baUrl: stored.url,
        baFilename: stored.filename,
        mimeType: stored.mimeType,
        bytes: stored.bytes,
      },
    });
    const targetText = await this.targetText(targetId);
    const name = await this.displayName(nik);
    const supervisors = await this.supervisorsOf(departmentId, nik);
    void this.notifyUsers(
      supervisors.map((head) => head.nik),
      nik,
      'Permohonan pembukaan upload KPI',
      `${name} mengajukan pembukaan upload "${targetText}"`,
      this.sheetPath(departmentId, nik),
      'kpi.status',
      supervisors,
    );
    return this.presentReopen(saved);
  }

  async decideReopen(
    actorNik: string,
    departmentId: string,
    reopenId: string,
    decision: string,
  ) {
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new BadRequestException('Keputusan harus setujui atau tolak');
    }
    const row = await this.prisma.dT_KPI_REOPEN.findUnique({ where: { id: reopenId } });
    if (!row) throw new NotFoundException('Permohonan tidak ditemukan');
    if (row.status !== 'pending') throw new BadRequestException('Permohonan ini sudah diputuskan');
    const profile = await this.profile(actorNik);
    if (!(await this.mayDecideReopen(profile, departmentId, row.nik))) {
      throw new ForbiddenException(
        'Hanya HEAD atau manager atasan yang bisa memutuskan permohonan',
      );
    }
    const saved = await this.prisma.dT_KPI_REOPEN.update({
      where: { id: reopenId },
      data: { status: decision, decidedAt: new Date(), decidedBy: this.assertNik(actorNik) },
    });
    const targetText = await this.targetText(row.targetId);
    const actorName = await this.displayName(actorNik);
    const verb = decision === 'approved' ? 'menyetujui' : 'menolak';
    void this.notifyUsers(
      [row.nik.trim()],
      actorNik,
      'Pembukaan upload KPI',
      `${actorName} ${verb} pembukaan upload "${targetText}"`,
      this.sheetPath(departmentId, row.nik),
      'kpi.realisasi',
    );
    return this.presentReopen(saved);
  }

  async logs(departmentId: string, nik: string | undefined, month: string, kpiId: string | undefined) {
    this.assertMonth(month);
    const kpi = kpiId?.trim();
    if (kpi && !/^[0-9a-f-]{36}$/i.test(kpi)) throw new BadRequestException('KPI tidak valid');
    const rows = await this.prisma.dT_KPI_LOG.findMany({
      where: {
        departmentId,
        month,
        ...(kpi ? { kpiId: kpi } : {}),
        ...(nik?.trim() ? { subjectNik: this.assertNik(nik) } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const entryIds = [
      ...new Set(
        rows
          .filter((row) => row.entityType === 'entry' || row.entityType === 'file')
          .map((row) => row.entityId.trim())
          .filter(Boolean),
      ),
    ];
    const entries = entryIds.length
      ? await this.prisma.dT_KPI_ENTRY.findMany({
          where: { id: { in: entryIds } },
          select: {
            id: true,
            targetId: true,
            target: {
              select: {
                text: true,
                kpiId: true,
                kpi: { select: { title: true } },
              },
            },
          },
        })
      : [];
    const entryById = new Map(
      entries.map((entry) => [entry.id.trim().toLowerCase(), entry]),
    );

    const targetIdsFromJson = new Set<string>();
    for (const row of rows) {
      const key = row.entityId.trim().toLowerCase();
      if (entryById.has(key)) continue;
      for (const raw of [row.afterJson, row.beforeJson]) {
        const tid = this.targetIdFromLogJson(raw);
        if (tid) targetIdsFromJson.add(tid);
      }
    }
    const orphanTargets = targetIdsFromJson.size
      ? await this.prisma.dT_KPI_TARGET.findMany({
          where: { id: { in: [...targetIdsFromJson] } },
          select: {
            id: true,
            text: true,
            kpiId: true,
            kpi: { select: { title: true } },
          },
        })
      : [];
    const targetById = new Map(
      orphanTargets.map((t) => [t.id.trim().toLowerCase(), t]),
    );

    const clip = (text: string) =>
      text.length > 80 ? `${text.slice(0, 77)}...` : text;

    const actorNiks = [
      ...new Set(rows.map((row) => row.actorNik.trim()).filter(Boolean)),
    ];
    const actors = actorNiks.length
      ? await this.prisma.dT_USER.findMany({
          where: { nik: { in: actorNiks } },
          select: { nik: true, nama: true, photo: true },
        })
      : [];
    const actorByNik = new Map(
      actors.map((actor) => [
        actor.nik.trim(),
        {
          name: actor.nama?.trim() || actor.nik.trim(),
          photo: actor.photo?.trim() || null,
        },
      ]),
    );

    return rows.map((row) => {
      const entry = entryById.get(row.entityId.trim().toLowerCase());
      let targetId = entry?.targetId?.trim() ?? null;
      let kpiId = entry?.target?.kpiId ?? null;
      let title = entry?.target?.kpi?.title?.trim() || null;

      if (!title) {
        const fromJson =
          this.targetIdFromLogJson(row.afterJson) ||
          this.targetIdFromLogJson(row.beforeJson);
        if (fromJson) {
          const target = targetById.get(fromJson.toLowerCase());
          targetId = target?.id ?? fromJson;
          kpiId = target?.kpiId ?? null;
          title = target?.kpi?.title?.trim() || null;
        }
      }

      const kpiTitle = title ? clip(title) : null;
      let summary = row.summary;
      // log lama status tanpa judul KPI → sisipkan title
      if (kpiTitle && row.action === 'status' && !summary.includes('"')) {
        summary = summary.replace(
          /^Status menjadi (.+)$/i,
          `Status "${kpiTitle}" menjadi $1`,
        );
      }
      const actor = actorByNik.get(row.actorNik.trim());
      return {
        id: row.id,
        actorNik: row.actorNik.trim(),
        actorName: actor?.name ?? row.actorNik.trim(),
        actorPhoto: actor?.photo ?? null,
        subjectNik: row.subjectNik?.trim() ?? null,
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        targetId,
        kpiId,
        kpiTitle,
        targetText: kpiTitle,
        summary,
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  private targetIdFromLogJson(raw: string | null | undefined): string | null {
    if (!raw?.trim()) return null;
    try {
      const parsed = JSON.parse(raw) as { targetId?: unknown };
      return typeof parsed?.targetId === 'string' ? parsed.targetId.trim() : null;
    } catch {
      return null;
    }
  }

  private async ensureSeed() {
    for (const [index, method] of KPI_METHODS.entries()) {
      await this.prisma.dT_KPI_METHOD.upsert({
        where: { id: method.id },
        create: { ...method, sortOrder: index },
        update: {},
      });
    }
    for (const category of KPI_CATEGORIES) {
      await this.prisma.dT_KPI_CATEGORY.upsert({
        where: { id: category.id },
        create: category,
        update: {},
      });
    }
  }

  private async ownsTemplate(nik: string) {
    const count = await this.prisma.dT_KPI.count({ where: { ownerNik: nik } });
    return count > 0;
  }

  private async personalKpis(niks: string[], month: string) {
    const grouped = new Map<string, ReturnType<DailyTaskKpiService['presentKpi']>[]>();
    if (niks.length === 0) return grouped;
    const rows = await this.prisma.dT_KPI.findMany({
      where: { ownerNik: { in: niks } },
      include: { targets: { orderBy: { sortOrder: 'asc' } } },
      orderBy: { sortOrder: 'asc' },
    });
    for (const row of rows) {
      const nik = row.ownerNik?.trim();
      if (!nik) continue;
      const list = grouped.get(nik) ?? [];
      list.push(this.presentKpi(row, month));
      grouped.set(nik, list);
    }
    return grouped;
  }

  private async loadKpis(departmentId: string | null, ownerNik: string | null, month: string) {
    const rows = await this.prisma.dT_KPI.findMany({
      where: ownerNik ? { ownerNik } : { departmentId, ownerNik: null },
      include: { targets: { orderBy: { sortOrder: 'asc' } } },
      orderBy: { sortOrder: 'asc' },
    });
    return rows.map((row) => this.presentKpi(row, month));
  }

  private presentKpi(
    row: {
      id: string;
      title: string;
      weight: Prisma.Decimal | number;
      seasonal: boolean;
      breakdown: string;
      escalation: string;
      targets: Array<{
        id: string;
        text: string;
        startDate?: Date | null;
        startDay?: number | null;
        startShift?: number | null;
        dueDate: Date | null;
        dueDay: number | null;
        dueMonth: number | null;
        dueShift: number | null;
        dueWorkday: number | null;
        cadence?: string | null;
        pointGroup: number | null;
        pointWeight: Prisma.Decimal | number | null;
        pointText: string | null;
        pointDetail: string | null;
        methodId: string | null;
        targetValue: Prisma.Decimal | number | null;
      }>;
    },
    month: string,
  ) {
    return {
      id: row.id,
      title: row.title,
      seasonal: row.seasonal,
      weight: Number(row.weight),
      breakdown: this.readLines(row.breakdown),
      escalation: this.readLines(row.escalation),
      targets: [...row.targets]
        .sort((a, b) => ('sortOrder' in a && 'sortOrder' in b ? Number(a.sortOrder) - Number(b.sortOrder) : 0))
        .map((target) => ({
          id: target.id,
          text: target.text,
          startDate: this.targetStart(month, target),
          dueDate: this.targetDue(month, target),
          cadence: target.cadence ?? null,
          methodId: target.methodId,
          targetValue: target.targetValue == null ? null : Number(target.targetValue),
          pointGroup: target.pointGroup,
          pointWeight: target.pointWeight == null ? null : Number(target.pointWeight),
          pointText: target.pointText,
          pointDetail: target.pointDetail,
        })),
    };
  }

  private async targetCreates(targets: TargetInput[]) {
    const clean = targets.filter((target) => target.text?.trim());
    if (clean.length === 0) throw new BadRequestException('Minimal satu target');
    const rows = [];
    for (const [index, target] of clean.entries()) {
      rows.push({ ...(target.id ? { id: target.id } : {}), ...(await this.targetData(target, index)) });
    }
    return rows;
  }

  private async targetData(target: TargetInput, sortOrder: number) {
    const methodId = target.methodId?.trim() || null;
    if (methodId) {
      const method = await this.prisma.dT_KPI_METHOD.findUnique({ where: { id: methodId } });
      if (!method) throw new BadRequestException('Metode penilaian tidak dikenal');
    }
    const parsed = this.parseDate(target.dueDate);
    return {
      text: target.text.trim(),
      methodId,
      targetValue: target.targetValue == null || Number.isNaN(Number(target.targetValue)) ? null : Number(target.targetValue),
      dueDate: parsed,
      sortOrder,
    };
  }

  private async assertTarget(targetId: string) {
    const target = await this.prisma.dT_KPI_TARGET.findUnique({ where: { id: targetId } });
    if (!target) throw new NotFoundException('Target tidak ditemukan');
    return target;
  }

  private presentFile(file: {
    id: string;
    filename: string;
    mimeType: string;
    bytes: number;
    url: string;
    kind?: string | null;
    slotKey?: string | null;
    uploadedAt: Date;
  }) {
    return {
      id: file.id,
      name: file.filename,
      type: file.mimeType,
      size: file.bytes,
      url: file.url,
      kind: file.kind === 'extra' ? 'extra' as const : 'task' as const,
      slotKey: file.slotKey ?? null,
      uploadedAt: file.uploadedAt.toISOString(),
    };
  }

  private presentReopen(row: {
    id: string;
    status: string;
    requestedAt: Date;
    decidedAt: Date | null;
    baUrl: string;
    baFilename: string;
    mimeType: string;
    bytes: number;
  }) {
    return {
      id: row.id,
      status: row.status === 'approved' || row.status === 'rejected' ? row.status : 'pending',
      requestedAt: row.requestedAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      ba: {
        name: row.baFilename,
        type: row.mimeType,
        size: row.bytes,
        url: row.baUrl,
      },
    };
  }

  private async storeUploads(nik: string, month: string, files: Express.Multer.File[]) {
    const uploaded: { url: string; filename: string; mimeType: string; bytes: number }[] = [];
    for (const file of files) {
      if (!file?.buffer?.length) continue;
      if (file.size > 15 * 1024 * 1024) throw new BadRequestException('Maksimum ukuran file 15MB');
      const filename = (file.originalname || 'file').slice(0, 255);
      const safe = filename.replace(/[^\w.-]+/g, '_');
      const stored = await this.storage.uploadFile(
        `daily-task/${nik}/${month}/${Date.now()}_${safe}`,
        file.buffer,
        file.mimetype || 'application/octet-stream',
      );
      uploaded.push({
        url: stored.url,
        filename,
        mimeType: file.mimetype || 'application/octet-stream',
        bytes: file.size,
      });
    }
    if (uploaded.length === 0) throw new BadRequestException('Lampirkan file');
    return uploaded;
  }

  private async latestReopen(targetId: string, nik: string, month: string) {
    return this.prisma.dT_KPI_REOPEN.findFirst({
      where: { targetId, nik, month },
      orderBy: { requestedAt: 'desc' },
    });
  }

  private async isReopened(targetId: string, nik: string, month: string) {
    const latest = await this.latestReopen(targetId, nik, month);
    return latest?.status === 'approved';
  }

  private isPastDue(label: string | null) {
    const date = label ? this.parseDate(label) : null;
    if (!date) return false;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return date < today;
  }

  private pangkatRank(position: string | null | undefined) {
    const p = (position ?? '').trim().toUpperCase();
    if (p === 'DIREKTUR') return 0;
    if (p === 'MANAGER SENIOR') return 1;
    if (p === 'MANAGER') return 2;
    if (p.startsWith('MANAGER ASS')) return 3;
    if (p === 'SUPERVISOR') return 4;
    if (p === 'STAFF') return 5;
    return 6;
  }

  private isManagerPangkat(position: string | null | undefined) {
    const p = (position ?? '').trim().toUpperCase();
    return (
      p === 'DIREKTUR' ||
      p === 'MANAGER SENIOR' ||
      p === 'MANAGER' ||
      p.startsWith('MANAGER ASS')
    );
  }

  private async profile(actorNik: string) {
    const nik = this.assertNik(actorNik);
    const user = await this.prisma.dT_USER.findUnique({
      where: { nik },
      select: { roleId: true, kpiAdmin: true },
    });
    const [departmentId, extraIds, position, smLead] = await Promise.all([
      this.departmentOf(nik),
      this.extraDepartmentsOf(nik),
      this.positionOf(nik),
      this.isSmLead(nik),
    ]);
    const departmentIds = [...new Set([departmentId, ...extraIds].filter((id): id is string => Boolean(id)))];
    const roleId = user?.roleId ?? 'STAFF';
    const kpiAdmin = roleId === 'HEAD' && Boolean(user?.kpiAdmin);
    const wideTeam =
      roleId === 'HEAD' || roleId === 'SUPER' || roleId === 'ADMIN' || kpiAdmin;
    const isTeamLead = wideTeam || this.isManagerPangkat(position) || smLead;
    const teamMode: 'department' | 'subordinates' | 'none' = wideTeam
      ? 'department'
      : isTeamLead
        ? 'subordinates'
        : 'none';
    return {
      nik,
      roleId,
      kpiAdmin,
      departmentId,
      departmentIds,
      position,
      isTeamLead,
      canSeeTeam: teamMode !== 'none',
      teamMode,
    };
  }

  private async positionOf(nik: string) {
    const rows = await this.prisma.$queryRaw<{ position: string | null }[]>`
      SELECT TOP 1 ISNULL(LTRIM(RTRIM(pk.PangkatStr)), '') AS position
      FROM hris.dbo.tblpegawai t1
      INNER JOIN (
        SELECT
          tj.PegawaiIDLng,
          tj.PangkatIDLng,
          ROW_NUMBER() OVER (PARTITION BY tj.PegawaiIDLng ORDER BY tj.PegawaiJabatanIDLng DESC) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      ) l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      LEFT JOIN hris.dbo.tblpangkat pk ON pk.PangkatIDLng = l.PangkatIDLng
      WHERE LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT = ${nik.trim()}
    `;
    return rows[0]?.position?.trim() || '';
  }

  private async isSmLead(nik: string) {
    const rows = await this.prisma.$queryRaw<{ ok: number }[]>`
      SELECT TOP 1 1 AS ok
      FROM hris.dbo.SM_DEPT_LIST l
      WHERE l.STATUS = 1
        AND l.NIK IS NOT NULL
        AND LTRIM(RTRIM(l.NIK)) COLLATE DATABASE_DEFAULT = ${nik.trim()}
    `;
    return rows.length > 0;
  }

  private async isSubordinateOf(
    profile: { nik: string; position: string },
    employeeNik: string,
  ) {
    if (employeeNik === profile.nik) return false;
    const theirPosition = await this.positionOf(employeeNik);
    return this.pangkatRank(theirPosition) > this.pangkatRank(profile.position);
  }

  private async extraDepartmentsOf(nik: string) {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT LTRIM(RTRIM(CONVERT(varchar(30), t.DepartemenIDLng))) AS id
      FROM hris.dbo.SM_DEPT_LIST l
      INNER JOIN hris.dbo.SM_DEPT_DETAIL d
        ON LTRIM(RTRIM(d.NIK_SM)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(l.NIK)) COLLATE DATABASE_DEFAULT
      INNER JOIN hris.dbo.tbldepartemen t
        ON LTRIM(RTRIM(t.KodeDepartemenStr)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(d.DEPT)) COLLATE DATABASE_DEFAULT
      WHERE l.STATUS = 1
        AND l.NIK IS NOT NULL
        AND LTRIM(RTRIM(l.NIK)) COLLATE DATABASE_DEFAULT = ${nik.trim()}
    `;
    return rows.map((row) => row.id?.trim()).filter((id): id is string => Boolean(id));
  }

  private mayEditKpi(profile: { roleId: string; kpiAdmin: boolean; departmentId: string | null }, departmentId: string) {
    if (profile.roleId === 'SUPER' || profile.roleId === 'ADMIN') return true;
    return profile.kpiAdmin && profile.departmentId === departmentId;
  }

  private async assertCanEditKpi(actorNik: string, departmentId: string) {
    const profile = await this.profile(actorNik);
    if (!this.mayEditKpi(profile, departmentId)) {
      throw new ForbiddenException('KPI departemen ini tidak bisa diubah');
    }
  }

  private async assertMaster(actorNik: string) {
    const profile = await this.profile(actorNik);
    if (profile.roleId !== 'SUPER' && profile.roleId !== 'ADMIN') {
      throw new ForbiddenException('Master KPI hanya bisa diubah admin');
    }
  }

  private async isHeadOf(actorNik: string, departmentId: string) {
    const nik = actorNik?.trim() ?? '';
    if (!/^\d{8}$/.test(nik)) return false;
    const user = await this.prisma.dT_USER.findUnique({
      where: { nik },
      select: { roleId: true },
    });
    if (user?.roleId !== 'HEAD') return false;
    const department = await this.departmentOf(actorNik);
    return department === departmentId;
  }

  /** HEAD dept, atau manager/SM atas bawahan (pangkat lebih rendah). */
  private async mayDecideReopen(
    profile: {
      nik: string
      roleId: string
      kpiAdmin: boolean
      departmentIds: string[]
      position: string
      isTeamLead: boolean
      teamMode: 'department' | 'subordinates' | 'none'
    },
    departmentId: string,
    subjectNik: string,
  ) {
    const dept = departmentId.trim();
    const subject = subjectNik.trim();
    if (!dept || !subject) return false;
    if (await this.isHeadOf(profile.nik, dept)) return true;
    if (profile.roleId === 'SUPER' || profile.roleId === 'ADMIN') return true;
    if (profile.kpiAdmin && profile.departmentIds.includes(dept)) return true;
    if (!profile.isTeamLead || profile.teamMode !== 'subordinates') return false;
    if (!profile.departmentIds.includes(dept)) return false;
    return this.isSubordinateOf(profile, subject);
  }

  private async departmentOf(nik: string) {
    const rows = await this.prisma.$queryRaw<{ id: string | null }[]>`
      SELECT TOP 1 LTRIM(RTRIM(CONVERT(varchar(30), l.DepartemenIDLng))) AS id
      FROM hris.dbo.tblpegawai t1
      INNER JOIN (
        SELECT
          tj.PegawaiIDLng,
          tj.DepartemenIDLng,
          ROW_NUMBER() OVER (PARTITION BY tj.PegawaiIDLng ORDER BY tj.PegawaiJabatanIDLng DESC) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      ) l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      WHERE LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT = ${nik.trim()}
    `;
    return rows[0]?.id?.trim() || null;
  }

  private progressOf(
    kpis: Array<{ weight: number; targets: { id: string }[] }>,
    nik: string,
    done: Set<string>,
  ) {
    let pending = 0;
    let completed = 0;
    let targetTotal = 0;
    let earned = 0;
    let weight = 0;
    for (const kpi of kpis) {
      weight += kpi.weight;
      const total = kpi.targets.length;
      if (total === 0) continue;
      const finished = kpi.targets.filter((target) => done.has(`${nik}|${target.id}`)).length;
      targetTotal += total;
      completed += finished;
      pending += total - finished;
      earned += (kpi.weight * finished) / total;
    }
    return {
      pending,
      completed,
      total: targetTotal,
      weightPercent: weight === 0 ? 0 : Math.round((earned / weight) * 100),
    };
  }

  private workStatusOf(value: string | null | undefined): WorkStatus {
    return value === 'doing' || value === 'done' ? value : 'todo';
  }

  private sheetPath(departmentId: string, nik: string) {
    return `/dashboard/daily-task/${departmentId.trim()}?user=${encodeURIComponent(nik.trim())}`;
  }

  private async targetText(targetId: string) {
    const target = await this.prisma.dT_KPI_TARGET.findUnique({
      where: { id: targetId },
      select: { text: true },
    });
    const text = target?.text?.trim() || 'target';
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  }

  private async pointLabel(targetId: string) {
    const target = await this.prisma.dT_KPI_TARGET.findUnique({
      where: { id: targetId },
      select: { pointText: true, text: true },
    });
    const text = target?.pointText?.trim() || target?.text?.trim() || 'target';
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  }

  /** Judul KPI untuk history log (bukan point/target text). */
  private async kpiTitle(targetId: string) {
    const target = await this.prisma.dT_KPI_TARGET.findUnique({
      where: { id: targetId },
      select: { kpi: { select: { title: true } }, text: true },
    });
    const text = target?.kpi?.title?.trim() || target?.text?.trim() || 'KPI';
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  }

  private async displayName(nik: string) {
    const user = await this.prisma.dT_USER.findUnique({
      where: { nik: this.assertNik(nik) },
      select: { nama: true },
    });
    return user?.nama?.trim() || nik;
  }

  private async headsOf(departmentId: string) {
    const id = departmentId.trim();
    if (!/^\d+$/.test(id)) return [];
    const rows = await this.prisma.$queryRaw<{ nik: string; email: string | null; nama: string | null }[]>`
      SELECT LTRIM(RTRIM(u.nik)) AS nik,
             NULLIF(LTRIM(RTRIM(u.email)), '') AS email,
             u.nama AS nama
      FROM DT_USER u
      INNER JOIN hris.dbo.tblpegawai t1
        ON LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(u.nik)) COLLATE DATABASE_DEFAULT
      INNER JOIN (
        SELECT
          tj.PegawaiIDLng,
          tj.DepartemenIDLng,
          ROW_NUMBER() OVER (PARTITION BY tj.PegawaiIDLng ORDER BY tj.PegawaiJabatanIDLng DESC) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      ) l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      WHERE u.roleId = 'HEAD'
        AND u.statusActive = 1
        AND LTRIM(RTRIM(CONVERT(varchar(30), l.DepartemenIDLng))) = ${id}
    `;
    return rows.filter((row) => row.nik);
  }

  /** Gabungan HEAD departemen + Manager/SM HRIS di departemen tersebut (deduplikasi, tanpa subjek). */
  private async supervisorsOf(departmentId: string, employeeNik?: string) {
    const id = departmentId.trim();
    if (!/^\d+$/.test(id)) return [];
    const subject = employeeNik?.trim() ?? '';
    const rows = await this.prisma.$queryRaw<
      { nik: string; email: string | null; nama: string | null; position: string | null }[]
    >`
      SELECT LTRIM(RTRIM(u.nik)) AS nik,
             NULLIF(LTRIM(RTRIM(u.email)), '') AS email,
             u.nama AS nama,
             j.JabatanStr AS position
      FROM DT_USER u
      INNER JOIN hris.dbo.tblpegawai t1
        ON LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(u.nik)) COLLATE DATABASE_DEFAULT
      INNER JOIN (
        SELECT
          tj.PegawaiIDLng,
          tj.DepartemenIDLng,
          tj.JabatanIDLng,
          ROW_NUMBER() OVER (PARTITION BY tj.PegawaiIDLng ORDER BY tj.PegawaiJabatanIDLng DESC) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      ) l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      LEFT JOIN hris.dbo.tbljabatan j ON j.JabatanIDLng = l.JabatanIDLng
      WHERE u.statusActive = 1
        AND LTRIM(RTRIM(CONVERT(varchar(30), l.DepartemenIDLng))) = ${id}
        AND (
          u.roleId = 'HEAD'
          OR UPPER(ISNULL(j.JabatanStr, '')) LIKE '%MANAGER%'
          OR UPPER(ISNULL(j.JabatanStr, '')) LIKE '%KEPALA%'
          OR UPPER(ISNULL(j.JabatanStr, '')) LIKE '%HEAD%'
        )
    `;
    const seen = new Set<string>();
    const out: { nik: string; email: string | null; nama: string | null }[] = [];
    for (const row of rows) {
      const nik = row.nik?.trim();
      if (!nik || nik === subject || seen.has(nik)) continue;
      seen.add(nik);
      out.push({ nik, email: row.email, nama: row.nama });
    }
    return out;
  }

  /** Cron pagi (08:30 WIB, Senin–Jumat): pengingat jatuh tempo target KPI bulanan & mingguan. */
  async sendKpiDueReminders(nowWib: Date): Promise<{ usersNotified: number; emailsSent: number }> {
    const year = nowWib.getUTCFullYear();
    const monthIndex = nowWib.getUTCMonth();
    const day = nowWib.getUTCDate();
    const monthKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
    const todayIso = `${monthKey}-${String(day).padStart(2, '0')}`;
    const tomorrow = new Date(Date.UTC(year, monthIndex, day + 1));
    const tomorrowIso = `${tomorrow.getUTCFullYear()}-${String(tomorrow.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrow.getUTCDate()).padStart(2, '0')}`;
    const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

    const weekSlotDueToday =
      day === 7 ? 'W1' : day === 14 ? 'W2' : day === 21 ? 'W3' : day === lastDay ? 'W4' : null;

    const kpis = await this.prisma.dT_KPI.findMany({
      where: { ownerNik: { not: null } },
      include: { targets: { orderBy: { sortOrder: 'asc' } } },
    });
    const targetIds = kpis.flatMap((kpi) => kpi.targets.map((target) => target.id));
    if (!targetIds.length) return { usersNotified: 0, emailsSent: 0 };

    const entries = await this.prisma.dT_KPI_ENTRY.findMany({
      where: { month: monthKey, targetId: { in: targetIds } },
      include: { checks: true },
    });
    const entryByKey = new Map(entries.map((entry) => [`${entry.nik.trim()}|${entry.targetId}`, entry]));

    const itemsByNik = new Map<string, string[]>();
    for (const kpi of kpis) {
      const nik = kpi.ownerNik?.trim();
      if (!nik) continue;
      for (const target of kpi.targets) {
        const entry = entryByKey.get(`${nik}|${target.id}`);
        if (entry?.workStatus === 'done') continue;
        const label = target.pointText?.trim() || target.text.trim();
        if (target.cadence === 'daily') continue;
        if (target.cadence === 'weekly') {
          if (!weekSlotDueToday) continue;
          const checked = entry?.checks.some((c) => c.slotKey === weekSlotDueToday && c.checked);
          if (!checked) {
            const list = itemsByNik.get(nik) ?? [];
            list.push(`[Mingguan ${weekSlotDueToday}] ${label}`);
            itemsByNik.set(nik, list);
          }
          continue;
        }
        const due = this.targetDue(monthKey, target);
        if (!due) continue;
        if (due < todayIso) {
          const list = itemsByNik.get(nik) ?? [];
          list.push(`[Terlambat · ${due}] ${label}`);
          itemsByNik.set(nik, list);
        } else if (due === todayIso) {
          const list = itemsByNik.get(nik) ?? [];
          list.push(`[Jatuh Tempo Hari Ini] ${label}`);
          itemsByNik.set(nik, list);
        } else if (due === tomorrowIso) {
          const list = itemsByNik.get(nik) ?? [];
          list.push(`[Besok · ${due}] ${label}`);
          itemsByNik.set(nik, list);
        }
      }
    }

    return this.dispatchKpiSummaries(
      itemsByNik,
      'Pengingat Target KPI',
      (count) => `Anda memiliki ${count} target KPI yang perlu ditindaklanjuti hari ini:`,
    );
  }

  /** Cron sore (16:00 WIB, Senin–Jumat): 1 pengingat ceklist harian yang belum dicentang hari ini. */
  async sendDailyChecklistAfternoonReminder(nowWib: Date): Promise<{ usersNotified: number; emailsSent: number }> {
    const year = nowWib.getUTCFullYear();
    const monthIndex = nowWib.getUTCMonth();
    const day = nowWib.getUTCDate();
    const monthKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
    const todayIso = `${monthKey}-${String(day).padStart(2, '0')}`;

    const kpis = await this.prisma.dT_KPI.findMany({
      where: { ownerNik: { not: null }, targets: { some: { cadence: 'daily' } } },
      include: { targets: { where: { cadence: 'daily' }, orderBy: { sortOrder: 'asc' } } },
    });
    const targetIds = kpis.flatMap((kpi) => kpi.targets.map((target) => target.id));
    if (!targetIds.length) return { usersNotified: 0, emailsSent: 0 };

    const entries = await this.prisma.dT_KPI_ENTRY.findMany({
      where: { month: monthKey, targetId: { in: targetIds } },
      include: { checks: { where: { slotKey: todayIso, checked: true } } },
    });
    const checkedKeys = new Set(
      entries.filter((entry) => entry.checks.length > 0).map((entry) => `${entry.nik.trim()}|${entry.targetId}`),
    );

    const itemsByNik = new Map<string, string[]>();
    for (const kpi of kpis) {
      const nik = kpi.ownerNik?.trim();
      if (!nik) continue;
      for (const target of kpi.targets) {
        if (checkedKeys.has(`${nik}|${target.id}`)) continue;
        const list = itemsByNik.get(nik) ?? [];
        list.push(`[Harian · ${todayIso}] ${target.pointText?.trim() || target.text.trim()}`);
        itemsByNik.set(nik, list);
      }
    }

    return this.dispatchKpiSummaries(
      itemsByNik,
      'Pengingat Ceklist Harian KPI',
      (count) => `Masih ada ${count} ceklist harian KPI hari ini (${todayIso}) yang belum dicentang:`,
    );
  }

  /** Cron atasan (09:00 WIB, Senin–Jumat): ringkasan pending realisasi & permohonan reopen per departemen. */
  async sendSupervisorKpiDigest(nowWib: Date): Promise<{ usersNotified: number; emailsSent: number }> {
    const year = nowWib.getUTCFullYear();
    const monthIndex = nowWib.getUTCMonth();
    const monthKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;

    const [missingEntries, pendingReopens] = await Promise.all([
      this.prisma.dT_KPI_ENTRY.findMany({
        where: { month: monthKey, workStatus: 'done', OR: [{ realisasi: null }, { realisasi: '' }] },
        include: { target: { select: { pointText: true, text: true } } },
      }),
      this.prisma.dT_KPI_REOPEN.findMany({
        where: { month: monthKey, status: 'pending' },
        include: { target: { select: { pointText: true, text: true } } },
      }),
    ]);

    if (!missingEntries.length && !pendingReopens.length) return { usersNotified: 0, emailsSent: 0 };

    const deptCache = new Map<string, string | null>();
    const deptOfCached = async (nik: string) => {
      if (!deptCache.has(nik)) deptCache.set(nik, await this.departmentOf(nik));
      return deptCache.get(nik) ?? null;
    };

    const itemsByDept = new Map<string, string[]>();
    for (const entry of missingEntries) {
      const nik = entry.nik.trim();
      const dept = await deptOfCached(nik);
      if (!dept) continue;
      const list = itemsByDept.get(dept) ?? [];
      list.push(`[Realisasi belum diisi · ${nik}] ${entry.target.pointText?.trim() || entry.target.text}`);
      itemsByDept.set(dept, list);
    }
    for (const reopen of pendingReopens) {
      const nik = reopen.nik.trim();
      const dept = await deptOfCached(nik);
      if (!dept) continue;
      const list = itemsByDept.get(dept) ?? [];
      list.push(`[Permohonan buka upload · ${nik}] ${reopen.target.pointText?.trim() || reopen.target.text}`);
      itemsByDept.set(dept, list);
    }

    const itemsBySupervisor = new Map<string, string[]>();
    for (const [dept, items] of itemsByDept.entries()) {
      const supervisors = await this.supervisorsOf(dept);
      for (const sup of supervisors) {
        const list = itemsBySupervisor.get(sup.nik) ?? [];
        list.push(...items);
        itemsBySupervisor.set(sup.nik, list);
      }
    }

    return this.dispatchKpiSummaries(
      itemsBySupervisor,
      'Rekap Tindak Lanjut KPI Tim',
      (count) => `Ada ${count} item KPI tim yang menunggu tindak lanjut Anda:`,
    );
  }

  private async dispatchKpiSummaries(
    itemsByNik: Map<string, string[]>,
    title: string,
    introOf: (count: number) => string,
  ): Promise<{ usersNotified: number; emailsSent: number }> {
    const niks = Array.from(itemsByNik.keys());
    if (!niks.length) return { usersNotified: 0, emailsSent: 0 };
    const users = await this.prisma.dT_USER.findMany({
      where: { nik: { in: niks }, statusActive: true },
      select: { nik: true, nama: true, email: true },
    });
    let usersNotified = 0;
    let emailsSent = 0;
    for (const user of users) {
      const nik = user.nik.trim();
      const items = itemsByNik.get(nik) ?? [];
      if (!items.length) continue;
      const intro = introOf(items.length);
      this.pushService.notifyUser(nik, {
        type: 'kpi.reminder',
        title,
        body: intro,
        url: '/dashboard/daily-task',
        tag: `kpi.reminder:${nik}`,
      });
      usersNotified += 1;
      const email = user.email?.trim();
      if (!email) continue;
      try {
        await this.mailService.sendDailyTaskSummary({
          to: email,
          name: user.nama?.trim() || nik,
          title,
          intro,
          items,
          path: '/dashboard/daily-task',
        });
        emailsSent += 1;
      } catch (error) {
        this.logger.warn(`Email ringkasan KPI ke ${nik} gagal: ${(error as Error).message}`);
      }
    }
    return { usersNotified, emailsSent };
  }

  private async notifyUsers(
    niks: string[],
    actorNik: string,
    title: string,
    message: string,
    path: string,
    type: 'kpi.status' | 'kpi.realisasi',
    known?: { nik: string; email: string | null; nama: string | null }[],
  ) {
    const actor = actorNik.trim();
    const targets = [...new Set(niks.map((nik) => nik.trim()).filter((nik) => nik && nik !== actor))];
    if (targets.length === 0) return;
    for (const nik of targets) {
      this.pushService.notifyUser(nik, { type, title, body: message, url: path, tag: `${type}:${nik}` });
    }
    const people = known
      ? known
      : (await this.prisma.dT_USER.findMany({
          where: { nik: { in: targets } },
          select: { nik: true, email: true, nama: true },
        })).map((row) => ({ nik: row.nik.trim(), email: row.email, nama: row.nama }));
    for (const person of people) {
      const email = person.email?.trim();
      if (!email || !targets.includes(person.nik.trim())) continue;
      try {
        await this.mailService.sendDailyTaskNotice({
          to: email,
          name: person.nama?.trim() || person.nik,
          title,
          message,
          path,
        });
      } catch (error) {
        this.logger.warn(`Email KPI ke ${person.nik} gagal: ${(error as Error).message}`);
      }
    }
  }

  private async writeLog(
    tx: Prisma.TransactionClient,
    input: {
      actorNik: string;
      subjectNik?: string | null;
      departmentId?: string | null;
      month?: string | null;
      entityType: string;
      entityId: string;
      kpiId?: string | null;
      action: string;
      summary: string;
      before?: unknown;
      after?: unknown;
    },
  ) {
    await tx.dT_KPI_LOG.create({
      data: {
        actorNik: this.assertNik(input.actorNik),
        subjectNik: input.subjectNik ? this.assertNik(input.subjectNik) : null,
        departmentId: input.departmentId ?? null,
        month: input.month ?? null,
        entityType: input.entityType,
        entityId: input.entityId.slice(0, 40),
        kpiId: input.kpiId ?? null,
        action: input.action,
        summary: input.summary.slice(0, 400),
        beforeJson: input.before == null ? null : JSON.stringify(input.before),
        afterJson: input.after == null ? null : JSON.stringify(input.after),
      },
    });
  }

  private targetStart(
    month: string,
    target: {
      startDay?: number | null;
      startShift?: number | null;
      startDate?: Date | null;
    },
  ) {
    return this.dueLabel(
      month,
      target.startDay ?? null,
      null,
      target.startDate ?? null,
      target.startShift ?? null,
      null,
      false,
    );
  }

  private targetDue(
    month: string,
    target: {
      dueDay: number | null;
      dueMonth: number | null;
      dueDate: Date | null;
      dueShift?: number | null;
      dueWorkday?: number | null;
    },
  ) {
    return this.dueLabel(
      month,
      target.dueDay,
      target.dueMonth,
      target.dueDate,
      target.dueShift ?? null,
      target.dueWorkday ?? null,
      true,
    );
  }

  private dueLabel(
    month: string,
    dueDay: number | null,
    dueMonth: number | null,
    dueDate: Date | null,
    dueShift: number | null = null,
    dueWorkday: number | null = null,
    skipWeekend = true,
  ) {
    if (!month) return dueDate ? this.formatDate(dueDate) : null;
    const [yearText, monthText] = month.split('-');
    const year = Number(yearText);
    const monthIndex = Number(monthText) - 1;
    if (dueWorkday != null) {
      const end = new Date(year, monthIndex + 1 + (dueShift ?? 0), 0);
      return this.formatDate(this.workday(end, dueWorkday));
    }
    if (dueDay) {
      const shift = dueShift ?? 0;
      const baseMonth = dueMonth != null ? dueMonth - 1 : monthIndex + shift;
      const lastDay = new Date(year, baseMonth + 1, 0).getDate();
      const day = Math.min(dueDay, lastDay);
      const date = new Date(year, baseMonth, day);
      if (skipWeekend) {
        while (date.getDay() === 0 || date.getDay() === 6) date.setDate(date.getDate() - 1);
      }
      return this.formatDate(date);
    }
    return dueDate ? this.formatDate(dueDate) : null;
  }

  private workday(start: Date, days: number) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const step = days > 0 ? 1 : -1;
    let left = Math.abs(days);
    while (left > 0) {
      date.setDate(date.getDate() + step);
      const day = date.getDay();
      if (day !== 0 && day !== 6) left -= 1;
    }
    return date;
  }

  private formatDate(date: Date) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    return `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`;
  }

  private parseDate(value: string | null | undefined) {
    const text = value?.trim() ?? '';
    if (!text) return null;
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    const local = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (local) return new Date(Number(local[3]), Number(local[2]) - 1, Number(local[1]));
    const named = text.match(/^(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})$/);
    if (named) {
      const month = MONTHS[named[2].slice(0, 3).toLowerCase()];
      if (month) return new Date(Number(named[3]), month - 1, Number(named[1]));
    }
    return null;
  }

  private readLines(value: string) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }

  private cleanLines(value: string[] | undefined) {
    return (value ?? []).map((item) => item.trim()).filter(Boolean);
  }

  private cleanTitle(value: string) {
    const title = value?.trim();
    if (!title) throw new BadRequestException('Judul KPI wajib diisi');
    return title;
  }

  private assertNik(nik: string) {
    const clean = nik?.trim();
    if (!/^\d{8}$/.test(clean)) throw new BadRequestException('NIK tidak valid');
    return clean;
  }

  private assertMonth(month: string) {
    if (!/^\d{4}-\d{2}$/.test(month ?? '')) throw new BadRequestException('Bulan tidak valid');
    return month;
  }
}
