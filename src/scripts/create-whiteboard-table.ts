import { PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();
  try {
    await prisma.$executeRawUnsafe(`
      IF OBJECT_ID(N'dbo.DT_WHITEBOARD', N'U') IS NULL
      BEGIN
        CREATE TABLE dbo.DT_WHITEBOARD (
          viewId UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_DT_WHITEBOARD PRIMARY KEY,
          projectId UNIQUEIDENTIFIER NOT NULL,
          objects NVARCHAR(MAX) NOT NULL CONSTRAINT DF_DT_WHITEBOARD_objects DEFAULT N'[]',
          version INT NOT NULL CONSTRAINT DF_DT_WHITEBOARD_version DEFAULT 1,
          updatedBy CHAR(8) NULL,
          updatedAt DATETIME2 NOT NULL CONSTRAINT DF_DT_WHITEBOARD_updatedAt DEFAULT SYSUTCDATETIME(),
          CONSTRAINT FK_DT_WHITEBOARD_view FOREIGN KEY (viewId) REFERENCES dbo.DT_VIEWS(id) ON DELETE CASCADE,
          CONSTRAINT FK_DT_WHITEBOARD_project FOREIGN KEY (projectId) REFERENCES dbo.DT_PROJECT(id)
        );
        CREATE INDEX IX_DT_WHITEBOARD_projectId ON dbo.DT_WHITEBOARD(projectId);
      END
    `);
    console.log('DT_WHITEBOARD ready');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
