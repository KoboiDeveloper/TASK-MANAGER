import { PrismaClient } from '@prisma/client';

const NIK = (process.argv[2] || '00003346').trim().padStart(8, '0');

async function main() {
  const prisma = new PrismaClient();
  try {
    const before = await prisma.dT_USER.findUnique({
      where: { nik: NIK },
      select: {
        nik: true,
        nama: true,
        roleId: true,
        kpiAdmin: true,
        statusActive: true,
      },
    });
    if (!before) {
      throw new Error(`User ${NIK} tidak ditemukan di DT_USER`);
    }

    const headRole = await prisma.dT_ROLE.findUnique({ where: { id: 'HEAD' } });
    if (!headRole) {
      throw new Error(`Role HEAD tidak ditemukan di DT_ROLE`);
    }

    const after = await prisma.dT_USER.update({
      where: { nik: NIK },
      data: {
        roleId: 'HEAD',
        kpiAdmin: true,
      },
      select: {
        nik: true,
        nama: true,
        roleId: true,
        kpiAdmin: true,
        statusActive: true,
      },
    });

    console.log(JSON.stringify({ before, after }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
