import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import sql from 'mssql';
import { PrismaService } from '../prisma/prisma.service';
import { PosSqlService } from './pos-sql.service';
import { toPosPaymentCode } from './pos-payment-code';
import { CreateCorrectionDto } from './dto/request/requestCorrection.dto';

type PcStatus = 'ONLINE' | 'OFFLINE' | 'NOT_FOUND_ALL_CLIENTS';

function flag(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function yn(value: boolean | undefined): string | null {
  if (value === undefined) return null;
  return value ? '1' : '0';
}

@Injectable()
export class TicketCorrectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pos: PosSqlService,
  ) {}

  async precheck(ticketNo: string) {
    const ticket = await this.requireTicket(ticketNo);
    const sets = await this.pos.procedure('dbo.SP_TICKET_VALIDATE_TRX', [
      { name: 'Store_ID', type: sql.VarChar(20), value: ticket.idStore },
      { name: 'Bill_Code', type: sql.VarChar(32), value: ticket.billCode ?? '' },
    ]);
    const header = sets[0]?.[0] ?? {};
    const payments = (sets[1] ?? []).map((row) => ({
      id: text(row.ID_TR_SALES_PAYMENT_DETAIL),
      tipeBayar: text(row.TIPE_BAYAR),
      bayar: row.BAYAR ?? null,
    }));
    const clients = (sets[2] ?? []).map((row) => ({
      clientId: text(row.Client_ID),
      machineName: text(row.Machine_Name) || null,
      role: text(row.Client_Role) || null,
      isOnline: flag(row.Is_Online_Recent),
    }));
    const pcStatus = this.pcStatus(clients);
    return {
      foundOnServer: flag(header.Found_On_Server),
      matchCount: Number(header.Match_Count ?? 0),
      billCode: text(header.Bill_Code) || ticket.billCode,
      orderOnline: text(header.Order_Online) === '1',
      cod: text(header.COD) === '1',
      paymentRowCount: Number(header.Payment_Row_Count ?? 0),
      clientId: text(header.Client_ID) || null,
      pcStatus,
      payments,
      clients,
    };
  }

  async status(ticketNo: string) {
    const sets = await this.pos.procedure('dbo.SP_TICKET_GET_CORRECTION_STATUS', [
      { name: 'Ticket_No', type: sql.VarChar(50), value: ticketNo.trim() },
    ]);
    const row = sets[0]?.[0];
    const logs = (sets[1] ?? []).map((log) => ({
      id: text(log.Log_ID),
      clientId: text(log.Client_ID) || null,
      execStatus: text(log.Exec_Status),
      error: text(log.Error_Msg) || null,
      executedAt: iso(log.Executed_At),
    }));
    if (!row) return { correction: null, logs };
    return {
      correction: {
        id: text(row.Correction_ID),
        ticketNo: text(row.Ticket_No),
        billCode: text(row.Bill_Code),
        oldTipeBayar: text(row.Old_Tipe_Bayar),
        newTipeBayar: text(row.New_Tipe_Bayar),
        status: text(row.Status),
        targetClientId: text(row.Target_Client_ID) || null,
        lastError: text(row.Last_Error) || null,
        createdAt: iso(row.Created_At),
        completedAt: iso(row.Completed_At),
      },
      logs,
    };
  }

  async create(dto: CreateCorrectionDto, approvedBy: string) {
    const ticket = await this.requireTicket(dto.ticketNo);
    const oldPay = toPosPaymentCode(dto.oldTipeBayar);
    const newPay = toPosPaymentCode(dto.newTipeBayar);
    if (!ticket.billCode?.trim()) {
      throw new BadRequestException('Tiket belum punya bill code.');
    }
    if (!oldPay) {
      throw new BadRequestException('Tipe bayar lama wajib diisi.');
    }
    const sets = await this.pos.procedure('dbo.SP_TICKET_CREATE_CORRECTION', [
      { name: 'Ticket_No', type: sql.VarChar(50), value: ticket.id },
      { name: 'Store_ID', type: sql.VarChar(20), value: ticket.idStore },
      { name: 'Bill_Code', type: sql.VarChar(32), value: ticket.billCode.trim() },
      { name: 'Old_Tipe_Bayar', type: sql.VarChar(50), value: oldPay },
      { name: 'New_Tipe_Bayar', type: sql.VarChar(50), value: newPay },
      { name: 'Approved_By', type: sql.VarChar(50), value: approvedBy.trim() },
      { name: 'ID_TR_SALES_PAYMENT_DETAIL', type: sql.VarChar(32), value: null },
      { name: 'New_Order_Online', type: sql.VarChar(1), value: yn(dto.orderOnline) },
      { name: 'New_COD', type: sql.VarChar(1), value: yn(dto.cod) },
      {
        name: 'Target_Client_ID',
        type: sql.VarChar(20),
        value: dto.targetClientId?.trim() || null,
      },
      { name: 'Notes', type: sql.VarChar(300), value: null },
    ]);
    return this.readAction(sets[0]?.[0], 'SP koreksi tidak mengembalikan hasil.');
  }

  async cancel(ticketNo: string, cancelledBy: string, reason?: string) {
    const sets = await this.pos.procedure('dbo.SP_TICKET_CANCEL_CORRECTION', [
      { name: 'Ticket_No', type: sql.VarChar(50), value: ticketNo.trim() },
      { name: 'Cancelled_By', type: sql.VarChar(50), value: cancelledBy.trim() },
      { name: 'Reason', type: sql.VarChar(300), value: reason?.trim() || null },
    ]);
    return this.readAction(sets[0]?.[0], 'SP batal koreksi tidak mengembalikan hasil.');
  }

  async forceServerOnly(ticketNo: string, executedBy: string) {
    const sets = await this.pos.procedure('dbo.SP_TICKET_FORCE_SERVER_ONLY', [
      { name: 'Ticket_No', type: sql.VarChar(50), value: ticketNo.trim() },
      { name: 'Executed_By', type: sql.VarChar(50), value: executedBy.trim() },
      { name: 'Run_Reclosing_Finance', type: sql.Bit(), value: true },
    ]);
    return this.readAction(sets[0]?.[0], 'SP force server only tidak mengembalikan hasil.');
  }

  private async requireTicket(ticketNo: string) {
    const id = ticketNo.trim();
    const ticket = await this.prisma.dT_TICKET.findUnique({
      where: { id },
      select: { id: true, idStore: true, billCode: true, fromPayment: true },
    });
    if (!ticket) throw new NotFoundException('Tiket tidak ditemukan');
    return ticket;
  }

  private readAction(row: Record<string, unknown> | undefined, emptyMessage: string) {
    if (!row) throw new BadRequestException(emptyMessage);
    const success = flag(row.Success);
    const message = text(row.Message) || emptyMessage;
    if (!success) throw new BadRequestException(message);
    return {
      success: true,
      message,
      errorCode: text(row.Error_Code) || null,
      correctionId: text(row.Correction_ID) || null,
      status: text(row.Status) || null,
      targetClientId: text(row.Target_Client_ID) || null,
    };
  }

  private pcStatus(clients: { isOnline: boolean }[]): PcStatus {
    if (clients.length === 0) return 'NOT_FOUND_ALL_CLIENTS';
    if (clients.some((client) => client.isOnline)) return 'ONLINE';
    return 'OFFLINE';
  }
}
