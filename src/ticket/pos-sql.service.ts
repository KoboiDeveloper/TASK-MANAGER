import { Injectable, OnModuleDestroy } from '@nestjs/common';
import sql, { type ISqlType } from 'mssql';

type PosConfig = {
  server: string;
  port: number;
  user: string;
  password: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
};

function sqlTls(params: Record<string, string>): Pick<PosConfig, 'encrypt' | 'trustServerCertificate'> {
  const encrypt = (params.encrypt || '').trim().toUpperCase();
  if (encrypt === 'DANGER_PLAINTEXT' || encrypt === 'FALSE') {
    return { encrypt: false, trustServerCertificate: true };
  }
  return {
    encrypt: true,
    trustServerCertificate: (params.trustservercertificate || '').trim().toLowerCase() === 'true',
  };
}

function parseDatabaseUrl(raw: string): PosConfig {
  const body = raw.replace(/^sqlserver:\/\//i, '');
  const semi = body.indexOf(';');
  const hostPort = semi === -1 ? body : body.slice(0, semi);
  const rest = semi === -1 ? '' : body.slice(semi + 1);
  const colon = hostPort.lastIndexOf(':');
  const server = colon === -1 ? hostPort : hostPort.slice(0, colon);
  const port = colon === -1 ? 1433 : Number(hostPort.slice(colon + 1));
  const params: Record<string, string> = {};
  for (const part of rest.split(';')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    params[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1);
  }
  if (!server || !params.user || params.password === undefined) {
    throw new Error('DATABASE_URL tidak lengkap untuk koneksi POS_SERVER');
  }
  return {
    server,
    port: Number.isFinite(port) ? port : 1433,
    user: params.user,
    password: params.password,
    ...sqlTls(params),
  };
}

export type ProcInput = {
  name: string;
  type: ISqlType;
  value: string | number | boolean | null;
};

@Injectable()
export class PosSqlService implements OnModuleDestroy {
  private pool: sql.ConnectionPool | null = null;

  async onModuleDestroy() {
    await this.pool?.close();
    this.pool = null;
  }

  async procedure(name: string, inputs: ProcInput[]): Promise<Record<string, unknown>[][]> {
    const pool = await this.getPool();
    const request = pool.request();
    for (const input of inputs) {
      request.input(input.name, input.type, input.value);
    }
    const result = await request.execute(name);
    const sets = result.recordsets;
    if (Array.isArray(sets)) return sets as Record<string, unknown>[][];
    return Object.values(sets) as Record<string, unknown>[][];
  }

  async getStoreStatuses(
    storeIds: string[],
  ): Promise<Map<string, { isOnline: boolean; appVersion: string | null }>> {
    const unique = Array.from(new Set(storeIds.map((s) => s.trim()).filter(Boolean)));
    const map = new Map<string, { isOnline: boolean; appVersion: string | null }>();
    if (unique.length === 0) return map;
    const pool = await this.getPool();
    const request = pool.request();
    const placeholders = unique.map((id, i) => {
      request.input(`s${i}`, sql.VarChar(20), id);
      return `@s${i}`;
    });
    const result = await request.query(`
      SELECT
        LTRIM(RTRIM(Store_ID)) AS Store_ID,
        MAX(CASE WHEN Last_Heartbeat >= DATEADD(MINUTE, -5, GETDATE()) THEN 1 ELSE 0 END) AS Is_Online,
        MAX(App_Version) AS App_Version
      FROM dbo.DT_POS_CLIENT WITH (NOLOCK)
      WHERE Is_Active = 1
        AND Lifecycle_Status = 'ACTIVE'
        AND Store_ID IN (${placeholders.join(', ')})
      GROUP BY LTRIM(RTRIM(Store_ID))
    `);
    for (const row of result.recordset as Record<string, unknown>[]) {
      const storeId = String(row.Store_ID ?? '').trim();
      if (!storeId) continue;
      map.set(storeId, {
        isOnline: row.Is_Online === 1 || row.Is_Online === true,
        appVersion: row.App_Version ? String(row.App_Version).trim() : null,
      });
    }
    return map;
  }

  async getCorrectionStatuses(
    ticketNos: string[],
  ): Promise<Map<string, { status: string; error: string | null }>> {
    const unique = Array.from(new Set(ticketNos.map((s) => s.trim()).filter(Boolean)));
    const map = new Map<string, { status: string; error: string | null }>();
    if (unique.length === 0) return map;
    const pool = await this.getPool();
    const request = pool.request();
    const placeholders = unique.map((id, i) => {
      request.input(`t${i}`, sql.VarChar(50), id);
      return `@t${i}`;
    });
    const result = await request.query(`
      SELECT
        LTRIM(RTRIM(Ticket_No)) AS Ticket_No,
        LTRIM(RTRIM([Status])) AS [Status],
        Last_Error
      FROM dbo.TR_TRX_CORRECTION_QUEUE WITH (NOLOCK)
      WHERE Ticket_No IN (${placeholders.join(', ')})
    `);
    for (const row of result.recordset as Record<string, unknown>[]) {
      const ticketNo = String(row.Ticket_No ?? '').trim();
      if (!ticketNo) continue;
      map.set(ticketNo, {
        status: String(row.Status ?? '').trim(),
        error: row.Last_Error ? String(row.Last_Error).trim() : null,
      });
    }
    return map;
  }

  async requeueCorrection(input: {
    ticketNo: string;
    storeId: string;
    billCode: string;
    oldTipeBayar: string;
    newTipeBayar: string;
    oldOrderOnline: string | null;
    newOrderOnline: string | null;
    oldCod: string | null;
    newCod: string | null;
    trxDate: Date | null;
    targetClientId: string;
    approvedBy: string;
  }): Promise<{ correctionId: string; status: string; targetClientId: string } | null> {
    const pool = await this.getPool();
    const req = pool.request();
    req.input('Ticket_No', sql.VarChar(50), input.ticketNo);
    req.input('Store_ID', sql.VarChar(20), input.storeId);
    req.input('ID_TR_SALES_HEADER', sql.VarChar(32), input.billCode);
    req.input('Old_Tipe_Bayar', sql.VarChar(50), input.oldTipeBayar);
    req.input('New_Tipe_Bayar', sql.VarChar(50), input.newTipeBayar);
    req.input('Old_Order_Online', sql.VarChar(1), input.oldOrderOnline);
    req.input('New_Order_Online', sql.VarChar(1), input.newOrderOnline);
    req.input('Old_COD', sql.VarChar(1), input.oldCod);
    req.input('New_COD', sql.VarChar(1), input.newCod);
    req.input('Trx_Date', sql.Date(), input.trxDate);
    req.input('Target_Client_ID', sql.VarChar(20), input.targetClientId);
    req.input('Approved_By', sql.VarChar(50), input.approvedBy);

    const result = await req.query(`
      UPDATE dbo.TR_TRX_CORRECTION_QUEUE
      SET Store_ID = @Store_ID,
          ID_TR_SALES_HEADER = @ID_TR_SALES_HEADER,
          Old_Tipe_Bayar = @Old_Tipe_Bayar,
          New_Tipe_Bayar = @New_Tipe_Bayar,
          Old_Order_Online = @Old_Order_Online,
          New_Order_Online = @New_Order_Online,
          Old_COD = @Old_COD,
          New_COD = @New_COD,
          Trx_Date = @Trx_Date,
          Target_Client_ID = @Target_Client_ID,
          [Status] = 'PENDING',
          Server_Sync_Mode = NULL,
          Reclosing_Executed_At = NULL,
          Applied_Client_Guid = NULL,
          Applied_Client_ID = NULL,
          Approved_By = @Approved_By,
          Last_Error = NULL,
          Created_At = GETDATE(),
          Local_Applied_At = NULL,
          Server_Synced_At = NULL,
          Completed_At = NULL
      OUTPUT INSERTED.Correction_ID, INSERTED.[Status], INSERTED.Target_Client_ID
      WHERE Ticket_No = @Ticket_No
        AND UPPER([Status]) NOT IN ('PENDING', 'COMPLETED', 'COMPLETED_SERVER_ONLY')
    `);
    const row = result.recordset?.[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      correctionId: String(row.Correction_ID ?? '').trim(),
      status: String(row.Status ?? 'PENDING').trim(),
      targetClientId: String(row.Target_Client_ID ?? input.targetClientId).trim(),
    };
  }

  private async getPool(): Promise<sql.ConnectionPool> {
    if (this.pool?.connected) return this.pool;
    const raw = process.env.DATABASE_URL;
    if (!raw) throw new Error('DATABASE_URL kosong');
    const parsed = parseDatabaseUrl(raw);
    const pool = new sql.ConnectionPool({
      server: parsed.server,
      port: parsed.port,
      user: parsed.user,
      password: parsed.password,
      database: 'POS_SERVER',
      options: {
        encrypt: parsed.encrypt,
        trustServerCertificate: parsed.trustServerCertificate,
      },
      pool: { max: 5, min: 0, idleTimeoutMillis: 30_000 },
    });
    this.pool = await pool.connect();
    return this.pool;
  }
}
