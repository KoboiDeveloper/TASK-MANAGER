import { Module } from '@nestjs/common';
import { UserService } from './user.service';
import { UserController } from './user.controller';
import { RoleModule } from '../role/role.module';
import { StorageModule } from '../storage/storage.module';
import { MailModule } from '../utils/mail/mail.module';
import { AuthGuard } from '../security/authGuard';
import { RolesGuard } from '../security/roles.guard';
import { OwnerGuard } from '../security/own-guard';

@Module({
  imports: [RoleModule, StorageModule, MailModule],
  controllers: [UserController],
  providers: [UserService, AuthGuard, RolesGuard, OwnerGuard],
  exports: [UserService],
})
export class UserModule {}
