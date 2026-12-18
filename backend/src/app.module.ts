import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { RateLimitGuard } from './common/guards/rate-limit.guard';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { BranchesModule } from './branches/branches.module';
import { ProductsModule } from './products/products.module';
import { InventoryModule } from './inventory/inventory.module';
import { SalesModule } from './sales/sales.module';
import { InvoicesModule } from './invoices/invoices.module';
import { ReturnsModule } from './returns/returns.module';
import { ExpensesModule } from './expenses/expenses.module';
import { TransfersModule } from './transfers/transfers.module';
import { AuditLogsModule } from './audit-logs/audit-logs.module';
import { ReportsModule } from './reports/reports.module';
import { NotificationsModule } from './notifications/notifications.module';
import { DevicesModule } from './devices/devices.module';
import { CustomersModule } from './customers/customers.module';
import { SettingsModule } from './settings/settings.module';
import { ActivityFeedModule } from './activity-feed/activity-feed.module';
import { HealthController } from './health.controller';
import { MpesaModule } from './mpesa/mpesa.module';
import { ClosingStockModule } from './closing-stock/closing-stock.module';
import { BranchClosingsModule } from './branch-closings/branch-closings.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    UsersModule,
    BranchesModule,
    ProductsModule,
    InventoryModule,
    SalesModule,
    InvoicesModule,
    ReturnsModule,
    ExpensesModule,
    TransfersModule,
    AuditLogsModule,
    ReportsModule,
    NotificationsModule,
    DevicesModule,
    CustomersModule,
    SettingsModule,
    ActivityFeedModule,
    MpesaModule,
    ClosingStockModule,
    BranchClosingsModule,
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: RateLimitGuard,
    },
  ],
})
export class AppModule {}
