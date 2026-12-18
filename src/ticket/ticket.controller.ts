import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
  Query,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
  Request,
  Req,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { TicketService } from './ticket.service';
import { CreateTicketDto } from './dto/request/requestCreateTicket.dto';

import { CommonResponse } from '../common/commonResponse';
import { handleException } from '../utils/handleException';
import { AuthGuard } from '../security/authGuard';
import { RolesGuard } from '../security/roles.guard';
import { Roles } from '../security/roles.decorator';
import { DT_USER } from '@prisma/client';
import { RequestRepairTransactionDto } from './dto/request/requestTicketCommand';
import { CancelCorrectionDto, CreateCorrectionDto, TicketNoDto } from './dto/request/requestCorrection.dto';
import { TicketCorrectionService } from './ticket-correction.service';
import multer from 'multer';
import { UserTicketSummaryDto } from './dto/response/responseTIcket.dto';

function ticketPageLimit(raw?: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 50;
  return Math.min(Math.floor(n), 100);
}

@Controller('api/tickets')
export class TicketController {
  private readonly logger = new Logger(TicketService.name);
  constructor(
    private readonly ticketService: TicketService,
    private readonly correctionService: TicketCorrectionService,
  ) {}

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Get()
  async getTickets(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('search') search?: string,
    @Query('ticketId') ticketId?: string,
    @Query('idStore') idStore?: string,
    @Query('storeId') storeId?: string,
    @Query('handlerNik') handlerNik?: string,
    @Query('handler') handler?: string,
    @Query('status') status?: string,
  ) {
    try {
      if (
        limit !== undefined ||
        offset !== undefined ||
        search !== undefined ||
        ticketId !== undefined ||
        idStore !== undefined ||
        storeId !== undefined ||
        handlerNik !== undefined ||
        handler !== undefined ||
        status !== undefined
      ) {
        const limitNum = ticketPageLimit(limit);
        const offsetNum = Math.max(Number(offset) || 0, 0);
        const targetHandler = handlerNik || handler;
        const targetStore = idStore || storeId;
        const data = await this.ticketService.getTicketsPaginated(
          limitNum,
          offsetNum,
          targetHandler,
          search,
          status,
          ticketId,
          targetStore,
        );
        return new CommonResponse('Ticket List', HttpStatus.OK, data);
      }
      const data = await this.ticketService.getTickets();
      return new CommonResponse('Ticket List', HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Get('/summary')
  async getTicketsSummaryByNik() {
    try {
      const data: UserTicketSummaryDto[] = await this.ticketService.getSummaryByUser();
      return new CommonResponse('Summary List By User', HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Get('correction/precheck')
  async precheckCorrection(@Query('ticketNo') ticketNo?: string) {
    try {
      if (!ticketNo?.trim()) throw new BadRequestException('ticketNo wajib');
      const data = await this.correctionService.precheck(ticketNo);
      return new CommonResponse('Precheck koreksi', HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Get('correction/status')
  async correctionStatus(@Query('ticketNo') ticketNo?: string) {
    try {
      if (!ticketNo?.trim()) throw new BadRequestException('ticketNo wajib');
      const data = await this.correctionService.status(ticketNo);
      return new CommonResponse('Status koreksi', HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('correction')
  async createCorrection(@Body() body: CreateCorrectionDto, @Req() request: Request) {
    const user = request['user'] as DT_USER;
    try {
      const data = await this.correctionService.create(body, user.nik);
      return new CommonResponse(data.message, HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('correction/cancel')
  async cancelCorrection(@Body() body: CancelCorrectionDto, @Req() request: Request) {
    const user = request['user'] as DT_USER;
    try {
      const data = await this.correctionService.cancel(body.ticketNo, user.nik, body.reason);
      return new CommonResponse(data.message, HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('correction/force')
  async forceCorrection(@Body() body: TicketNoDto, @Req() request: Request) {
    const user = request['user'] as DT_USER;
    try {
      const data = await this.correctionService.forceServerOnly(body.ticketNo, user.nik);
      return new CommonResponse(data.message, HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Get('/:nik')
  async getTicketByUser(
    @Param('nik') nik: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('search') search?: string,
    @Query('ticketId') ticketId?: string,
    @Query('idStore') idStore?: string,
    @Query('storeId') storeId?: string,
    @Query('status') status?: string,
    @Query('handlerNik') handlerNik?: string,
    @Query('handler') handler?: string,
  ) {
    try {
      if (
        limit !== undefined ||
        offset !== undefined ||
        search !== undefined ||
        ticketId !== undefined ||
        idStore !== undefined ||
        storeId !== undefined ||
        status !== undefined ||
        handlerNik !== undefined ||
        handler !== undefined
      ) {
        const limitNum = ticketPageLimit(limit);
        const offsetNum = Math.max(Number(offset) || 0, 0);
        const targetHandler = nik || handlerNik || handler;
        const targetStore = idStore || storeId;
        const data = await this.ticketService.getTicketsPaginated(
          limitNum,
          offsetNum,
          targetHandler,
          search,
          status,
          ticketId,
          targetStore,
        );
        return new CommonResponse('Ticket List', HttpStatus.OK, data);
      }
      const data = await this.ticketService.getTicketByNik(nik);
      return new CommonResponse('Ticket List', HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @Post()
  @UseInterceptors(FilesInterceptor('files', 20, { storage: multer.memoryStorage() }))
  async createTicket(
    @Body() body: CreateTicketDto,
    @UploadedFiles() addFiles?: Express.Multer.File[],
  ) {
    try {
      const res = await this.ticketService.createTicket(body, addFiles);
      return new CommonResponse('Ticket Created', HttpStatus.CREATED, res);
    } catch (e) {
      return handleException(e);
    }
  }

  @Get('stores/:idStore')
  async getByStores(@Param('idStore') idStore: string) {
    try {
      const data = await this.ticketService.getTicketByStoreId(idStore);
      return new CommonResponse('Ticket by Store', HttpStatus.OK, data);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('complete')
  async compliteTicket(@Body() body: { ticketId: string }, @Req() request: Request) {
    const user = request['user'] as DT_USER;
    const { nik } = user;
    try {
      const res: string = await this.ticketService.completeTicket(body.ticketId, nik);
      return new CommonResponse('Ticket Complited', HttpStatus.OK, res);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('pending')
  async pendingTicket(@Body() body: { ticketId: string; reason: string }) {
    try {
      const res: string = await this.ticketService.pendingTicket(body.ticketId, body.reason);
      return new CommonResponse('Ticket status Pending Successfully ', HttpStatus.OK, res);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('cancel')
  async cancelTicket(@Body() body: { ticketId: string; reason: string }) {
    try {
      const res: string = await this.ticketService.cancelTicket(body.ticketId, body.reason);
      return new CommonResponse('Ticket Cancelled Successfully', HttpStatus.OK, res);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('repair-transaction')
  async repairTransaction(@Body() data: RequestRepairTransactionDto, @Req() request: Request) {
    const user = request['user'] as DT_USER;
    const { nik } = user;
    try {
      data.payload.senderNik = nik.toString();
      const res: string = await this.ticketService.repairtPayment(data);
      return new CommonResponse('Transaction has been Repaired', HttpStatus.OK, res);
    } catch (e) {
      return handleException(e);
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles('SUPER', 'ADMIN')
  @Post('reassign-ticket')
  async reassaignTicket(@Body() body: { ticketId: string; nik: string }) {
    try {
      const res: string = await this.ticketService.reassignTicket(body.ticketId, body.nik);
      return new CommonResponse('Ticket Reassigned', HttpStatus.OK, res);
    } catch (e) {
      return handleException(e);
    }
  }
}
