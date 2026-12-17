// src/cronjob/cronjob.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { DT_IMAGES } from '@prisma/client';
import { DropboxStorageService } from '../../storage/dropbox.storage.service';
import { MailService } from '../mail/mail.service';
import { PushService } from '../../notifications/push.service';
import { DailyTaskKpiService } from '../../daily-task/daily-task-kpi.service';

type ImageRow = Pick<DT_IMAGES, 'id' | 'url' | 'createdAt'>;

export interface CleanupStats {
  checked: number;
  deleted: number;
  blobErrors: number;
  durationMs: number;
}

function startOfMonthWIBtoUTC(monthsAgo = 0): Date {
  // Pastikan monthsAgo valid
  const n = Number.isFinite(monthsAgo) && monthsAgo >= 0 ? Math.floor(monthsAgo) : 0;

  const WIB_OFFSET_MS = 7 * 60 * 60 * 1000; // UTC+7
  const now = new Date();
  const nowWibMs = now.getTime() + WIB_OFFSET_MS;
  const nowWib = new Date(nowWibMs);

  // Awal bulan WIB (jam 00:00 WIB di bulan ini)
  const startThisMonthWib = new Date(
    Date.UTC(nowWib.getUTCFullYear(), nowWib.getUTCMonth(), 1, 0, 0, 0, 0),
  );

  // Mundur n bulan pada “waktu WIB”
  const targetMonthWib = new Date(
    Date.UTC(
      startThisMonthWib.getUTCFullYear(),
      startThisMonthWib.getUTCMonth() - n,
      1,
      0,
      0,
      0,
      0,
    ),
  );

  // Konversi balik ke UTC riil
  return new Date(targetMonthWib.getTime() - WIB_OFFSET_MS);
}

@Injectable()
export class CronjobService {
  private readonly logger = new Logger(CronjobService.name);

  // ✅ Default yang aman + sanitasi
  private readonly keepLastNMonths: number = (() => {
    const v = Number(process.env.KEEP_LAST_N_MONTHS ?? 1);
    return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1;
  })();

  private readonly batchSize: number = (() => {
    const v = Number(process.env.CLEANUP_BATCH_SIZE ?? 500);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 500;
  })();

  private readonly dryRun: boolean =
    String(process.env.CLEANUP_DRY_RUN ?? 'false').toLowerCase() === 'true';

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: DropboxStorageService,
    private readonly mailService: MailService,
    private readonly pushService: PushService,
    private readonly dailyTaskKpiService: DailyTaskKpiService,
  ) {}

  /** ⏱ TEST: tanggal 29 jam 16:49 WIB (ganti ke '0 0 0 29 * *' untuk produksi) */
  @Cron('0 00 00 29 * *', { timeZone: 'Asia/Jakarta' })
  async cleanupOldImages(): Promise<CleanupStats> {
    const started = Date.now();

    // Cutoff = awal bulan WIB dikurangi (keepLastNMonths - 1) bulan
    const cutoff = startOfMonthWIBtoUTC(this.keepLastNMonths - 1);

    this.logger.log(
      `Start monthly cleanup: keepLastNMonths=${this.keepLastNMonths} cutoff(UTC)=${cutoff.toISOString()} dryRun=${this.dryRun}`,
    );

    let checked = 0;
    let deleted = 0;
    let blobErrors = 0;
    let cursorId: string | undefined;

    const concurrencyEnv = Number(process.env.CLEANUP_CONCURRENCY ?? 10);
    const concurrency =
      Number.isFinite(concurrencyEnv) && concurrencyEnv > 0 ? Math.floor(concurrencyEnv) : 10;

    while (true) {
      const rows: ImageRow[] = await this.prisma.dT_IMAGES.findMany({
        where: { createdAt: { lt: cutoff } },
        orderBy: { createdAt: 'asc' },
        take: this.batchSize,
        ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
        select: { id: true, url: true, createdAt: true },
      });

      if (rows.length === 0) break;
      cursorId = rows[rows.length - 1].id;

      checked += rows.length;

      const okIds: string[] = [];
      for (let i = 0; i < rows.length; i += concurrency) {
        const slice = rows.slice(i, i + concurrency);
        await Promise.allSettled(
          slice.map(async (r) => {
            try {
              if (this.dryRun) {
                this.logger.debug(`[DRY] would delete: ${r.url}`);
                okIds.push(r.id);
                return;
              }
              await this.storageService.deleteFile(r.url);
              okIds.push(r.id);
            } catch (e) {
              blobErrors++;
              this.logger.warn(`Delete failed id=${r.id} :: ${(e as Error)?.message || e}`);
            }
          }),
        );
      }

      if (okIds.length) {
        if (this.dryRun) {
          this.logger.debug(`[DRY] would delete DB rows: ${okIds.length}`);
        } else {
          const res = await this.prisma.dT_IMAGES.deleteMany({ where: { id: { in: okIds } } });
          deleted += res.count;
        }
      }

      if (rows.length < this.batchSize) break;
    }

    const durationMs = Date.now() - started;
    this.logger.log(
      `Done monthly cleanup: checked=${checked} deleted=${deleted} blobErrors=${blobErrors} in ${durationMs}ms`,
    );
    return { checked, deleted, blobErrors, durationMs };
  }

  /**
   * ⏰ Daily Task Reminders & Standup Digest
   * Berjalan setiap hari pada pukul 09:00 WIB
   * Mengirim ringkasan tugas: overdue & jatuh tempo hari ini/besok ke masing-masing assignee
   */
  @Cron('0 0 9 * * *', { timeZone: 'Asia/Jakarta' })
  async sendDailyTaskRemindersAndDigest(): Promise<{
    usersProcessed: number;
    emailsSent: number;
    durationMs: number;
  }> {
    const started = Date.now();
    this.logger.log('Starting daily task reminder & digest cronjob...');

    const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
    const nowUtc = new Date();
    const nowWib = new Date(nowUtc.getTime() + WIB_OFFSET_MS);

    const y = nowWib.getUTCFullYear();
    const m = nowWib.getUTCMonth();
    const d = nowWib.getUTCDate();

    const todayStartUtc = new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - WIB_OFFSET_MS);
    const todayEndUtc = new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - WIB_OFFSET_MS);
    const tomorrowStartUtc = new Date(Date.UTC(y, m, d + 1, 0, 0, 0, 0) - WIB_OFFSET_MS);
    const tomorrowEndUtc = new Date(Date.UTC(y, m, d + 1, 23, 59, 59, 999) - WIB_OFFSET_MS);

    // Ambil semua task belum selesai dari project aktif yang memiliki deadline
    const tasks = await this.prisma.dT_TASK.findMany({
      where: {
        status: false,
        project: { isArchive: false },
        dueDate: { not: null },
      },
      select: {
        id: true,
        shortId: true,
        name: true,
        dueDate: true,
        id_dt_project: true,
        project: {
          select: {
            id: true,
            shortId: true,
            name: true,
          },
        },
        assignees: {
          where: { user: { statusActive: true } },
          include: {
            user: {
              select: {
                nik: true,
                nama: true,
                email: true,
                notificationPrefs: true,
              },
            },
          },
        },
      },
    });

    // Peta user ke task overdue, dueToday, dueTomorrow
    type UserTaskItem = {
      id: string;
      name: string;
      projectId: string;
      projectName: string;
      dueDate?: Date | null;
      daysOverdue?: number;
    };

    const userDigestMap = new Map<
      string,
      {
        user: { nik: string; nama: string; email: string; notificationPrefs?: string | null };
        overdue: Array<UserTaskItem & { daysOverdue: number }>;
        dueToday: Array<UserTaskItem>;
        dueTomorrow: Array<UserTaskItem>;
      }
    >();

    for (const t of tasks) {
      if (!t.dueDate) continue;

      const isOverdue = t.dueDate < todayStartUtc;
      const isDueToday = t.dueDate >= todayStartUtc && t.dueDate <= todayEndUtc;
      const isDueTomorrow =
        t.dueDate >= tomorrowStartUtc && t.dueDate <= tomorrowEndUtc;

      if (!isOverdue && !isDueToday && !isDueTomorrow) continue;

      const daysOverdue = isOverdue
        ? Math.max(
            1,
            Math.ceil((todayStartUtc.getTime() - t.dueDate.getTime()) / (1000 * 60 * 60 * 24)),
          )
        : 0;

      const projectId = t.project?.shortId || t.project?.id || t.id_dt_project;
      const projectName = t.project?.name || 'Project';
      const taskId = t.shortId || t.id;

      for (const a of t.assignees) {
        if (!a.user?.nik) continue;
        const nik = a.user.nik;

        if (!userDigestMap.has(nik)) {
          userDigestMap.set(nik, {
            user: {
              nik,
              nama: a.user.nama,
              email: a.user.email || '',
              notificationPrefs: a.user.notificationPrefs,
            },
            overdue: [],
            dueToday: [],
            dueTomorrow: [],
          });
        }

        const entry = userDigestMap.get(nik)!;
        if (isOverdue) {
          entry.overdue.push({
            id: taskId,
            name: t.name,
            projectId,
            projectName,
            dueDate: t.dueDate,
            daysOverdue,
          });
        } else if (isDueToday) {
          entry.dueToday.push({
            id: taskId,
            name: t.name,
            projectId,
            projectName,
            dueDate: t.dueDate,
          });
        } else if (isDueTomorrow) {
          entry.dueTomorrow.push({
            id: taskId,
            name: t.name,
            projectId,
            projectName,
            dueDate: t.dueDate,
          });
        }
      }
    }

    let emailsSent = 0;
    const usersProcessed = userDigestMap.size;

    for (const [nik, data] of userDigestMap.entries()) {
      const emailDigestAllowed = (() => {
        if (!data.user.email) return false;
        if (!data.user.notificationPrefs) return true;
        try {
          const prefs = JSON.parse(data.user.notificationPrefs);
          return prefs.emailDailyDigest !== false;
        } catch {
          return true;
        }
      })();

      try {
        if (emailDigestAllowed) {
          const totalActiveTasks = await this.prisma.dT_ASSIGNEE_TASK.count({
            where: {
              nik,
              task: {
                status: false,
                project: { isArchive: false },
              },
            },
          });

          await this.mailService.sendDailyDigestEmail({
            to: data.user.email,
            userName: data.user.nama,
            dueToday: data.dueToday,
            overdue: data.overdue,
            totalActiveTasks,
          });

          emailsSent++;
        }

        if (data.overdue.length > 0) {
          const n = data.overdue.length;
          this.pushService.notifyUser(nik, {
            type: 'task.overdue',
            title: 'Task terlambat',
            body: n === 1 ? data.overdue[0].name : `${n} task terlambat`,
            url: '/dashboard',
          });
        }

        if (data.dueToday.length > 0) {
          const n = data.dueToday.length;
          this.pushService.notifyUser(nik, {
            type: 'task.due_today',
            title: 'Jatuh tempo hari ini',
            body: n === 1 ? data.dueToday[0].name : `${n} task jatuh tempo hari ini`,
            url: '/dashboard',
          });
        }

        if (data.dueTomorrow.length > 0) {
          const n = data.dueTomorrow.length;
          this.pushService.notifyUser(nik, {
            type: 'task.due_tomorrow',
            title: 'Jatuh tempo besok',
            body: n === 1 ? data.dueTomorrow[0].name : `${n} task jatuh tempo besok`,
            url: '/dashboard',
          });
        }

        if (data.overdue.length > 0 || data.dueToday.length > 0) {
          this.pushService.notifyUser(nik, {
            type: 'digest.morning',
            title: 'Briefing pagi',
            body: `${data.dueToday.length} hari ini, ${data.overdue.length} terlambat`,
            url: '/dashboard',
          });
        }
      } catch (err) {
        this.logger.error(
          `Failed sending daily digest to ${data.user.email} (${nik}):`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }

    const durationMs = Date.now() - started;
    this.logger.log(
      `Daily task reminder cronjob completed: ${emailsSent} emails sent out of ${usersProcessed} users in ${durationMs}ms`,
    );

    return { usersProcessed, emailsSent, durationMs };
  }

  private nowWib(): Date {
    return new Date(Date.now() + 7 * 60 * 60 * 1000);
  }

  /** Pengingat jatuh tempo KPI (Bulanan & Mingguan) — 08:30 WIB, Senin–Jumat */
  @Cron('0 30 8 * * 1-5', { timeZone: 'Asia/Jakarta' })
  async sendKpiDueRemindersCron() {
    const result = await this.dailyTaskKpiService.sendKpiDueReminders(this.nowWib());
    this.logger.log(
      `KPI due reminders: ${result.usersNotified} users notified, ${result.emailsSent} emails sent`,
    );
    return result;
  }

  /** Rekap tindak lanjut KPI untuk HEAD & Manager — 09:00 WIB, Senin–Jumat */
  @Cron('0 0 9 * * 1-5', { timeZone: 'Asia/Jakarta' })
  async sendSupervisorKpiDigestCron() {
    const result = await this.dailyTaskKpiService.sendSupervisorKpiDigest(this.nowWib());
    this.logger.log(
      `KPI supervisor digest: ${result.usersNotified} supervisors notified, ${result.emailsSent} emails sent`,
    );
    return result;
  }

  /** Pengingat sore ceklist harian KPI yang belum dicentang — 16:00 WIB, Senin–Jumat */
  @Cron('0 0 16 * * 1-5', { timeZone: 'Asia/Jakarta' })
  async sendDailyChecklistAfternoonReminderCron() {
    const result = await this.dailyTaskKpiService.sendDailyChecklistAfternoonReminder(this.nowWib());
    this.logger.log(
      `KPI daily checklist reminder: ${result.usersNotified} users notified, ${result.emailsSent} emails sent`,
    );
    return result;
  }
}
