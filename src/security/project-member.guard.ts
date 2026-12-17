import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { PROJECT_ROLES_KEY } from './project-roles.decorator';
import { ALLOW_ARCHIVED_PROJECT_KEY } from './AllowArchivedProject.decorator';
import { Request } from 'express';

// =====================================================
// 🔹 AUTHENTICATED REQUEST TYPE
// =====================================================
interface AuthenticatedUser {
  nik: string;
  [key: string]: unknown;
}

interface ProjectRequest extends Request {
  user?: AuthenticatedUser;
  projectRole?: string;
  params: Record<string, string>;
  body: Record<string, any>;
  query: Record<string, any>;
}

// Helper: cek GUID (uniqueidentifier) valid
const GUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function asGuidOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return GUID_REGEX.test(value) ? value : null;
}

// =====================================================
// 🔹 PROJECT MEMBER GUARD
// =====================================================
@Injectable()
export class ProjectMemberGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ProjectRequest>();

    const requiredRoles = this.reflector.getAllAndOverride<string[]>(PROJECT_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const allowArchived = this.reflector.getAllAndOverride<boolean>(ALLOW_ARCHIVED_PROJECT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    // ✅ 1️⃣ Pastikan user login
    const user = req.user;
    if (!user?.nik) {
      throw new ForbiddenException('User not authenticated');
    }

    // ✅ 2️⃣ Ambil param/body/query dengan aman
    const params = req.params ?? {};
    const body = req.body ?? {};
    const query = req.query ?? {};

    const resolveProjectGuid = async (val: unknown): Promise<string | null> => {
      if (typeof val !== 'string' || !val.trim()) return null;
      const clean = val.trim();
      if (GUID_REGEX.test(clean)) return clean;
      const found = await this.prisma.dT_PROJECT.findFirst({
        where: { shortId: clean.toLowerCase() },
        select: { id: true },
      });
      return found?.id ?? null;
    };

    const resolveTaskGuid = async (val: unknown): Promise<string | null> => {
      if (typeof val !== 'string' || !val.trim()) return null;
      const clean = val.trim();
      if (GUID_REGEX.test(clean)) return clean;
      const found = await this.prisma.dT_TASK.findFirst({
        where: { shortId: clean.toLowerCase() },
        select: { id: true },
      });
      return found?.id ?? null;
    };

    // Resource ids win. A body projectId must not override the task's real project.
    const candidateFromParams =
      (await resolveProjectGuid(params.projectId)) ??
      (await resolveProjectGuid(params.idProject)) ??
      (await resolveProjectGuid(params.id));

    const candidateFromQuery =
      (await resolveProjectGuid(query.projectId)) ?? (await resolveProjectGuid(query.idProject));

    const taskId = await resolveTaskGuid(params.taskId);
    if (taskId && params.taskId) {
      params.taskId = taskId;
    }
    let projectIdFromTask: string | null = null;
    if (taskId) {
      const task = await this.prisma.dT_TASK.findUnique({
        where: { id: taskId },
        select: { id_dt_project: true },
      });
      projectIdFromTask = asGuidOrNull(task?.id_dt_project);
    }

    const subtaskId = asGuidOrNull(params.subtaskId);
    let projectIdFromSubtask: string | null = null;
    if (subtaskId) {
      const sub = await this.prisma.dT_SUB_TASK.findUnique({
        where: { id: subtaskId },
        select: { id_dt_task: true },
      });
      const subTaskTaskId = asGuidOrNull(sub?.id_dt_task);
      if (subTaskTaskId) {
        const task = await this.prisma.dT_TASK.findUnique({
          where: { id: subTaskTaskId },
          select: { id_dt_project: true },
        });
        projectIdFromSubtask = asGuidOrNull(task?.id_dt_project);
      }
    }

    const commentId = asGuidOrNull(params.commentId);
    let projectIdFromComment: string | null = null;
    if (commentId) {
      const comment = await this.prisma.dT_TASK_COMMENT.findUnique({
        where: { id: commentId },
        select: { task: { select: { id_dt_project: true } } },
      });
      projectIdFromComment = asGuidOrNull(comment?.task?.id_dt_project);
    }

    const resourceProject = projectIdFromTask || projectIdFromSubtask || projectIdFromComment;
    if (candidateFromParams && resourceProject && candidateFromParams !== resourceProject) {
      throw new ForbiddenException('Project does not match the resource');
    }

    const candidateFromBody =
      (await resolveProjectGuid(body.projectId)) ?? (await resolveProjectGuid(body.idProject));

    const projectId: string | null =
      candidateFromParams || resourceProject || candidateFromQuery || candidateFromBody || null;

    if (projectId) {
      if (params.projectId) params.projectId = projectId;
      if (params.idProject) params.idProject = projectId;
      if (params.id && req.baseUrl.includes('projects')) params.id = projectId;
    }

    // ✅ 6️⃣ Kalau tetap nggak ketemu / invalid → tolak sebelum kena Prisma
    if (!projectId) {
      throw new ForbiddenException('Missing or invalid projectId');
    }

    // ✅ 7️⃣ Cek project (hanya pakai projectId yang sudah terbukti GUID)
    const project = await this.prisma.dT_PROJECT.findFirst({
      where: {
        id: projectId,
        ...(allowArchived ? {} : { isArchive: false }),
      },
      select: {
        id: true,
        isArchive: true,
      },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    // ✅ 8️⃣ Cek membership
    const member = await this.prisma.dT_MEMBER_PROJECT.findFirst({
      where: { projectId, nik: user.nik },
    });

    const userRow = await this.prisma.dT_USER.findFirst({
      where: { nik: user.nik },
      select: { roleId: true },
    });
    const roleId = userRow?.roleId;

    // SUPER boleh akses tanpa jadi member
    if (roleId === 'SUPER') {
      return true;
    }

    if (!member) {
      throw new ForbiddenException('Access denied: you are not a member of this project');
    }

    // ✅ 9️⃣ Cek role jika ada batasan
    if (requiredRoles?.length && !requiredRoles.includes(member.id_dt_project_role)) {
      throw new ForbiddenException('Access denied: insufficient role');
    }

    // ✅ 🔟 Simpan role ke req (opsional)
    req.projectRole = member.id_dt_project_role;
    return true;
  }
}
