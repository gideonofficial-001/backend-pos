import { IsOptional, IsString } from 'class-validator';

export class LockoutCheckDto {
  @IsOptional()
  @IsString()
  deviceFingerprint?: string;
}
