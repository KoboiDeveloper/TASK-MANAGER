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
import { KPI_CATEGORIES, KPI_METHODS, KPI_SCORE_KINDS, type KpiScoreKind } from './daily-task.seed';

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

/** Default HEAD evaluator seed (inactive until SUPER activates). */
const SEED_EVALUATOR_NIK = '00000711';
const SEED_EVALUATOR_SUBJECTS = [
  '00000117',
  '00000063',
  '00000012',
  '00002886',
  '00002751',
  '00003170',
  '00000574',
] as const;
const SEED_EVALUATOR_CREATED_BY = '00003287';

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
        scoreKind: method.scoreKind || method.id,
      })),
      scoreKinds: KPI_SCORE_KINDS.map((id) => {
        const seed = KPI_METHODS.find((method) => method.id === id);
        return {
          id,
          name: seed?.name ?? id,
          formula: seed?.formula ?? '',
          hint: seed?.hint ?? '',
        };
      }),
      categories: categories.map((category) => ({
        id: category.id,
        min: category.min,
        label: category.label,
      })),
    };
  }

  async access(actorNik: string) {
    const profile = await this.profile(actorNik);
    const subjectNiks = await this.subjectsOfEvaluator(profile.nik);
    const evaluatorSubjects = await Promise.all(
      subjectNiks.map(async (nik) => ({
        nik,
        departmentId: await this.departmentOf(nik),
      })),
    );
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
      /** Active subjects this actor evaluates (HEAD penilaian). */
      evaluatorSubjects,
      /** Active evaluator for the actor themself, if any. */
      evaluatedBy: await this.activeEvaluatorOf(profile.nik),
    };
  }

  async saveMethod(
    actorNik: string,
    input: { id?: string; name: string; hint?: string; formula: string; scoreKind?: string },
  ) {
    const name = input.name?.trim();
    const formula = input.formula?.trim();
    if (!name || !formula) throw new BadRequestException('Nama dan rumus wajib diisi');
    const scoreKind = this.normalizeScoreKind(input.scoreKind, input.id);
    const id = (input.id?.trim() || crypto.randomUUID()).slice(0, 40);
    await this.assertMaster(actorNik);
    const hint = input.hint?.trim() ?? '';
    const before = await this.prisma.dT_KPI_METHOD.findUnique({ where: { id } });
    const saved = await this.prisma.$transaction(async (tx) => {
      const row = await tx.dT_KPI_METHOD.upsert({
        where: { id },
        create: { id, name, hint, formula, scoreKind, sortOrder: before?.sortOrder ?? 100 },
        update: { name, hint, formula, scoreKind },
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
    return {
      id: saved.id,
      name: saved.name,
      hint: saved.hint,
      formula: saved.formula,
      scoreKind: saved.scoreKind,
    };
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

  async listEvaluatorAssignments(actorNik: string) {
    await this.assertMaster(actorNik);
    await this.ensureEvaluatorAssignmentSeed();
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string
        evaluatorNik: string
        subjectNik: string
        active: boolean | number
        createdBy: string
        createdAt: Date
        updatedAt: Date
      }>
    >`
      SELECT
        CONVERT(varchar(36), id) AS id,
        LTRIM(RTRIM(evaluatorNik)) AS evaluatorNik,
        LTRIM(RTRIM(subjectNik)) AS subjectNik,
        active,
        LTRIM(RTRIM(createdBy)) AS createdBy,
        createdAt,
        updatedAt
      FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
      ORDER BY evaluatorNik, subjectNik
    `;
    const niks = [
      ...new Set(
        rows.flatMap((row) => [row.evaluatorNik.trim(), row.subjectNik.trim()]).filter(Boolean),
      ),
    ];
    const people = await this.dailyTask.employeesByNiks(niks);
    const nameByNik = new Map(people.map((person) => [person.nik, person.name]));
    return rows.map((row) => {
      const evaluatorNik = row.evaluatorNik.trim();
      const subjectNik = row.subjectNik.trim();
      return {
        id: row.id,
        evaluatorNik,
        evaluatorName: nameByNik.get(evaluatorNik) ?? null,
        subjectNik,
        subjectName: nameByNik.get(subjectNik) ?? null,
        active: Boolean(row.active),
        createdBy: row.createdBy.trim(),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
      };
    });
  }

  /**
   * Replace subject set for one evaluator. When active=true, at most one active evaluator per subject.
   */
  async saveEvaluatorAssignments(
    actorNik: string,
    input: { evaluatorNik: string; subjectNiks: string[]; active: boolean },
  ) {
    await this.assertMaster(actorNik);
    const evaluatorNik = this.assertNik(input.evaluatorNik);
    const subjectNiks = [
      ...new Set((input.subjectNiks ?? []).map((nik) => this.assertNik(nik))),
    ].filter((nik) => nik !== evaluatorNik);
    const active = Boolean(input.active);

    if (active) {
      for (const subjectNik of subjectNiks) {
        const conflict = await this.prisma.$queryRaw<{ evaluatorNik: string }[]>`
          SELECT TOP 1 LTRIM(RTRIM(evaluatorNik)) AS evaluatorNik
          FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
          WHERE subjectNik = ${subjectNik} AND active = 1 AND evaluatorNik <> ${evaluatorNik}
        `;
        if (conflict[0]?.evaluatorNik) {
          throw new BadRequestException(
            `NIK ${subjectNik} sudah punya penilai aktif (${conflict[0].evaluatorNik.trim()})`,
          );
        }
      }
    }

    const existing = await this.prisma.$queryRaw<
      Array<{ id: string; subjectNik: string }>
    >`
      SELECT CONVERT(varchar(36), id) AS id, LTRIM(RTRIM(subjectNik)) AS subjectNik
      FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
      WHERE evaluatorNik = ${evaluatorNik}
    `;
    const keep = new Set(subjectNiks);
    for (const row of existing) {
      if (!keep.has(row.subjectNik.trim())) {
        await this.prisma.$executeRaw`
          DELETE FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT WHERE id = ${row.id}
        `;
      }
    }
    const bySubject = new Map(existing.map((row) => [row.subjectNik.trim(), row.id]));
    const activeBit = active ? 1 : 0;
    for (const subjectNik of subjectNiks) {
      const id = bySubject.get(subjectNik);
      if (id) {
        await this.prisma.$executeRaw`
          UPDATE dbo.DT_KPI_EVALUATOR_ASSIGNMENT
          SET active = ${activeBit}, updatedAt = SYSUTCDATETIME()
          WHERE id = ${id}
        `;
      } else {
        const newId = crypto.randomUUID();
        await this.prisma.$executeRaw`
          INSERT INTO dbo.DT_KPI_EVALUATOR_ASSIGNMENT
            (id, evaluatorNik, subjectNik, active, createdBy, createdAt, updatedAt)
          VALUES
            (${newId}, ${evaluatorNik}, ${subjectNik}, ${activeBit}, ${actorNik.trim()},
             SYSUTCDATETIME(), SYSUTCDATETIME())
        `;
      }
    }

    return this.listEvaluatorAssignments(actorNik);
  }

  async patchEvaluatorAssignment(actorNik: string, id: string, active: boolean) {
    await this.assertMaster(actorNik);
    const assignmentId = id?.trim();
    if (!assignmentId) throw new BadRequestException('Id assignment tidak valid');
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; evaluatorNik: string; subjectNik: string; active: boolean | number }>
    >`
      SELECT
        CONVERT(varchar(36), id) AS id,
        LTRIM(RTRIM(evaluatorNik)) AS evaluatorNik,
        LTRIM(RTRIM(subjectNik)) AS subjectNik,
        active
      FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
      WHERE id = ${assignmentId}
    `;
    const row = rows[0];
    if (!row) throw new NotFoundException('Assignment tidak ditemukan');
    const nextActive = Boolean(active);
    if (nextActive) {
      const conflict = await this.prisma.$queryRaw<{ evaluatorNik: string }[]>`
        SELECT TOP 1 LTRIM(RTRIM(evaluatorNik)) AS evaluatorNik
        FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
        WHERE subjectNik = ${row.subjectNik.trim()}
          AND active = 1
          AND id <> ${assignmentId}
      `;
      if (conflict[0]?.evaluatorNik) {
        throw new BadRequestException(
          `NIK ${row.subjectNik.trim()} sudah punya penilai aktif (${conflict[0].evaluatorNik.trim()})`,
        );
      }
    }
    const activeBit = nextActive ? 1 : 0;
    await this.prisma.$executeRaw`
      UPDATE dbo.DT_KPI_EVALUATOR_ASSIGNMENT
      SET active = ${activeBit}, updatedAt = SYSUTCDATETIME()
      WHERE id = ${assignmentId}
    `;
    return this.listEvaluatorAssignments(actorNik);
  }

  private startOfTodayWib(): Date {
    const nowWib = new Date(Date.now() + 7 * 3600 * 1000);
    const y = nowWib.getUTCFullYear();
    const m = String(nowWib.getUTCMonth() + 1).padStart(2, '0');
    const d = String(nowWib.getUTCDate()).padStart(2, '0');
    return new Date(`${y}-${m}-${d}T00:00:00+07:00`);
  }

  private monthOfDateWib(date: Date): string {
    const wib = new Date(date.getTime() + 7 * 3600 * 1000);
    const y = wib.getUTCFullYear();
    const m = String(wib.getUTCMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
  }

  private isDueDateBeforeTodayWib(dueDate: Date | null): boolean {
    if (!dueDate) return false;
    const dueWib = new Date(dueDate.getTime() + 7 * 3600 * 1000);
    const nowWib = new Date(Date.now() + 7 * 3600 * 1000);
    const dueKey =
      dueWib.getUTCFullYear() * 10000 + (dueWib.getUTCMonth() + 1) * 100 + dueWib.getUTCDate();
    const todayKey =
      nowWib.getUTCFullYear() * 10000 + (nowWib.getUTCMonth() + 1) * 100 + nowWib.getUTCDate();
    return dueKey < todayKey;
  }

  private async findProjectTask(rawId: string) {
    const key = rawId?.trim();
    if (!key) throw new NotFoundException('Task tidak ditemukan');
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
    const task = await this.prisma.dT_TASK.findFirst({
      where: isUuid ? { id: key } : { shortId: key },
      include: {
        project: { select: { id: true, name: true, createdBy: true, shortId: true } },
        assignees: { include: { user: { select: { nik: true, nama: true } } } },
        kpiLinks: {
          include: {
            target: {
              select: {
                id: true,
                text: true,
                pointText: true,
                kpi: { select: { id: true, title: true } },
              },
            },
          },
        },
      },
    });
    if (!task) throw new NotFoundException('Task tidak ditemukan');
    return task;
  }

  private jobdescLabel(target: { pointText?: string | null; text?: string | null }) {
    return target.pointText?.trim() || target.text?.trim() || 'Jobdesc';
  }

  private async isProjectOwner(projectId: string, createdBy: string, actorNik: string) {
    const nik = actorNik.trim();
    if (createdBy.trim() === nik) return true;
    const member = await this.prisma.dT_MEMBER_PROJECT.findFirst({
      where: { projectId, nik, id_dt_project_role: 'OWNER' },
      select: { id: true },
    });
    return Boolean(member);
  }

  async projectTaskKpiOptions(actorNik: string, rawTaskId: string) {
    const nik = this.assertNik(actorNik);
    const task = await this.findProjectTask(rawTaskId);
    const canEdit = await this.isProjectOwner(task.id_dt_project, task.project.createdBy, nik);
    if (!canEdit) {
      const profile = await this.profile(nik);
      const seesAll = profile.roleId === 'SUPER' || profile.roleId === 'ADMIN';
      const member = await this.prisma.dT_MEMBER_PROJECT.findFirst({
        where: { projectId: task.id_dt_project, nik },
        select: { id: true },
      });
      const isAssignee = task.assignees.some((a) => a.nik.trim() === nik);
      if (!seesAll && !member && !isAssignee) {
        throw new ForbiddenException('Task ini tidak bisa dilihat');
      }
    }
    const linkByNik = new Map(task.kpiLinks.map((l) => [l.assigneeNik.trim(), l]));

    const assignees = await Promise.all(
      task.assignees.map(async (assignee) => {
        const aNik = assignee.nik.trim();
        const deptId = await this.departmentOf(aNik);
        const [personalKpis, deptKpis] = await Promise.all([
          this.prisma.dT_KPI.findMany({
            where: { ownerNik: aNik },
            include: { targets: { orderBy: { sortOrder: 'asc' } } },
            orderBy: { sortOrder: 'asc' },
          }),
          deptId
            ? this.prisma.dT_KPI.findMany({
                where: { departmentId: deptId, ownerNik: null },
                include: { targets: { orderBy: { sortOrder: 'asc' } } },
                orderBy: { sortOrder: 'asc' },
              })
            : Promise.resolve([]),
        ]);
        const kpiList = personalKpis.length > 0 ? personalKpis : deptKpis;
        const link = linkByNik.get(aNik);
        return {
          nik: aNik,
          nama: assignee.user?.nama?.trim() || aNik,
          departmentId: deptId,
          linkedTargetId: link?.targetId ?? null,
          linkedTargetLabel: link ? this.jobdescLabel(link.target) : null,
          jobdescs: kpiList.flatMap((k) =>
            k.targets.map((t) => ({
              id: t.id,
              label: this.jobdescLabel(t),
              kpiTitle: k.title,
              pointWeight: t.pointWeight ? Number(t.pointWeight) : null,
            })),
          ),
          kpis: kpiList.map((k) => ({
            id: k.id,
            title: k.title,
            targets: k.targets.map((t) => ({
              id: t.id,
              text: this.jobdescLabel(t),
              fullText: t.text,
              pointText: t.pointText ?? null,
              pointWeight: t.pointWeight ? Number(t.pointWeight) : null,
            })),
          })),
        };
      }),
    );

    return {
      taskId: task.id,
      shortId: task.shortId,
      name: task.name,
      dueDate: task.dueDate?.toISOString() ?? null,
      kpiDecision: (task.kpiDecision || 'UNSET') as 'UNSET' | 'INCLUDE' | 'EXCLUDE',
      canEdit,
      isOverdueForKpi: this.isDueDateBeforeTodayWib(task.dueDate),
      assignees,
    };
  }

  async saveProjectTaskKpiLink(
    actorNik: string,
    rawTaskId: string,
    input: {
      decision: 'INCLUDE' | 'EXCLUDE';
      links?: Array<{ assigneeNik: string; targetId: string }>;
    },
  ) {
    const nik = this.assertNik(actorNik);
    const task = await this.findProjectTask(rawTaskId);
    const isOwner = await this.isProjectOwner(task.id_dt_project, task.project.createdBy, nik);
    if (!isOwner) {
      throw new ForbiddenException('Hanya Project Owner yang bisa menentukan status KPI task ini');
    }
    const decision = input.decision === 'INCLUDE' ? 'INCLUDE' : 'EXCLUDE';

    if (decision === 'EXCLUDE') {
      await this.prisma.$transaction(async (tx) => {
        const prevLinks = await tx.dT_TASK_KPI_LINK.findMany({ where: { taskId: task.id } });
        await tx.dT_TASK_KPI_LINK.deleteMany({ where: { taskId: task.id } });
        await tx.dT_TASK.update({
          where: { id: task.id },
          data: { kpiDecision: 'EXCLUDE' },
        });
        for (const prev of prevLinks) {
          const deptId = (await this.departmentOf(prev.assigneeNik.trim())) ?? '';
          await this.writeLog(tx, {
            actorNik: nik,
            subjectNik: prev.assigneeNik.trim(),
            departmentId: deptId || null,
            month: prev.month,
            entityType: 'entry',
            entityId: prev.id,
            action: 'task_kpi_unlink',
            summary: `Task project "${task.name}" (${task.project.name}) ditandai tidak masuk KPI`,
            before: prev,
            after: { decision: 'EXCLUDE' },
          });
        }
      });
      return this.projectTaskKpiOptions(nik, task.id);
    }

    if (!task.dueDate) {
      throw new BadRequestException(
        'Tenggat (Batas Waktu) wajib diisi sebelum memasukkan task ke Daily Task KPI',
      );
    }
    if (this.isDueDateBeforeTodayWib(task.dueDate)) {
      throw new BadRequestException(
        'Task dengan tenggat yang sudah lewat dari tanggal hari ini tidak dapat dimasukkan ke KPI',
      );
    }
    const assigneeSet = new Set(task.assignees.map((a) => a.nik.trim()));
    if (assigneeSet.size === 0) {
      throw new BadRequestException(
        'Tentukan Penanggung Jawab (Assignee) terlebih dahulu sebelum memasukkan task ke KPI',
      );
    }
    const cleanLinks = (input.links ?? [])
      .map((l) => ({
        assigneeNik: String(l.assigneeNik ?? '').trim(),
        targetId: String(l.targetId ?? '').trim(),
      }))
      .filter((l) => l.assigneeNik && l.targetId && assigneeSet.has(l.assigneeNik));
    if (cleanLinks.length === 0) {
      throw new BadRequestException('Pilih minimal satu KPI Jobdesc untuk penanggung jawab task');
    }

    const targetRows = await this.prisma.dT_KPI_TARGET.findMany({
      where: { id: { in: Array.from(new Set(cleanLinks.map((l) => l.targetId))) } },
      select: {
        id: true,
        kpiId: true,
        text: true,
        pointText: true,
        kpi: { select: { title: true } },
      },
    });
    const targetMap = new Map(targetRows.map((t) => [t.id, t]));
    const validLinks = cleanLinks.filter((l) => targetMap.has(l.targetId));
    if (validLinks.length === 0) {
      throw new BadRequestException('Target KPI yang dipilih tidak ditemukan');
    }

    const month = this.monthOfDateWib(task.dueDate);
    await this.prisma.$transaction(async (tx) => {
      const beforeLinks = await tx.dT_TASK_KPI_LINK.findMany({ where: { taskId: task.id } });
      await tx.dT_TASK_KPI_LINK.deleteMany({ where: { taskId: task.id } });
      await tx.dT_TASK.update({
        where: { id: task.id },
        data: { kpiDecision: 'INCLUDE' },
      });
      for (const link of validLinks) {
        const created = await tx.dT_TASK_KPI_LINK.create({
          data: {
            taskId: task.id,
            assigneeNik: link.assigneeNik,
            targetId: link.targetId,
            month,
            linkedBy: nik,
          },
        });
        const targetInfo = targetMap.get(link.targetId)!;
        const deptId = (await this.departmentOf(link.assigneeNik)) ?? '';
        await this.writeLog(tx, {
          actorNik: nik,
          subjectNik: link.assigneeNik,
          departmentId: deptId || null,
          month,
          entityType: 'entry',
          entityId: created.id,
          kpiId: targetInfo.kpiId,
          action: 'task_kpi_link',
          summary: `Project Owner memasukkan task "${task.name}" (${task.project.name}) ke jobdesc "${this.jobdescLabel(targetInfo)}"`,
          before: beforeLinks.find((b) => b.assigneeNik.trim() === link.assigneeNik) ?? null,
          after: created,
        });
      }
    });

    const ownerName = await this.displayName(nik);
    for (const link of validLinks) {
      const deptId = (await this.departmentOf(link.assigneeNik)) ?? '';
      const targetInfo = targetMap.get(link.targetId)!;
      void this.notifyUsers(
        [link.assigneeNik],
        nik,
        'Task Project Masuk Daily Task KPI',
        `${ownerName} memasukkan task "${task.name}" (${task.project.name}) ke jobdesc "${this.jobdescLabel(targetInfo)}"`,
        deptId ? this.sheetPath(deptId, link.assigneeNik) : '/dashboard/daily-task',
        'kpi.status',
      );
    }

    return this.projectTaskKpiOptions(nik, task.id);
  }

  async myTasks(actorNik: string) {
    const nik = this.assertNik(actorNik);
    const rows = await this.prisma.dT_TASK.findMany({
      where: {
        project: { isArchive: false },
        OR: [
          { assignees: { some: { nik } } },
          { createdBy: nik },
          { project: { createdBy: nik } },
          { project: { members: { some: { nik } } } },
        ],
      },
      select: {
        id: true,
        name: true,
        dueDate: true,
        status: true,
        doneDate: true,
        id_dt_project: true,
        project: { select: { id: true, name: true, color: true } },
        section: { select: { name: true } },
      },
      orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }],
      take: 200,
    });
    return rows.map((t) => ({
      id: t.id,
      name: t.name,
      dueDate: t.dueDate?.toISOString() ?? null,
      status: t.status,
      doneDate: t.doneDate?.toISOString() ?? null,
      projectId: t.id_dt_project,
      projectName: t.project?.name ?? '',
      sectionName: t.section?.name ?? null,
    }));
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
    const employeeNik = this.assertNik(nik);
    const profile = await this.profile(actorNik);
    const isEval = await this.isActiveEvaluator(profile.nik, employeeNik);
    const seesAll = profile.roleId === 'SUPER' || profile.roleId === 'ADMIN' || profile.kpiAdmin;
    const subjectDept = ((await this.departmentOf(employeeNik)) || '').trim();
    const departmentKey = subjectDept || departmentId.trim();
    if (employeeNik !== profile.nik && !seesAll && !isEval) {
      if (!subjectDept || !profile.departmentIds.includes(subjectDept)) {
        throw new ForbiddenException('KPI departemen ini tidak bisa dilihat');
      }
    }
    if (employeeNik !== profile.nik && !isEval) {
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
    const allProjectIds = new Set<string>();
    const allTaskIds = new Set<string>();
    for (const entry of entries) {
      if (entry.projectId) allProjectIds.add(entry.projectId);
      for (const id of this.parseProjectIds(entry.projectIds)) allProjectIds.add(id);
      for (const ref of this.parseTaskRefs(entry.projectIds)) allTaskIds.add(ref.taskId);
    }
    const [projectRows, taskRows] = await Promise.all([
      allProjectIds.size
        ? this.prisma.dT_PROJECT.findMany({
            where: { id: { in: Array.from(allProjectIds) } },
            select: { id: true, name: true, color: true },
          })
        : Promise.resolve([]),
      allTaskIds.size
        ? this.prisma.dT_TASK.findMany({
            where: { id: { in: Array.from(allTaskIds) } },
            select: {
              id: true,
              name: true,
              dueDate: true,
              status: true,
              id_dt_project: true,
              project: { select: { id: true, name: true } },
              section: { select: { name: true } },
            },
          })
        : Promise.resolve([]),
    ]);
    const ownerLinks = await this.prisma.dT_TASK_KPI_LINK.findMany({
      where: { assigneeNik: employeeNik, month },
      include: {
        task: {
          select: {
            id: true,
            name: true,
            dueDate: true,
            status: true,
            doneDate: true,
            id_dt_project: true,
            project: { select: { id: true, name: true } },
            section: { select: { name: true } },
          },
        },
      },
      orderBy: { linkedAt: 'desc' },
    });
    const projectMap = new Map(
      projectRows.map((p) => [p.id, { id: p.id, name: p.name, color: p.color ?? null }]),
    );
    const taskMap = new Map(taskRows.map((t) => [t.id, t]));
    const byTarget: Record<string, any> = Object.fromEntries(
      entries.map((entry) => {
        const ids = Array.from(
          new Set([
            ...(entry.projectId ? [entry.projectId] : []),
            ...this.parseProjectIds(entry.projectIds),
          ]),
        );
        const projects = ids
          .map((id) => projectMap.get(id))
          .filter((p): p is { id: string; name: string; color: string | null } => Boolean(p));
        const tasks = this.parseTaskRefs(entry.projectIds)
          .map((ref) => {
            const task = taskMap.get(ref.taskId);
            if (!task) return null;
            const uploadedAt = ref.attachedAt ?? entry.submittedAt?.toISOString() ?? null;
            let isLate = false;
            if (task.dueDate && uploadedAt) {
              const dueEnd = new Date(task.dueDate);
              dueEnd.setHours(23, 59, 59, 999);
              isLate = new Date(uploadedAt).getTime() > dueEnd.getTime();
            }
            return {
              id: task.id,
              name: task.name,
              dueDate: task.dueDate?.toISOString() ?? null,
              projectId: task.id_dt_project,
              projectName: task.project?.name ?? '',
              sectionName: task.section?.name ?? null,
              attachedAt: uploadedAt,
              isLate,
              source: 'self' as const,
              taskStatus: Boolean(task.status),
              doneDate: null as string | null,
              note: ref.note ?? null,
            };
          })
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
        return [
          entry.targetId,
          {
            realisasi: entry.realisasi,
            submittedAt: entry.submittedAt?.toISOString() ?? null,
            note: entry.note,
            workStatus: this.workStatusOf(entry.workStatus),
            project: projects[0] ?? null,
            projects,
            tasks,
            files: entry.files.map((file) => this.presentFile(file)),
            checks: entry.checks.map((check) => ({
              slotKey: check.slotKey,
              checked: Boolean(check.checked),
              note: check.note ?? null,
              checkedAt: check.checkedAt?.toISOString() ?? null,
              checkedBy: check.checkedBy?.trim() ?? null,
            })),
          },
        ];
      }),
    );
    for (const link of ownerLinks) {
      const task = link.task;
      if (!task) continue;
      if (!byTarget[link.targetId]) {
        byTarget[link.targetId] = {
          realisasi: null,
          submittedAt: null,
          note: null,
          workStatus: 'todo',
          project: null,
          projects: [],
          tasks: [],
          files: [],
          checks: [],
        };
      }
      const existingTasks: any[] = byTarget[link.targetId].tasks ?? [];
      const refTime =
        task.doneDate?.toISOString() ??
        byTarget[link.targetId].submittedAt ??
        new Date().toISOString();
      let isLate = false;
      if (task.dueDate) {
        const dueEnd = new Date(task.dueDate);
        dueEnd.setHours(23, 59, 59, 999);
        isLate = new Date(refTime).getTime() > dueEnd.getTime();
      }
      const ownerTaskObj = {
        id: task.id,
        name: task.name,
        dueDate: task.dueDate?.toISOString() ?? null,
        projectId: task.id_dt_project,
        projectName: task.project?.name ?? '',
        sectionName: task.section?.name ?? null,
        attachedAt: link.linkedAt.toISOString(),
        isLate,
        source: 'owner' as const,
        taskStatus: Boolean(task.status),
        doneDate: task.doneDate?.toISOString() ?? null,
        note: null as string | null,
      };
      const idx = existingTasks.findIndex((t) => t.id === task.id);
      if (idx >= 0) {
        const prevNote = existingTasks[idx]?.note ?? null;
        existingTasks[idx] = {
          ...existingTasks[idx],
          ...ownerTaskObj,
          // Jangan timpa keterangan submit per-ref yang sudah ada.
          note: prevNote,
        };
      } else {
        existingTasks.unshift(ownerTaskObj);
      }
      byTarget[link.targetId].tasks = existingTasks;
    }
    const canDecide = await this.mayDecideReopen(profile, departmentKey, employeeNik);
    return {
      kpis,
      entries: byTarget,
      reopens: Object.fromEntries([...latestReopen].map(([id, row]) => [id, this.presentReopen(row)])),
      canSubmitRealisasi: canDecide,
      canDecideReopen: canDecide,
      canUploadFiles: actorNik.trim() === employeeNik,
      canEditKpi: this.mayEditKpi(profile, departmentKey),
      evaluatedBy: await this.activeEvaluatorOf(employeeNik),
      view:
        profile.roleId === 'STAFF' &&
        !profile.isTeamLead &&
        departmentKey === profile.departmentId &&
        employeeNik === profile.nik
          ? 'staff'
          : 'full',
    };
  }

  async progress(actorNik: string, departmentId: string, month: string) {
    this.assertMonth(month);
    const profile = await this.assertCanViewDepartment(actorNik, departmentId);
    await this.ensureSeed();
    const roster = await this.dailyTask.employees(departmentId);
    const allowed = this.seesWholeDepartment(profile, departmentId)
      ? null
      : await this.restrictedSubjectNiks(profile, roster);
    const employees = allowed
      ? roster.filter((employee) => allowed.has(employee.nik.trim()))
      : roster;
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
    // Authorize against the KPI's real department (ignore spoofed body departmentId).
    const ownerDept =
      (existing.departmentId ?? '').trim() ||
      (existing.ownerNik ? (await this.departmentOf(existing.ownerNik.trim())) ?? '' : '') ||
      departmentId.trim();
    await this.assertCanEditKpi(actorNik, ownerDept);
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
    const actor = actorNik.trim();
    if (actor !== nik) {
      const isEval = await this.isActiveEvaluator(actor, nik);
      if (!isEval) {
        throw new ForbiddenException(
          'Hanya karyawan yang bersangkutan atau penilai aktif yang bisa mengubah status',
        );
      }
    }
    if (status !== 'todo' && status !== 'doing' && status !== 'done') {
      throw new BadRequestException(
        'Status hanya bisa Belum dikerjakan, Sedang dikerjakan, atau Selesai',
      );
    }
    const nextStatus: WorkStatus =
      status === 'done' ? 'done' : status === 'doing' ? 'doing' : 'todo';
    const target = await this.assertTarget(targetId);
    const reopened = await this.isReopened(targetId, nik, month);
    if (reopened && nextStatus === 'todo') {
      throw new BadRequestException('Belum dikerjakan tidak bisa dipilih setelah pembukaan disetujui');
    }
    if (this.isPastDue(this.targetDue(month, target)) && !reopened) {
      throw new BadRequestException('Due date target sudah lewat');
    }
    const homeDept = await this.homeDepartmentId(nik);
    if (nextStatus === 'done') {
      const links = await this.prisma.dT_TASK_KPI_LINK.findMany({
        where: { targetId, assigneeNik: nik, month },
        include: { task: { select: { id: true, name: true, status: true } } },
      });
      const incomplete = links.filter((link) => !link.task?.status);
      if (incomplete.length > 0) {
        const names = incomplete
          .map((link) => link.task?.name?.trim())
          .filter(Boolean)
          .slice(0, 3)
          .join(', ');
        throw new BadRequestException(
          incomplete.length === 1
            ? `Selesaikan dulu referensi project "${names}" sebelum menandai Selesai`
            : `Selesaikan dulu semua referensi project (${incomplete.length} belum selesai${names ? `: ${names}` : ''}) sebelum menandai Selesai`,
        );
      }
    }
    const title = await this.kpiTitle(targetId);
    const targetText = await this.targetText(targetId);
    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.dT_KPI_ENTRY.findUnique({
        where: { targetId_nik_month: { targetId, nik, month } },
      });
      if ((before?.workStatus ?? 'todo') === nextStatus) return { row: before, changed: false };
      const row = await tx.dT_KPI_ENTRY.upsert({
        where: { targetId_nik_month: { targetId, nik, month } },
        create: { targetId, nik, month, workStatus: nextStatus },
        update: { workStatus: nextStatus },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId: homeDept,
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
      const supervisors = await this.supervisorsOf(homeDept, nik);
      void this.notifyUsers(
        supervisors.map((head) => head.nik),
        nik,
        'Status KPI',
        `${name} mengubah status "${targetText}" menjadi ${WORK_STATUS[nextStatus]}`,
        this.sheetPath(homeDept, nik),
        'kpi.status',
        supervisors,
      );
    }
    return { workStatus: this.workStatusOf(saved.row?.workStatus) };
  }

  private parseTaskRefs(
    raw?: string | null,
  ): { taskId: string; attachedAt: string | null; note: string | null }[] {
    if (!raw?.trim()) return [];
    const text = raw.trim();
    if (!text.startsWith('[')) return [];
    try {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) return [];
      const out: { taskId: string; attachedAt: string | null; note: string | null }[] = [];
      const seen = new Set<string>();
      for (const item of parsed) {
        if (item && typeof item === 'object' && typeof item.taskId === 'string') {
          const id = item.taskId.trim();
          if (id && !seen.has(id)) {
            seen.add(id);
            const noteRaw = typeof item.note === 'string' ? item.note.trim() : '';
            out.push({
              taskId: id,
              attachedAt: typeof item.attachedAt === 'string' ? item.attachedAt : null,
              note: noteRaw ? noteRaw.slice(0, 2000) : null,
            });
          }
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private parseProjectIds(raw?: string | null): string[] {
    if (!raw?.trim()) return [];
    const text = raw.trim();
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          return Array.from(
            new Set(
              parsed
                .filter((item) => typeof item === 'string')
                .map((item) => item.trim())
                .filter(Boolean),
            ),
          );
        }
      } catch {
        return [];
      }
    }
    return Array.from(new Set(text.split(',').map((s) => s.trim()).filter(Boolean)));
  }

  private serializeRefs(
    projectIds: string[],
    taskRefs: { taskId: string; attachedAt: string | null; note?: string | null }[],
  ): string | null {
    const items: Array<
      string | { taskId: string; attachedAt: string | null; note?: string | null }
    > = [
      ...Array.from(new Set(projectIds.filter(Boolean))),
      ...taskRefs.map((ref) => {
        const note = ref.note?.trim() ? ref.note.trim().slice(0, 2000) : null;
        return note
          ? { taskId: ref.taskId, attachedAt: ref.attachedAt, note }
          : { taskId: ref.taskId, attachedAt: ref.attachedAt };
      }),
    ];
    return items.length ? JSON.stringify(items) : null;
  }

  private async resolveUserTasks(nik: string, rawIds: string[]) {
    const clean = Array.from(new Set(rawIds.map((id) => id.trim()).filter(Boolean)));
    if (!clean.length) return [];
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uuids = clean.filter((id) => uuidRe.test(id));
    if (!uuids.length) return [];
    return this.prisma.dT_TASK.findMany({
      where: {
        id: { in: uuids },
        OR: [
          { assignees: { some: { nik } } },
          { createdBy: nik },
          { project: { createdBy: nik } },
          { project: { members: { some: { nik } } } },
        ],
      },
      select: { id: true, name: true, dueDate: true, id_dt_project: true },
    });
  }

  private async resolveUserProjects(nik: string, rawIds: string[]) {
    const clean = Array.from(new Set(rawIds.map((id) => id.trim()).filter(Boolean)));
    if (!clean.length) return [];
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uuids = clean.filter((id) => uuidRe.test(id));
    const shorts = clean.filter((id) => !uuidRe.test(id));
    const found = await this.prisma.dT_PROJECT.findMany({
      where: {
        OR: [
          ...(uuids.length ? [{ id: { in: uuids } }] : []),
          ...(shorts.length ? [{ shortId: { in: shorts } }] : []),
        ],
        AND: [
          {
            OR: [
              { createdBy: nik },
              { members: { some: { nik } } },
              { tasks: { some: { assignees: { some: { nik } } } } },
            ],
          },
        ],
      },
      select: { id: true, name: true, color: true },
    });
    return found.map((p) => ({ id: p.id, name: p.name, color: p.color ?? null }));
  }

  async markNoTask(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    reason: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa menandai tidak ada task');
    }
    const trimmed = reason?.trim() ?? '';
    if (!trimmed) throw new BadRequestException('Alasan wajib diisi');
    const target = await this.assertTarget(targetId);
    const targetLabel = await this.kpiTitle(targetId);
    const notifyLabel = await this.targetText(targetId);
    const homeDept = await this.homeDepartmentId(nik);
    const saved = await this.prisma.$transaction(async (tx) => {
      const beforeEntry = await tx.dT_KPI_ENTRY.findUnique({
        where: { targetId_nik_month: { targetId, nik, month } },
      });
      const siblingTargets = await tx.dT_KPI_TARGET.findMany({
        where: { kpiId: target.kpiId },
        select: { id: true, text: true, pointWeight: true },
      });
      const siblingEntries = await tx.dT_KPI_ENTRY.findMany({
        where: { targetId: { in: siblingTargets.map((t) => t.id) }, nik, month },
        select: { targetId: true, realisasi: true },
      });
      const realisasiMap = new Map(siblingEntries.map((e) => [e.targetId, e.realisasi]));
      const activeBefore = siblingTargets.filter((t) => realisasiMap.get(t.id) !== '-');
      const activeWeightBefore = activeBefore.reduce((sum, t) => sum + (t.pointWeight ?? 0), 0);

      const entry = await tx.dT_KPI_ENTRY.upsert({
        where: { targetId_nik_month: { targetId, nik, month } },
        create: {
          targetId,
          nik,
          month,
          note: trimmed.slice(0, 2000),
          realisasi: '-',
          workStatus: 'done',
          submittedAt: new Date(),
        },
        update: {
          note: trimmed.slice(0, 2000),
          realisasi: '-',
          workStatus: 'done',
          submittedAt: new Date(),
        },
      });

      const activeAfter = siblingTargets.filter(
        (t) => t.id !== targetId && realisasiMap.get(t.id) !== '-',
      );
      const activeWeightAfter = activeAfter.reduce((sum, t) => sum + (t.pointWeight ?? 0), 0);
      const excludedWeight = target.pointWeight ?? 0;
      const normalizedTargets = activeAfter.map((t) => ({
        targetId: t.id,
        text: t.text,
        originalWeight: t.pointWeight ?? 0,
        effectiveWeight:
          activeWeightAfter > 0
            ? Number((((t.pointWeight ?? 0) / activeWeightAfter) * 100).toFixed(2))
            : 0,
      }));
      const weightNote =
        activeWeightAfter > 0
          ? `bobot ${excludedWeight}% dikecualikan & sisa bobot ${activeWeightAfter}% dinormalisasi otomatis ke 100%`
          : `bobot ${excludedWeight}% dikecualikan (seluruh target KPI tidak berlaku bulan ini)`;

      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId: homeDept,
        month,
        entityType: 'entry',
        entityId: entry.id,
        kpiId: target.kpiId,
        action: 'no_task',
        summary: `Tidak ada task bulan ini pada "${targetLabel}" (${weightNote}). Alasan: ${trimmed.slice(0, 180)}`,
        before: {
          entry: beforeEntry,
          activeWeightBefore,
        },
        after: {
          entry,
          kpiWeightAdjustment: {
            excludedTargetId: targetId,
            excludedWeight,
            activeWeightBefore,
            activeWeightAfter,
            normalizedTargets,
          },
        },
      });
      return entry;
    });
    const name = await this.displayName(nik);
    const supervisors = await this.supervisorsOf(homeDept, nik);
    void this.notifyUsers(
      supervisors.map((head) => head.nik),
      nik,
      'Tidak Ada Task Bulan Ini',
      `${name} menandai tidak ada task pada "${notifyLabel}": ${trimmed.slice(0, 160)}`,
      this.sheetPath(homeDept, nik),
      'kpi.status',
      supervisors,
    );
    return {
      workStatus: 'done' as const,
      realisasi: '-',
      note: saved.note,
      submittedAt: saved.submittedAt?.toISOString() ?? null,
    };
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
    projectIdsRaw?: string,
    taskIdsRaw?: string,
    slotKey?: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa mengunggah file');
    }
    const trimmed = note?.trim() ?? '';
    const requestedIds = [
      ...(projectId?.trim() ? [projectId.trim()] : []),
      ...this.parseProjectIds(projectIdsRaw),
    ];
    const requestedTaskIds = this.parseProjectIds(taskIdsRaw);
    // Bind file ke referensi project task (UUID) bila ada.
    const bindSlot =
      (slotKey?.trim() || requestedTaskIds[0] || '').slice(0, 40) || null;
    if (!trimmed && files.length === 0 && requestedIds.length === 0 && requestedTaskIds.length === 0) {
      throw new BadRequestException('Isi keterangan, pilih referensi task/project, atau lampirkan file');
    }
    const [linkedProjects, linkedTasks] = await Promise.all([
      this.resolveUserProjects(nik, requestedIds),
      this.resolveUserTasks(nik, requestedTaskIds),
    ]);
    if (requestedIds.length > 0 && linkedProjects.length === 0) {
      throw new BadRequestException('Project tidak ditemukan atau tidak bisa diakses');
    }
    if (requestedTaskIds.length > 0 && linkedTasks.length === 0) {
      throw new BadRequestException('Task project tidak ditemukan atau tidak bisa diakses');
    }
    const target = await this.assertTarget(targetId);
    const kpiMeta = await this.prisma.dT_KPI.findFirst({
      where: { targets: { some: { id: targetId } } },
      select: { ownerNik: true, departmentId: true },
    });
    if (!kpiMeta) throw new NotFoundException('KPI tidak ditemukan');
    const ownerNik = (kpiMeta.ownerNik ?? '').trim();
    if (ownerNik) {
      if (ownerNik !== nik) {
        throw new ForbiddenException('Target tidak termasuk lembar KPI Anda');
      }
    } else {
      const kpiDept = (kpiMeta.departmentId ?? '').trim();
      if (kpiDept && kpiDept !== departmentId.trim()) {
        throw new ForbiddenException('Target tidak termasuk departemen ini');
      }
    }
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
    const homeDept = await this.homeDepartmentId(nik);
    const uploaded = files.length
      ? await this.storeUploads(nik, month, files, homeDept)
      : [];
    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.dT_KPI_ENTRY.findUnique({
        where: { targetId_nik_month: { targetId, nik, month } },
        include: { files: true },
      });
      const mergedProjectIds = Array.from(
        new Set([
          ...(before?.projectId ? [before.projectId] : []),
          ...this.parseProjectIds(before?.projectIds),
          ...linkedProjects.map((p) => p.id),
        ]),
      );
      const existingTaskRefs = this.parseTaskRefs(before?.projectIds);
      const seenTasks = new Set(existingTaskRefs.map((r) => r.taskId));
      const nowIso = new Date().toISOString();
      let mergedTaskRefs = [
        ...existingTaskRefs,
        ...linkedTasks
          .filter((t) => !seenTasks.has(t.id))
          .map((t) => ({
            taskId: t.id,
            attachedAt: nowIso,
            note: null as string | null,
          })),
      ];
      // Keterangan per referensi project (slot), bukan menimpa entry.note global.
      if (bindSlot) {
        const slotNote = trimmed ? trimmed.slice(0, 2000) : null;
        const idx = mergedTaskRefs.findIndex((r) => r.taskId === bindSlot);
        if (idx >= 0) {
          mergedTaskRefs[idx] = {
            ...mergedTaskRefs[idx],
            attachedAt: mergedTaskRefs[idx].attachedAt ?? nowIso,
            ...(slotNote ? { note: slotNote } : {}),
          };
        } else {
          mergedTaskRefs = [
            ...mergedTaskRefs,
            {
              taskId: bindSlot,
              attachedAt: nowIso,
              note: slotNote,
            },
          ];
        }
      }
      const serialized = this.serializeRefs(mergedProjectIds, mergedTaskRefs);
      const keepDone = before?.workStatus === 'done';
      const entryNote = bindSlot ? before?.note ?? null : trimmed || null;
      const entry = await tx.dT_KPI_ENTRY.upsert({
        where: { targetId_nik_month: { targetId, nik, month } },
        create: {
          targetId,
          nik,
          month,
          // Tanpa project-ref: note entry-level. Dengan slot: note ada di task ref JSON.
          note: bindSlot ? null : entryNote,
          projectId: mergedProjectIds[0] ?? null,
          projectIds: serialized,
          workStatus: 'doing',
        },
        update: {
          ...(bindSlot
            ? // Bersihkan note global lama; keterangan sekarang per slot/ref.
              { note: null }
            : trimmed
              ? { note: trimmed.slice(0, 2000) }
              : {}),
          ...(serialized
            ? {
                projectId: mergedProjectIds[0] ?? null,
                projectIds: serialized,
              }
            : {}),
          // Submit bukti tidak otomatis menyelesaikan target; user geser status manual.
          ...(keepDone ? {} : { workStatus: 'doing' }),
        },
      });
      if (uploaded.length) {
        await tx.dT_KPI_ENTRY_FILE.createMany({
          data: uploaded.map((file) => ({
            ...file,
            entryId: entry.id,
            uploadedBy: actorNik,
            kind: 'task',
            slotKey: bindSlot,
          })),
        });
      }
      const after = await tx.dT_KPI_ENTRY.findUnique({
        where: { id: entry.id },
        include: { files: true },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId: homeDept,
        month,
        entityType: 'file',
        entityId: entry.id,
        kpiId: target.kpiId,
        action: 'upload',
        summary: trimmed
          ? `Submit bukti "${targetLabel}"${bindSlot ? ' (ref project)' : ''}: ${trimmed}`
          : `Submit bukti "${targetLabel}"${bindSlot ? ' (ref project)' : ''} · unggah ${uploaded.length} file`,
        before,
        after,
      });
      return after;
    });
    const name = await this.displayName(nik);
    const supervisors = await this.supervisorsOf(homeDept, nik);
    void this.notifyUsers(
      supervisors.map((head) => head.nik),
      nik,
      'Submit KPI',
      `${name} mengunggah bukti untuk "${notifyLabel}"`,
      this.sheetPath(homeDept, nik),
      'kpi.status',
      supervisors,
    );
    return {
      note: saved?.note ?? null,
      workStatus: this.workStatusOf(saved?.workStatus),
      project: linkedProjects[0] ?? null,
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
    projectIdsRaw?: string,
    taskIdsRaw?: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa menambah file');
    }
    const requestedIds = this.parseProjectIds(projectIdsRaw);
    const requestedTaskIds = this.parseProjectIds(taskIdsRaw);
    if (!files.length && requestedIds.length === 0 && requestedTaskIds.length === 0) {
      throw new BadRequestException('Lampirkan file tambahan atau pilih referensi task/project');
    }
    const [linkedProjects, linkedTasks] = await Promise.all([
      this.resolveUserProjects(nik, requestedIds),
      this.resolveUserTasks(nik, requestedTaskIds),
    ]);
    const target = await this.assertTarget(targetId);
    const periodic = target.cadence === 'daily' || target.cadence === 'weekly';
    const cleanSlot = slotKey?.trim()
      ? slotKey.trim().slice(0, 40)
      : requestedTaskIds[0]?.slice(0, 40) || null;
    let entry = await this.prisma.dT_KPI_ENTRY.findUnique({
      where: { targetId_nik_month: { targetId, nik, month } },
    });
    if (!periodic && entry?.workStatus !== 'done') {
      throw new BadRequestException('File tambahan hanya bisa ditambah setelah target selesai');
    }
    const mergedProjectIds = Array.from(
      new Set([
        ...(entry?.projectId ? [entry.projectId] : []),
        ...this.parseProjectIds(entry?.projectIds),
        ...linkedProjects.map((p) => p.id),
      ]),
    );
    const existingTaskRefs = this.parseTaskRefs(entry?.projectIds);
    const seenTasks = new Set(existingTaskRefs.map((r) => r.taskId));
    const nowIso = new Date().toISOString();
    const mergedTaskRefs = [
      ...existingTaskRefs,
      ...linkedTasks
        .filter((t) => !seenTasks.has(t.id))
        .map((t) => ({ taskId: t.id, attachedAt: nowIso })),
    ];
    const serialized = this.serializeRefs(mergedProjectIds, mergedTaskRefs);
    const extraLabel = await this.kpiTitle(targetId);
    const notifyLabel = await this.targetText(targetId);
    const homeDept = await this.homeDepartmentId(nik);
    const uploaded = files.length ? await this.storeUploads(nik, month, files, homeDept) : [];
    const saved = await this.prisma.$transaction(async (tx) => {
      if (!entry) {
        entry = await tx.dT_KPI_ENTRY.create({
          data: {
            targetId,
            nik,
            month,
            workStatus: 'doing',
            projectId: mergedProjectIds[0] ?? null,
            projectIds: serialized,
          },
        });
      } else if (linkedProjects.length > 0 || linkedTasks.length > 0) {
        entry = await tx.dT_KPI_ENTRY.update({
          where: { id: entry.id },
          data: {
            projectId: mergedProjectIds[0] ?? null,
            projectIds: serialized,
          },
        });
      }
      if (uploaded.length) {
        await tx.dT_KPI_ENTRY_FILE.createMany({
          data: uploaded.map((file) => ({
            ...file,
            entryId: entry!.id,
            uploadedBy: actorNik,
            kind: cleanSlot ? 'task' : 'extra',
            slotKey: cleanSlot,
          })),
        });
      }
      const after = await tx.dT_KPI_ENTRY.findUnique({
        where: { id: entry.id },
        include: { files: { orderBy: { uploadedAt: 'asc' } } },
      });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId: homeDept,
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
    const supervisors = await this.supervisorsOf(homeDept, nik);
    void this.notifyUsers(
      supervisors.map((head) => head.nik),
      nik,
      'File tambahan KPI',
      `${name} menambah file tambahan pada "${notifyLabel}"`,
      this.sheetPath(homeDept, nik),
      'kpi.status',
      supervisors,
    );
    return { files: (saved?.files ?? []).map((file) => this.presentFile(file)) };
  }

  async updateSubmitNote(
    actorNik: string,
    departmentId: string,
    targetId: string,
    employeeNik: string,
    month: string,
    note: string,
    slotKey?: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa mengubah keterangan');
    }
    const trimmed = note?.trim() ? note.trim().slice(0, 2000) : null;
    const bindSlot = slotKey?.trim().slice(0, 40) || null;
    const target = await this.assertTarget(targetId);
    const entry = await this.prisma.dT_KPI_ENTRY.findUnique({
      where: { targetId_nik_month: { targetId, nik, month } },
    });
    if (!entry) throw new NotFoundException('Entry KPI tidak ditemukan');

    const targetLabel = await this.kpiTitle(targetId);
    const saved = await this.prisma.$transaction(async (tx) => {
      if (bindSlot) {
        const projectIds = this.parseProjectIds(entry.projectIds);
        let taskRefs = this.parseTaskRefs(entry.projectIds);
        const idx = taskRefs.findIndex((ref) => ref.taskId === bindSlot);
        const nowIso = new Date().toISOString();
        if (idx >= 0) {
          taskRefs[idx] = { ...taskRefs[idx], note: trimmed };
        } else {
          taskRefs = [
            ...taskRefs,
            { taskId: bindSlot, attachedAt: nowIso, note: trimmed },
          ];
        }
        await tx.dT_KPI_ENTRY.update({
          where: { id: entry.id },
          data: {
            note: null,
            projectIds: this.serializeRefs(projectIds, taskRefs),
          },
        });
      } else {
        await tx.dT_KPI_ENTRY.update({
          where: { id: entry.id },
          data: { note: trimmed },
        });
      }
      const after = await tx.dT_KPI_ENTRY.findUnique({ where: { id: entry.id } });
      await this.writeLog(tx, {
        actorNik,
        subjectNik: nik,
        departmentId,
        month,
        entityType: 'entry',
        entityId: entry.id,
        kpiId: target.kpiId,
        action: 'note',
        summary: trimmed
          ? `Ubah keterangan "${targetLabel}"${bindSlot ? ' (ref project)' : ''}: ${trimmed}`
          : `Hapus keterangan "${targetLabel}"${bindSlot ? ' (ref project)' : ''}`,
        before: { note: entry.note, slotKey: bindSlot },
        after,
      });
      return after;
    });

    return {
      note: saved?.note ?? null,
      slotKey: bindSlot,
      slotNote: trimmed,
    };
  }

  private async resolveStoredFile(actorNik: string, fileId: string) {
    const id = fileId?.trim();
    if (!id) throw new BadRequestException('File tidak valid');

    const entryFile = await this.prisma.dT_KPI_ENTRY_FILE.findUnique({
      where: { id },
      include: {
        entry: {
          select: {
            nik: true,
            month: true,
            target: { select: { kpi: { select: { departmentId: true, ownerNik: true } } } },
          },
        },
      },
    });
    if (entryFile) {
      await this.assertCanViewEmployee(
        actorNik,
        entryFile.entry.nik,
        entryFile.entry.target.kpi.departmentId,
      );
      return {
        url: entryFile.url,
        filename: entryFile.filename,
        mimeType: entryFile.mimeType || 'application/octet-stream',
      };
    }

    const reopen = await this.prisma.dT_KPI_REOPEN.findUnique({
      where: { id },
      select: {
        nik: true,
        baUrl: true,
        baFilename: true,
        mimeType: true,
        target: { select: { kpi: { select: { departmentId: true } } } },
      },
    });
    if (reopen) {
      await this.assertCanViewEmployee(actorNik, reopen.nik, reopen.target.kpi.departmentId);
      return {
        url: reopen.baUrl,
        filename: reopen.baFilename,
        mimeType: reopen.mimeType || 'application/octet-stream',
      };
    }

    throw new NotFoundException('File tidak ditemukan');
  }

  /**
   * Stream file bytes for in-app preview/download.
   * `fileId` may be DT_KPI_ENTRY_FILE.id or DT_KPI_REOPEN.id (BA).
   */
  async fileContent(actorNik: string, fileId: string): Promise<{
    buffer: Buffer;
    filename: string;
    mimeType: string;
  }> {
    const file = await this.resolveStoredFile(actorNik, fileId);
    const buffer = await this.storage.downloadSharedUrl(file.url);
    return {
      buffer,
      filename: file.filename,
      mimeType: file.mimeType,
    };
  }

  /** Public-fetchable Dropbox URL for Microsoft/Google office viewers. */
  async fileEmbedUrl(actorNik: string, fileId: string): Promise<{ url: string; filename: string }> {
    const file = await this.resolveStoredFile(actorNik, fileId);
    const url = await this.storage.getEmbeddableUrl(file.url);
    return { url, filename: file.filename };
  }

  async deleteEntryFile(
    actorNik: string,
    departmentId: string,
    targetId: string,
    fileId: string,
    employeeNik: string,
    month: string,
  ) {
    this.assertMonth(month);
    const nik = this.assertNik(employeeNik);
    if (actorNik.trim() !== nik) {
      throw new ForbiddenException('Hanya karyawan yang bersangkutan yang bisa menghapus file');
    }
    const cleanFileId = fileId?.trim();
    if (!cleanFileId) throw new BadRequestException('File tidak valid');
    const target = await this.assertTarget(targetId);
    const entry = await this.prisma.dT_KPI_ENTRY.findUnique({
      where: { targetId_nik_month: { targetId, nik, month } },
      include: { files: true },
    });
    if (!entry) throw new NotFoundException('Entry KPI tidak ditemukan');
    const file = entry.files.find((item) => item.id === cleanFileId);
    if (!file) throw new NotFoundException('File tidak ditemukan');

    try {
      await this.storage.deleteFile(file.url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Dropbox delete skipped for ${file.id}: ${message}`);
    }

    const targetLabel = await this.kpiTitle(targetId);
    const slotKey = file.slotKey?.trim() || null;
    const saved = await this.prisma.$transaction(async (tx) => {
      await tx.dT_KPI_ENTRY_FILE.delete({ where: { id: file.id } });
      const remainingFiles = await tx.dT_KPI_ENTRY_FILE.findMany({
        where: { entryId: entry.id },
        select: { id: true, slotKey: true },
      });
      const remaining = remainingFiles.length;
      const slotStillHasFiles = slotKey
        ? remainingFiles.some((row) => row.slotKey === slotKey)
        : false;

      const projectIds = this.parseProjectIds(entry.projectIds);
      let taskRefs = this.parseTaskRefs(entry.projectIds);
      let clearedSlotNote: string | null = null;
      if (slotKey && !slotStillHasFiles) {
        const idx = taskRefs.findIndex((ref) => ref.taskId === slotKey);
        if (idx >= 0 && taskRefs[idx].note) {
          clearedSlotNote = taskRefs[idx].note;
          taskRefs[idx] = { ...taskRefs[idx], note: null };
        }
      }

      const clearEntryNote = remaining === 0 && Boolean(entry.note);
      const nextProjectIds =
        slotKey && clearedSlotNote !== null
          ? this.serializeRefs(projectIds, taskRefs)
          : undefined;

      if (clearEntryNote || nextProjectIds !== undefined) {
        await tx.dT_KPI_ENTRY.update({
          where: { id: entry.id },
          data: {
            ...(clearEntryNote ? { note: null } : {}),
            ...(nextProjectIds !== undefined ? { projectIds: nextProjectIds } : {}),
          },
        });
      }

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
        action: 'delete',
        summary:
          clearEntryNote || clearedSlotNote
            ? `Hapus file "${file.filename}" + keterangan dari "${targetLabel}"`
            : `Hapus file "${file.filename}" dari "${targetLabel}"`,
        before: {
          file: this.presentFile(file),
          ...(clearEntryNote ? { note: entry.note } : {}),
          ...(clearedSlotNote ? { slotNote: clearedSlotNote, slotKey } : {}),
        },
        after,
      });
      return after;
    });

    return {
      note: saved?.note ?? null,
      files: (saved?.files ?? []).map((row) => this.presentFile(row)),
    };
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
    const cleanSlot = slotKey?.trim().slice(0, 40);
    if (!cleanSlot) throw new BadRequestException('Slot ceklist wajib diisi');
    const target = await this.assertTarget(targetId);
    if (target.cadence !== 'daily' && target.cadence !== 'weekly') {
      throw new BadRequestException('Target ini bukan ceklist harian/mingguan');
    }
    const totalSlots = this.periodicSlotCount(target.cadence, month);
    const pointLabel = await this.pointLabel(targetId);
    const homeDept = await this.homeDepartmentId(nik);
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
        departmentId: homeDept,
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
      const supervisors = await this.supervisorsOf(homeDept, nik);
      void this.notifyUsers(
        supervisors.map((head) => head.nik),
        nik,
        'Ceklist KPI Selesai',
        `${name} menyelesaikan seluruh ceklist "${pointLabel}" (${saved.checkedCount}/${totalSlots})`,
        this.sheetPath(homeDept, nik),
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
    const homeDept = await this.homeDepartmentId(nik);
    const [stored] = await this.storeUploads(nik, month, [file], homeDept);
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
    const supervisors = await this.supervisorsOf(homeDept, nik);
    void this.notifyUsers(
      supervisors.map((head) => head.nik),
      nik,
      'Permohonan pembukaan upload KPI',
      `${name} mengajukan pembukaan upload "${targetText}"`,
      this.sheetPath(homeDept, nik),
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

  async logs(
    actorNik: string,
    departmentId: string,
    nik: string | undefined,
    month: string,
    kpiId: string | undefined,
  ) {
    this.assertMonth(month);
    const profile = await this.assertCanViewDepartment(actorNik, departmentId);
    const kpi = kpiId?.trim();
    if (kpi && !/^[0-9a-f-]{36}$/i.test(kpi)) throw new BadRequestException('KPI tidak valid');
    const requested = nik?.trim() ? this.assertNik(nik) : undefined;
    const allowed = this.seesWholeDepartment(profile, departmentId)
      ? null
      : await this.restrictedSubjectNiks(profile, await this.dailyTask.employees(departmentId));
    if (requested && allowed && !allowed.has(requested)) {
      throw new ForbiddenException('KPI karyawan ini tidak bisa dilihat');
    }
    if (allowed && !requested && allowed.size === 0) return [];
    const rows = await this.prisma.dT_KPI_LOG.findMany({
      where: {
        departmentId,
        month,
        ...(kpi ? { kpiId: kpi } : {}),
        ...(requested
          ? { subjectNik: requested }
          : allowed
            ? { subjectNik: { in: [...allowed] } }
            : {}),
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

  private normalizeScoreKind(raw: string | undefined, methodId?: string): KpiScoreKind {
    const candidate = (raw?.trim() || methodId?.trim() || 'gte') as string;
    if ((KPI_SCORE_KINDS as readonly string[]).includes(candidate)) {
      return candidate as KpiScoreKind;
    }
    throw new BadRequestException(
      `scoreKind tidak valid. Pilih salah satu: ${KPI_SCORE_KINDS.join(', ')}`,
    );
  }

  private async ensureMethodScoreKindColumn() {
    await this.prisma.$executeRawUnsafe(`
      IF COL_LENGTH(N'dbo.DT_KPI_METHOD', N'scoreKind') IS NULL
      ALTER TABLE dbo.DT_KPI_METHOD ADD scoreKind VARCHAR(40) NOT NULL
        CONSTRAINT DF_DT_KPI_METHOD_scoreKind DEFAULT 'gte'
    `);
    await this.prisma.$executeRawUnsafe(`
      UPDATE dbo.DT_KPI_METHOD SET scoreKind = id
      WHERE id IN ('gte','lte','fixed-date','late-days','findings','zero','subordinate')
    `);
  }

  private async ensureSeed() {
    await this.ensureMethodScoreKindColumn();
    for (const [index, method] of KPI_METHODS.entries()) {
      await this.prisma.dT_KPI_METHOD.upsert({
        where: { id: method.id },
        create: { ...method, sortOrder: index },
        update: { scoreKind: method.scoreKind },
      });
    }
    for (const category of KPI_CATEGORIES) {
      await this.prisma.dT_KPI_CATEGORY.upsert({
        where: { id: category.id },
        create: category,
        update: {},
      });
    }
    await this.ensureEvaluatorAssignmentSeed();
  }

  private async ensureEvaluatorAssignmentSeed() {
    try {
      for (const subjectNik of SEED_EVALUATOR_SUBJECTS) {
        const existing = await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT TOP 1 CONVERT(varchar(36), id) AS id
          FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
          WHERE evaluatorNik = ${SEED_EVALUATOR_NIK} AND subjectNik = ${subjectNik}
        `;
        if (existing[0]?.id) continue;
        const id = crypto.randomUUID();
        await this.prisma.$executeRaw`
          INSERT INTO dbo.DT_KPI_EVALUATOR_ASSIGNMENT
            (id, evaluatorNik, subjectNik, active, createdBy, createdAt, updatedAt)
          VALUES
            (${id}, ${SEED_EVALUATOR_NIK}, ${subjectNik}, 0, ${SEED_EVALUATOR_CREATED_BY},
             SYSUTCDATETIME(), SYSUTCDATETIME())
        `;
      }
    } catch (error) {
      this.logger.warn(
        `ensureEvaluatorAssignmentSeed skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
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

  private async departmentNameOf(departmentId: string): Promise<string> {
    const id = departmentId?.trim();
    if (!id) return '';
    const rows = await this.prisma.$queryRaw<{ name: string | null }[]>`
      SELECT TOP 1 LTRIM(RTRIM(d.DepartemenStr)) AS name
      FROM hris.dbo.tbldepartemen d
      WHERE LTRIM(RTRIM(CONVERT(varchar(30), d.DepartemenIDLng))) = ${id}
    `;
    return rows[0]?.name?.trim() || '';
  }

  private isAccountingOrTaxDept(name: string): boolean {
    const n = name.trim().toUpperCase();
    if (!n) return false;
    if (n.includes('ACCOUNTING')) return true;
    return n === 'TAX' || n.startsWith('TAX ') || n.endsWith(' TAX') || n.includes(' TAX ');
  }

  private isExcelUpload(filename: string, mimeType?: string | null): boolean {
    const name = filename.toLowerCase();
    const mime = (mimeType || '').toLowerCase();
    return (
      name.endsWith('.xls') ||
      name.endsWith('.xlsx') ||
      name.endsWith('.xlsm') ||
      mime.includes('excel') ||
      mime.includes('spreadsheetml')
    );
  }

  private maxUploadBytes(departmentName: string, filename: string, mimeType?: string | null): number {
    const base = 15 * 1024 * 1024;
    const excelAccountingTax = 70 * 1024 * 1024;
    if (this.isAccountingOrTaxDept(departmentName) && this.isExcelUpload(filename, mimeType)) {
      return excelAccountingTax;
    }
    return base;
  }

  private assertAllowedUpload(filename: string, mimeType?: string | null) {
    const name = filename.toLowerCase();
    const mime = (mimeType || '').toLowerCase();
    const allowedExt =
      /\.(pdf|png|jpe?g|gif|webp|doc|docx|xls|xlsx|xlsm|ppt|pptx|txt|zip)$/i.test(name);
    const allowedMime =
      !mime ||
      mime.startsWith('image/') ||
      mime === 'application/pdf' ||
      mime.includes('officedocument') ||
      mime.includes('msword') ||
      mime.includes('ms-excel') ||
      mime.includes('ms-powerpoint') ||
      mime.includes('spreadsheet') ||
      mime === 'text/plain' ||
      mime === 'application/zip' ||
      mime === 'application/x-zip-compressed' ||
      mime === 'application/octet-stream';
    if (!allowedExt || !allowedMime) {
      throw new BadRequestException(`Tipe file tidak diizinkan (${filename})`);
    }
    if (name.endsWith('.html') || name.endsWith('.htm') || name.endsWith('.svg') || mime.includes('html') || mime.includes('svg')) {
      throw new BadRequestException(`Tipe file tidak diizinkan (${filename})`);
    }
  }

  private async storeUploads(
    nik: string,
    month: string,
    files: Express.Multer.File[],
    departmentId?: string,
  ) {
    const departmentName = departmentId ? await this.departmentNameOf(departmentId) : '';
    const uploaded: { url: string; filename: string; mimeType: string; bytes: number }[] = [];
    for (const file of files) {
      if (!file?.buffer?.length) continue;
      const filename = (file.originalname || 'file').slice(0, 255);
      this.assertAllowedUpload(filename, file.mimetype);
      const maxBytes = this.maxUploadBytes(departmentName, filename, file.mimetype);
      if (file.size > maxBytes) {
        const maxMb = Math.round(maxBytes / (1024 * 1024));
        throw new BadRequestException(`Maksimum ukuran file ${maxMb}MB (${filename})`);
      }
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

  /** Public wrapper for controller (employees list). */
  async assertDepartmentVisible(actorNik: string, departmentId: string) {
    await this.assertCanViewDepartment(actorNik, departmentId);
  }

  /**
   * SUPER, ADMIN, kpiAdmin, and a department-wide viewer of this department
   * (HEAD / teamMode department whose departmentIds include it) see every subject.
   * A HEAD who only reaches another department through an evaluator assignment does not.
   */
  private seesWholeDepartment(
    profile: {
      roleId: string
      kpiAdmin: boolean
      departmentIds: string[]
      teamMode: 'department' | 'subordinates' | 'none'
    },
    departmentId: string,
  ) {
    if (profile.roleId === 'SUPER' || profile.roleId === 'ADMIN' || profile.kpiAdmin) return true;
    const dept = departmentId.trim();
    return (
      profile.teamMode === 'department' &&
      profile.departmentIds.some((id) => id.trim() === dept)
    );
  }

  /** Self, subordinates when that is the team mode, plus assigned evaluator subjects on this roster. */
  private async restrictedSubjectNiks(
    profile: {
      nik: string
      position: string
      teamMode: 'department' | 'subordinates' | 'none'
    },
    employees: { nik: string; position: string }[],
  ) {
    const allowed = new Set<string>();
    const self = profile.nik.trim();
    const actorRank = this.pangkatRank(profile.position);
    for (const employee of employees) {
      const nik = employee.nik.trim();
      if (!/^\d{8}$/.test(nik)) continue;
      if (nik === self) {
        allowed.add(nik);
        continue;
      }
      if (
        profile.teamMode === 'subordinates' &&
        this.pangkatRank(employee.position) > actorRank
      ) {
        allowed.add(nik);
      }
    }
    const subjects = await this.subjectsOfEvaluator(self);
    if (!subjects.length) return allowed;
    const roster = new Set(employees.map((employee) => employee.nik.trim()));
    for (const subject of subjects) {
      if (roster.has(subject)) allowed.add(subject);
    }
    return allowed;
  }

  /** Dept overview (progress/logs/employees): own depts, wide roles, or evaluator subject dept. */
  private async assertCanViewDepartment(actorNik: string, departmentId: string) {
    const profile = await this.profile(actorNik);
    const dept = departmentId.trim();
    if (!dept) throw new ForbiddenException('Departemen tidak valid');
    const seesAll = profile.roleId === 'SUPER' || profile.roleId === 'ADMIN' || profile.kpiAdmin;
    if (seesAll) return profile;
    if (profile.departmentIds.map((id) => id.trim()).includes(dept)) return profile;
    const subjects = await this.subjectsOfEvaluator(profile.nik);
    for (const subjectNik of subjects) {
      const subjectDept = await this.departmentOf(subjectNik);
      if ((subjectDept ?? '').trim() === dept) return profile;
    }
    throw new ForbiddenException('Departemen ini tidak bisa dilihat');
  }

  private async assertCanViewEmployee(
    actorNik: string,
    employeeNik: string,
    departmentId: string | null | undefined,
  ) {
    const profile = await this.profile(actorNik);
    const subject = employeeNik.trim();
    if (await this.isActiveEvaluator(profile.nik, subject)) return;
    const seesAll = profile.roleId === 'SUPER' || profile.roleId === 'ADMIN' || profile.kpiAdmin;
    if (subject === profile.nik) return;
    const dept =
      ((await this.departmentOf(subject)) ?? '').trim() || (departmentId ?? '').trim();
    if (!seesAll && (!dept || !profile.departmentIds.includes(dept))) {
      throw new ForbiddenException('File KPI ini tidak bisa dilihat');
    }
    const wideRole =
      profile.roleId === 'HEAD' ||
      profile.roleId === 'SUPER' ||
      profile.roleId === 'ADMIN' ||
      profile.kpiAdmin;
    if (!wideRole && !profile.isTeamLead) {
      throw new ForbiddenException('Karyawan hanya bisa melihat file KPI sendiri');
    }
    if (profile.teamMode === 'subordinates') {
      const ok = await this.isSubordinateOf(profile, subject);
      if (!ok) throw new ForbiddenException('Hanya bisa melihat file KPI staf bawahan');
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

  /**
   * Who may fill realisasi / decide reopen for a subject sheet.
   * SUPER/ADMIN always; if subject has an active evaluator assignment, only that evaluator;
   * otherwise HEAD / kpiAdmin / team-lead rules.
   */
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
    const subject = subjectNik.trim();
    const dept = ((await this.departmentOf(subject)) || '').trim() || departmentId.trim();
    if (!dept || !subject) return false;
    if (profile.roleId === 'SUPER' || profile.roleId === 'ADMIN') return true;
    const assignedEvaluator = await this.activeEvaluatorOf(subject);
    if (assignedEvaluator) {
      return profile.nik === assignedEvaluator;
    }
    if (await this.isHeadOf(profile.nik, dept)) return true;
    if (profile.kpiAdmin && profile.departmentIds.includes(dept)) return true;
    if (!profile.isTeamLead || profile.teamMode !== 'subordinates') return false;
    if (!profile.departmentIds.includes(dept)) return false;
    return this.isSubordinateOf(profile, subject);
  }

  private async activeEvaluatorOf(subjectNik: string): Promise<string | null> {
    const nik = subjectNik?.trim() ?? '';
    if (!/^\d{8}$/.test(nik)) return null;
    try {
      const rows = await this.prisma.$queryRaw<{ evaluatorNik: string }[]>`
        SELECT TOP 1 LTRIM(RTRIM(evaluatorNik)) AS evaluatorNik
        FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
        WHERE subjectNik = ${nik} AND active = 1
      `;
      const evaluator = rows[0]?.evaluatorNik?.trim() ?? '';
      return /^\d{8}$/.test(evaluator) ? evaluator : null;
    } catch (error) {
      this.logger.warn(
        `activeEvaluatorOf failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async isActiveEvaluator(actorNik: string, subjectNik: string): Promise<boolean> {
    const evaluator = await this.activeEvaluatorOf(subjectNik);
    return Boolean(evaluator && evaluator === actorNik.trim());
  }

  private async subjectsOfEvaluator(actorNik: string): Promise<string[]> {
    const nik = actorNik?.trim() ?? '';
    if (!/^\d{8}$/.test(nik)) return [];
    try {
      const rows = await this.prisma.$queryRaw<{ subjectNik: string }[]>`
        SELECT LTRIM(RTRIM(subjectNik)) AS subjectNik
        FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
        WHERE evaluatorNik = ${nik} AND active = 1
        ORDER BY subjectNik
      `;
      return rows.map((row) => row.subjectNik.trim()).filter((value) => /^\d{8}$/.test(value));
    } catch (error) {
      this.logger.warn(
        `subjectsOfEvaluator failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  private async homeDepartmentId(nik: string) {
    return (await this.departmentOf(nik)) || '';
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
