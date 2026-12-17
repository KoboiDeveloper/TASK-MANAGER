import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { Request, Response } from 'express';
import multer from 'multer';
import { DailyTaskService } from './daily-task.service';
import { DailyTaskKpiService } from './daily-task-kpi.service';
import { CommonResponse } from '../common/commonResponse';
import { handleException } from '../utils/handleException';
import { AuthGuard } from '../security/authGuard';

type AuthRequest = Request & { user?: { nik: string } };

@UseGuards(AuthGuard)
@Controller('api/daily-task')
export class DailyTaskController {
  constructor(
    private readonly dailyTaskService: DailyTaskService,
    private readonly kpiService: DailyTaskKpiService,
  ) {}

  @Get('access')
  async access(@Req() request: AuthRequest) {
    try {
      const data = await this.kpiService.access(this.actor(request));
      return new CommonResponse('Daily task access', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('project-tasks/:taskId/kpi-options')
  async projectTaskKpiOptions(@Req() request: AuthRequest, @Param('taskId') taskId: string) {
    try {
      const data = await this.kpiService.projectTaskKpiOptions(this.actor(request), taskId);
      return new CommonResponse('Opsi KPI task project', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Put('project-tasks/:taskId/kpi-link')
  async saveProjectTaskKpiLink(
    @Req() request: AuthRequest,
    @Param('taskId') taskId: string,
    @Body()
    body: {
      decision: 'INCLUDE' | 'EXCLUDE';
      links?: Array<{ assigneeNik: string; targetId: string }>;
    },
  ) {
    try {
      const data = await this.kpiService.saveProjectTaskKpiLink(
        this.actor(request),
        taskId,
        body,
      );
      return new CommonResponse('Status KPI task project diperbarui', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('my-tasks')
  async myTasks(@Req() request: AuthRequest) {
    try {
      const data = await this.kpiService.myTasks(this.actor(request));
      return new CommonResponse('Daftar task project', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('my-projects')
  async myProjects(@Req() request: AuthRequest) {
    try {
      const data = await this.kpiService.myProjects(this.actor(request));
      return new CommonResponse('Daftar project user', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('masters')
  async masters() {
    try {
      const data = await this.kpiService.masters();
      return new CommonResponse('Daily task masters', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Put('masters/methods')
  async saveMethod(
    @Req() request: AuthRequest,
    @Body() body: { id?: string; name: string; hint?: string; formula: string; scoreKind?: string },
  ) {
    try {
      const data = await this.kpiService.saveMethod(this.actor(request), body);
      return new CommonResponse('Metode disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Put('masters/categories')
  async saveCategory(@Req() request: AuthRequest, @Body() body: { id?: string; min: number; label: string }) {
    try {
      const data = await this.kpiService.saveCategory(this.actor(request), body);
      return new CommonResponse('Kategori disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('evaluator-assignments')
  async listEvaluatorAssignments(@Req() request: AuthRequest) {
    try {
      const data = await this.kpiService.listEvaluatorAssignments(this.actor(request));
      return new CommonResponse('Evaluator assignments', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Put('evaluator-assignments')
  async saveEvaluatorAssignments(
    @Req() request: AuthRequest,
    @Body() body: { evaluatorNik: string; subjectNiks: string[]; active: boolean },
  ) {
    try {
      const data = await this.kpiService.saveEvaluatorAssignments(this.actor(request), body);
      return new CommonResponse('Evaluator assignments disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Patch('evaluator-assignments/:id')
  async patchEvaluatorAssignment(
    @Req() request: AuthRequest,
    @Param('id') id: string,
    @Body() body: { active: boolean },
  ) {
    try {
      const data = await this.kpiService.patchEvaluatorAssignment(
        this.actor(request),
        id,
        Boolean(body?.active),
      );
      return new CommonResponse('Evaluator assignment diubah', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('departments')
  async departments(@Req() request: AuthRequest) {
    try {
      const all = await this.dailyTaskService.departments();
      const profile = await this.kpiService.access(this.actor(request));
      const seesAll =
        profile.roleId === 'SUPER' || profile.roleId === 'ADMIN' || profile.kpiAdmin;
      if (seesAll) {
        return new CommonResponse('Daily task departments', HttpStatus.OK, all);
      }
      const allowed = new Set(
        [
          ...(profile.departmentIds ?? []),
          profile.departmentId,
          ...(profile.evaluatorSubjects ?? []).map((s) => s.departmentId),
        ]
          .map((id) => (id ?? '').trim())
          .filter(Boolean),
      );
      const data = all.filter((dept) => allowed.has(dept.id.trim()));
      return new CommonResponse('Daily task departments', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('employees/search')
  async searchEmployees(@Req() request: AuthRequest, @Query('q') q: string) {
    try {
      const profile = await this.kpiService.access(this.actor(request));
      if (profile.roleId !== 'SUPER' && profile.roleId !== 'ADMIN') {
        return new CommonResponse('Employee search', HttpStatus.OK, []);
      }
      const data = await this.dailyTaskService.searchEmployees(q ?? '');
      return new CommonResponse('Employee search', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('departments/:id/employees')
  async employees(@Req() request: AuthRequest, @Param('id') id: string) {
    try {
      await this.kpiService.assertDepartmentVisible(this.actor(request), id);
      const data = await this.dailyTaskService.employees(id);
      return new CommonResponse('Daily task employees', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('departments/:id/sheet')
  async sheet(
    @Req() request: AuthRequest,
    @Param('id') id: string,
    @Query('nik') nik: string,
    @Query('month') month: string,
  ) {
    try {
      const data = await this.kpiService.sheet(this.actor(request), id, nik, month);
      return new CommonResponse('Daily task sheet', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('departments/:id/progress')
  async progress(
    @Req() request: AuthRequest,
    @Param('id') id: string,
    @Query('month') month: string,
  ) {
    try {
      const data = await this.kpiService.progress(this.actor(request), id, month);
      return new CommonResponse('Daily task progress', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  /** Badge sidebar: agregat missing realisasi per dept (bukan sheet per NIK). */
  @Get('missing-realisasi')
  async missingRealisasi(
    @Req() request: AuthRequest,
    @Query('month') month: string,
    @Query('departments') departments?: string,
  ) {
    try {
      const profile = await this.kpiService.access(this.actor(request));
      const wide =
        profile.roleId === 'SUPER' || profile.roleId === 'ADMIN' || profile.kpiAdmin;
      const fromQuery = (departments ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      const allowed = new Set(
        (profile.departmentIds?.length
          ? profile.departmentIds
          : profile.departmentId
            ? [profile.departmentId]
            : []
        ).map((id) => id.trim()),
      );
      // Wide: hitung hanya dept yang FE minta (query). Non-wide: filter ke akses user.
      const ids = wide
        ? fromQuery
        : (fromQuery.length ? fromQuery : [...allowed]).filter((id) => allowed.has(id));
      if (!ids.length) {
        return new CommonResponse('Daily task missing realisasi', HttpStatus.OK, []);
      }
      const data = await this.kpiService.missingRealisasiByDepartments(ids, month);
      return new CommonResponse('Daily task missing realisasi', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('departments/:id/logs')
  async logs(
    @Req() request: AuthRequest,
    @Param('id') id: string,
    @Query('nik') nik: string | undefined,
    @Query('month') month: string,
    @Query('kpiId') kpiId: string | undefined,
  ) {
    try {
      const data = await this.kpiService.logs(this.actor(request), id, nik, month, kpiId);
      return new CommonResponse('Daily task logs', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('departments/:id/kpis')
  async createKpi(
    @Req() request: AuthRequest,
    @Param('id') id: string,
    @Body() body: { nik: string; month: string; title: string; weight: number; seasonal?: boolean; breakdown?: string[]; escalation?: string[]; targets: [] },
  ) {
    try {
      const data = await this.kpiService.createKpi(this.actor(request), id, body.nik, body.month, body);
      return new CommonResponse('KPI disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Patch('kpis/:id')
  async updateKpi(
    @Req() request: AuthRequest,
    @Param('id') id: string,
    @Body() body: { departmentId: string; nik: string; month: string; title: string; weight: number; seasonal?: boolean; breakdown?: string[]; escalation?: string[]; targets: [] },
  ) {
    try {
      const data = await this.kpiService.updateKpi(this.actor(request), id, body.departmentId, body.nik, body.month, body);
      return new CommonResponse('KPI diperbarui', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('targets/:targetId/status')
  async status(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body() body: { departmentId: string; nik: string; month: string; status: string },
  ) {
    try {
      const data = await this.kpiService.setWorkStatus(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        body.status,
      );
      return new CommonResponse('Status disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('targets/:targetId/realisasi')
  async realisasi(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body() body: { departmentId: string; nik: string; month: string; realisasi: string },
  ) {
    try {
      const data = await this.kpiService.submitRealisasi(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        body.realisasi,
      );
      return new CommonResponse('Realisasi disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Patch('targets/:targetId/check')
  async toggleCheck(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body()
    body: {
      departmentId: string;
      nik: string;
      month: string;
      slotKey: string;
      checked: boolean;
      note?: string;
    },
  ) {
    try {
      const data = await this.kpiService.toggleCheck(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        body.slotKey,
        Boolean(body.checked),
        body.note,
      );
      return new CommonResponse('Ceklist disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('targets/:targetId/no-task')
  async noTask(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body() body: { departmentId: string; nik: string; month: string; reason: string },
  ) {
    try {
      const data = await this.kpiService.markNoTask(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        body.reason,
      );
      return new CommonResponse('Ditandai tidak ada task bulan ini', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('targets/:targetId/files/extra')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'files', maxCount: 10 }], {
      storage: multer.memoryStorage(),
      // Ceiling 70MB (Excel Accounting/Tax); service enforces 15MB otherwise.
      limits: { fileSize: 70 * 1024 * 1024 },
    }),
  )
  async extraFiles(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body()
    body: {
      departmentId: string;
      nik: string;
      month: string;
      slotKey?: string;
      projectIds?: string;
      taskIds?: string;
    },
    @UploadedFiles() uploaded?: { files?: Express.Multer.File[] },
  ) {
    try {
      const data = await this.kpiService.submitExtraFiles(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        uploaded?.files ?? [],
        body.slotKey,
        body.projectIds,
        body.taskIds,
      );
      return new CommonResponse('File tambahan disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('targets/:targetId/reopen')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'file', maxCount: 1 }], {
      storage: multer.memoryStorage(),
      limits: { fileSize: 70 * 1024 * 1024 },
    }),
  )
  async reopen(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body() body: { departmentId: string; nik: string; month: string },
    @UploadedFiles() uploaded?: { file?: Express.Multer.File[] },
  ) {
    try {
      const data = await this.kpiService.requestReopen(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        uploaded?.file?.[0],
      );
      return new CommonResponse('Permohonan pembukaan dikirim', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('targets/:targetId/reopen/:reopenId')
  async decide(
    @Req() request: AuthRequest,
    @Param('reopenId') reopenId: string,
    @Body() body: { departmentId: string; decision: string },
  ) {
    try {
      const data = await this.kpiService.decideReopen(
        this.actor(request),
        body.departmentId,
        reopenId,
        body.decision,
      );
      return new CommonResponse('Keputusan disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Patch('targets/:targetId/note')
  async updateNote(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body()
    body: {
      departmentId: string;
      nik: string;
      month: string;
      note?: string;
      slotKey?: string;
    },
  ) {
    try {
      const data = await this.kpiService.updateSubmitNote(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        body.note ?? '',
        body.slotKey,
      );
      return new CommonResponse('Keterangan disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('files/:fileId/content')
  async fileContent(
    @Req() request: AuthRequest,
    @Param('fileId') fileId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    try {
      const file = await this.kpiService.fileContent(this.actor(request), fileId);
      const safeName = file.filename.replace(/["\r\n]+/g, '_');
      const mime = (file.mimeType || '').toLowerCase();
      const isImage = mime.startsWith('image/') && !mime.includes('svg');
      const isPdf = mime === 'application/pdf';
      response.set({
        'Content-Type': isImage || isPdf ? file.mimeType : 'application/octet-stream',
        'Content-Disposition': `${isImage || isPdf ? 'inline' : 'attachment'}; filename="${safeName}"`,
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      });
      return new StreamableFile(file.buffer);
    } catch (error) {
      return handleException(error);
    }
  }

  @Get('files/:fileId/embed-url')
  async fileEmbedUrl(@Req() request: AuthRequest, @Param('fileId') fileId: string) {
    try {
      const data = await this.kpiService.fileEmbedUrl(this.actor(request), fileId);
      return new CommonResponse('Embed URL', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Delete('targets/:targetId/files/:fileId')
  async deleteFile(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Param('fileId') fileId: string,
    @Query('departmentId') departmentId: string,
    @Query('nik') nik: string,
    @Query('month') month: string,
  ) {
    try {
      const data = await this.kpiService.deleteEntryFile(
        this.actor(request),
        departmentId,
        targetId,
        fileId,
        nik,
        month,
      );
      return new CommonResponse('File dihapus', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  @Post('targets/:targetId/files')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'files', maxCount: 10 }], {
      storage: multer.memoryStorage(),
      limits: { fileSize: 70 * 1024 * 1024 },
    }),
  )
  async files(
    @Req() request: AuthRequest,
    @Param('targetId') targetId: string,
    @Body()
    body: {
      departmentId: string;
      nik: string;
      month: string;
      note?: string;
      projectId?: string;
      projectIds?: string;
      taskIds?: string;
      slotKey?: string;
    },
    @UploadedFiles() uploaded?: { files?: Express.Multer.File[] },
  ) {
    try {
      const data = await this.kpiService.submitFiles(
        this.actor(request),
        body.departmentId,
        targetId,
        body.nik,
        body.month,
        body.note ?? '',
        uploaded?.files ?? [],
        body.projectId,
        body.projectIds,
        body.taskIds,
        body.slotKey,
      );
      return new CommonResponse('Task disimpan', HttpStatus.OK, data);
    } catch (error) {
      return handleException(error);
    }
  }

  private actor(request: AuthRequest) {
    return request.user?.nik ?? '';
  }
}
