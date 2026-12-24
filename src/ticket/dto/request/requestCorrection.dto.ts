import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CreateCorrectionDto {
  @IsString()
  @IsNotEmpty()
  ticketNo: string;

  @IsOptional()
  @IsString()
  billCode?: string;

  @IsString()
  @IsNotEmpty()
  oldTipeBayar: string;

  @IsString()
  @IsNotEmpty()
  newTipeBayar: string;

  @IsOptional()
  @IsBoolean()
  orderOnline?: boolean;

  @IsOptional()
  @IsBoolean()
  cod?: boolean;

  @IsOptional()
  @IsString()
  targetClientId?: string;
}

export class TicketNoDto {
  @IsString()
  @IsNotEmpty()
  ticketNo: string;
}

export class CancelCorrectionDto extends TicketNoDto {
  @IsOptional()
  @IsString()
  reason?: string;
}
