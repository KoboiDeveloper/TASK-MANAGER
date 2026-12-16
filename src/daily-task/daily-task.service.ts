import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { profileImageUrl } from '../utils/profile-image';

export type HrisDepartment = {
  id: string;
  name: string;
};

export type HrisEmployee = {
  nik: string;
  name: string;
  position: string;
  photo: string | null;
};

@Injectable()
export class DailyTaskService {
  constructor(private readonly prisma: PrismaService) {}

  async departments(): Promise<HrisDepartment[]> {
    const rows = await this.prisma.$queryRaw<HrisDepartment[]>`
      WITH latest AS (
        SELECT
          tj.PegawaiIDLng,
          tj.DepartemenIDLng,
          ROW_NUMBER() OVER (
            PARTITION BY tj.PegawaiIDLng
            ORDER BY tj.PegawaiJabatanIDLng DESC
          ) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      )
      SELECT
        LTRIM(RTRIM(CONVERT(varchar(30), d.DepartemenIDLng))) AS id,
        LTRIM(RTRIM(d.DepartemenStr)) AS name
      FROM hris.dbo.tbldepartemen d
      WHERE d.DepartemenStr IS NOT NULL
        AND LTRIM(RTRIM(d.DepartemenStr)) <> ''
        AND EXISTS (
          SELECT 1
          FROM latest l
          INNER JOIN hris.dbo.tblpegawai t1 ON t1.PegawaiIDLng = l.PegawaiIDLng
          WHERE l.rn = 1
            AND l.DepartemenIDLng = d.DepartemenIDLng
            AND ISNULL(t1.PegawaiNonAktifInt, 0) = 0
            AND t1.NomorIndukStr IS NOT NULL
            AND t1.NamaLengkapStr IS NOT NULL
        )
      ORDER BY d.DepartemenStr ASC
    `;
    return rows
      .map((row) => ({ ...row, id: row.id?.trim() ?? '' }))
      .filter((row) => row.id);
  }

  async employees(departmentId: string): Promise<HrisEmployee[]> {
    if (!/^\d+$/.test(departmentId)) return [];
    const rows = await this.prisma.$queryRaw<
      { nik: string; name: string; position: string; photoKey: string | null }[]
    >`
      WITH latest AS (
        SELECT
          tj.PegawaiIDLng,
          tj.DepartemenIDLng,
          tj.PangkatIDLng,
          ROW_NUMBER() OVER (
            PARTITION BY tj.PegawaiIDLng
            ORDER BY tj.PegawaiJabatanIDLng DESC
          ) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      )
      SELECT
        t1.NomorIndukStr AS nik,
        t1.NamaLengkapStr AS name,
        ISNULL(LTRIM(RTRIM(pk.PangkatStr)), '') AS position,
        ss.photoKey AS photoKey
      FROM hris.dbo.tblpegawai t1
      INNER JOIN latest l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      LEFT JOIN hris.dbo.tblpangkat pk ON pk.PangkatIDLng = l.PangkatIDLng
      OUTER APPLY (
        SELECT TOP 1 LTRIM(RTRIM(ph.Photo)) AS photoKey
        FROM hris.dbo.WEB_SELF_SERVICE_PHOTO_PEGAWAI ph
        WHERE LTRIM(RTRIM(ph.NIK)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT
          AND LTRIM(RTRIM(ISNULL(ph.Photo, ''))) <> ''
      ) ss
      WHERE LTRIM(RTRIM(CONVERT(varchar(30), l.DepartemenIDLng))) = ${departmentId.trim()}
        AND ISNULL(t1.PegawaiNonAktifInt, 0) = 0
        AND t1.NomorIndukStr IS NOT NULL
        AND t1.NamaLengkapStr IS NOT NULL
      ORDER BY
        CASE
          WHEN UPPER(LTRIM(RTRIM(pk.PangkatStr))) IN ('DIREKTUR', 'MANAGER SENIOR', 'MANAGER') THEN 0
          WHEN UPPER(LTRIM(RTRIM(pk.PangkatStr))) LIKE 'MANAGER ASS%' THEN 1
          ELSE 2
        END,
        CASE UPPER(LTRIM(RTRIM(pk.PangkatStr)))
          WHEN 'DIREKTUR' THEN 0
          WHEN 'MANAGER SENIOR' THEN 1
          WHEN 'MANAGER' THEN 2
          ELSE 3
        END,
        t1.NamaLengkapStr ASC
    `;
    return rows.map((row) => ({
      nik: row.nik,
      name: row.name,
      position: row.position,
      photo: profileImageUrl(row.photoKey),
    }));
  }

  /** Search active HRIS employees by NIK or name (for evaluator assignment picker). */
  async searchEmployees(query: string): Promise<HrisEmployee[]> {
    const q = (query || '').trim();
    if (q.length < 2) return [];
    const like = `%${q.replace(/[%_\[\]]/g, '')}%`;
    const rows = await this.prisma.$queryRaw<
      { nik: string; name: string; position: string; photoKey: string | null }[]
    >`
      WITH latest AS (
        SELECT
          tj.PegawaiIDLng,
          tj.PangkatIDLng,
          ROW_NUMBER() OVER (
            PARTITION BY tj.PegawaiIDLng
            ORDER BY tj.PegawaiJabatanIDLng DESC
          ) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      )
      SELECT TOP 20
        LTRIM(RTRIM(t1.NomorIndukStr)) AS nik,
        LTRIM(RTRIM(t1.NamaLengkapStr)) AS name,
        ISNULL(LTRIM(RTRIM(pk.PangkatStr)), '') AS position,
        ss.photoKey AS photoKey
      FROM hris.dbo.tblpegawai t1
      INNER JOIN latest l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      LEFT JOIN hris.dbo.tblpangkat pk ON pk.PangkatIDLng = l.PangkatIDLng
      OUTER APPLY (
        SELECT TOP 1 LTRIM(RTRIM(ph.Photo)) AS photoKey
        FROM hris.dbo.WEB_SELF_SERVICE_PHOTO_PEGAWAI ph
        WHERE LTRIM(RTRIM(ph.NIK)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT
          AND LTRIM(RTRIM(ISNULL(ph.Photo, ''))) <> ''
      ) ss
      WHERE ISNULL(t1.PegawaiNonAktifInt, 0) = 0
        AND t1.NomorIndukStr IS NOT NULL
        AND t1.NamaLengkapStr IS NOT NULL
        AND (
          LTRIM(RTRIM(t1.NomorIndukStr)) LIKE ${like}
          OR t1.NamaLengkapStr LIKE ${like}
        )
      ORDER BY
        CASE WHEN LTRIM(RTRIM(t1.NomorIndukStr)) = ${q} THEN 0 ELSE 1 END,
        t1.NamaLengkapStr ASC
    `;
    return rows.map((row) => ({
      nik: row.nik?.trim() ?? '',
      name: row.name?.trim() ?? '',
      position: row.position ?? '',
      photo: profileImageUrl(row.photoKey),
    })).filter((row) => /^\d{8}$/.test(row.nik));
  }

  async employeesByNiks(niks: string[]): Promise<HrisEmployee[]> {
    const clean = [...new Set(niks.map((n) => n.trim()).filter((n) => /^\d{8}$/.test(n)))];
    if (clean.length === 0) return [];
    const rows = await this.prisma.$queryRaw<
      { nik: string; name: string; position: string; photoKey: string | null }[]
    >`
      WITH latest AS (
        SELECT
          tj.PegawaiIDLng,
          tj.PangkatIDLng,
          ROW_NUMBER() OVER (
            PARTITION BY tj.PegawaiIDLng
            ORDER BY tj.PegawaiJabatanIDLng DESC
          ) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      )
      SELECT
        LTRIM(RTRIM(t1.NomorIndukStr)) AS nik,
        LTRIM(RTRIM(t1.NamaLengkapStr)) AS name,
        ISNULL(LTRIM(RTRIM(pk.PangkatStr)), '') AS position,
        ss.photoKey AS photoKey
      FROM hris.dbo.tblpegawai t1
      INNER JOIN latest l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      LEFT JOIN hris.dbo.tblpangkat pk ON pk.PangkatIDLng = l.PangkatIDLng
      OUTER APPLY (
        SELECT TOP 1 LTRIM(RTRIM(ph.Photo)) AS photoKey
        FROM hris.dbo.WEB_SELF_SERVICE_PHOTO_PEGAWAI ph
        WHERE LTRIM(RTRIM(ph.NIK)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT
          AND LTRIM(RTRIM(ISNULL(ph.Photo, ''))) <> ''
      ) ss
      WHERE LTRIM(RTRIM(t1.NomorIndukStr)) IN (${Prisma.join(clean)})
    `;
    return rows.map((row) => ({
      nik: row.nik?.trim() ?? '',
      name: row.name?.trim() ?? '',
      position: row.position ?? '',
      photo: profileImageUrl(row.photoKey),
    }));
  }
}
