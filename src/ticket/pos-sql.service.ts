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
