import { PrismaClient } from '@prisma/client';
import { encodePassword } from '../utils/bcrypt';

const NIK = (process.argv[2] || '').trim().padStart(8, '0');
const PASSWORD = process.argv[3] || '';

async function main() {
  if (!NIK || NIK === '00000000' || !PASSWORD) {
    throw new Error('Usage: ts-node src/scripts/set-user-password.ts <nik> <password>');
  }

  const prisma = new PrismaClient();
  try {
    const before = await prisma.dT_USER.findUnique({
      where: { nik: NIK },
      select: { nik: true, nama: true, roleId: true, kpiAdmin: true },
    });
    if (!before) {
      throw new Error(`User ${NIK} tidak ditemukan di DT_USER`);
    }

    const after = await prisma.dT_USER.update({
      where: { nik: NIK },
      data: {
        password: encodePassword(PASSWORD),
        mustChangePassword: false,
      },
      select: { nik: true, nama: true, roleId: true, kpiAdmin: true },
    });

    console.log(JSON.stringify({ ok: true, user: after }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
