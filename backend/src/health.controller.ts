import { Controller, Get, Header } from '@nestjs/common';
import { PrismaService } from './prisma/prisma.service';
import { SkipRateLimit } from './common/guards/rate-limit.guard';

@Controller('health')
export class HealthController {
  constructor(private prisma: PrismaService) {}

  @Get('ping')
  @SkipRateLimit()
  @Header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  @Header('Pragma', 'no-cache')
  ping() {
    return {
      ok: true,
      timestamp: new Date().toISOString(),
    };
  }

  @Get()
  @Header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  async check() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return {
        status: 'ok',
        timestamp: new Date().toISOString(),
        database: 'connected',
        service: 'njugush-pos-backend',
        version: '1.0.0',
      };
    } catch {
      return {
        status: 'error',
        timestamp: new Date().toISOString(),
        database: 'disconnected',
      };
    }
  }
}