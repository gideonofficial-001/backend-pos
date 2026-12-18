import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationStatus, UserRole } from '@prisma/client';

// Transfer notification types — only branch managers involved in a transfer see these
const TRANSFER_TYPES = [
  'TRANSFER_REQUEST',
  'TRANSFER_SENT',
  'TRANSFER_RESPONSE',
  'TRANSFER_CANCELLED',
  'TRANSFER_APPROVED',  // legacy
  'TRANSFER_REJECTED',  // legacy
] as const;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private prisma: PrismaService) {}

  // ── Create (existing, unchanged) ─────────────────────────────────────────

  async create(data: {
    type: string;
    title: string;
    message: string;
    userId?: string;
    entityId?: string;
    entityType?: string;
  }) {
    try {
      return await this.prisma.notification.create({
        data: {
          type: data.type as any,
          title: data.title,
          message: data.message,
          userId: data.userId,
          entityId: data.entityId,
          entityType: data.entityType,
          status: NotificationStatus.UNREAD,
        },
      });
    } catch (error: any) {
      // Log with full stack so the error is traceable in Render logs,
      // but return null so a notification failure never crashes the caller's flow.
      this.logger.error(
        `Failed to create notification (type=${data.type}, userId=${data.userId}): ${error.message}`,
        error.stack,
      );
      return null;
    }
  }

  // ── Role-aware notification fetch ─────────────────────────────────────────

  async getNotifications(userId: string, userRole: UserRole) {
    const where = this.buildWhere(userId, userRole);

    return this.prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  // ── findAll (kept for backwards compat with older controllers) ────────────

  async findAll(userId: string) {
    return this.prisma.notification.findMany({
      where: { userId }, // 🚀 STRICTLY SCOPED
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  // ── Unread count (role-aware) ─────────────────────────────────────────────

  async getUnreadCount(userId: string, userRole?: UserRole) {
    const base = this.buildWhere(userId, userRole);
    const where = { ...base, status: NotificationStatus.UNREAD };

    const count = await this.prisma.notification.count({ where });
    return { count };
  }

  // ── Mark as read ──────────────────────────────────────────────────────────

  async markAsRead(id: string, userId: string) {
    // 🚀 STRICTLY SCOPED to the exact user
    return this.prisma.notification.updateMany({
      where: {
        id,
        userId: userId,
      },
      data: { status: NotificationStatus.READ, readAt: new Date() },
    });
  }

  async markAllAsRead(userId: string) {
    // 🚀 STRICTLY SCOPED to the exact user
    return this.prisma.notification.updateMany({
      where: {
        userId: userId,
        status: NotificationStatus.UNREAD,
      },
      data: { status: NotificationStatus.READ, readAt: new Date() },
    });
  }

  // ── Pending approvals (scoped by branch for branch managers) ───────────────

  async getPendingApprovals(userId?: string, userRole?: UserRole) {
    // Scope approvals based on branch assignment and role:
    // - Branch managers only count items for their branch (and do not count admin device approvals or global approvals in `total`).
    // - Overall Managers see pending returns + expenses (devices & transfers are excluded from Notifications Pending Approvals).
    // - Super Admins see pending returns + devices + expenses in Notifications Pending Approvals (transfers are shown on Transfers page).
    let effectiveRole = userRole;
    let transferWhere: any = { status: 'PENDING' };
    let returnWhere: any = { status: 'PENDING' };
    let expenseWhere: any = { status: 'PENDING' };

    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { branchId: true, role: true },
      });
      if (user) {
        effectiveRole = user.role;
      }
      if (user?.branchId) {
        const isGlobalAdmin =
          (user.role === UserRole.SUPER_ADMIN || user.role === UserRole.OVERALL_MANAGER) &&
          !user.branchId;

        if (!isGlobalAdmin) {
          transferWhere = {
            status: 'PENDING',
            OR: [
              { fromBranchId: user.branchId },
              { toBranchId: user.branchId },
            ],
          };
          returnWhere = {
            status: 'PENDING',
            branchId: user.branchId,
          };
          expenseWhere = {
            status: 'PENDING',
            branchId: user.branchId,
          };
        }
      }
    }

    const isSuperAdmin = effectiveRole === UserRole.SUPER_ADMIN;
    const isOverallManager = effectiveRole === UserRole.OVERALL_MANAGER;

    const [pendingReturns, pendingDevices, pendingTransfers, pendingExpenses] =
      await Promise.all([
        this.prisma.return.count({ where: returnWhere }),
        isSuperAdmin
          ? this.prisma.device.count({ where: { status: 'PENDING' } })
          : Promise.resolve(0),
        isOverallManager
          ? Promise.resolve(0)
          : this.prisma.transfer.count({ where: transferWhere }),
        this.prisma.expense.count({ where: expenseWhere }),
      ]);

    // `total` strictly matches what is rendered in Notifications > Pending Approvals
    const total = isSuperAdmin
      ? pendingReturns + pendingDevices + pendingExpenses
      : isOverallManager
      ? pendingReturns + pendingExpenses
      : 0;

    return {
      pendingReturns,
      pendingDevices,
      pendingTransfers,
      pendingExpenses,
      total,
    };
  }

  // ── Delete ───────────────────────────────────────────────────────────────────

  async delete(id: string, userId: string) {
    // 🚀 STRICTLY SCOPED to the exact user
    return this.prisma.notification.deleteMany({
      where: {
        id,
        userId: userId, 
      },
    });
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private buildWhere(userId: string, userRole?: UserRole) {
    const isAdmin =
      userRole === UserRole.SUPER_ADMIN ||
      userRole === UserRole.OVERALL_MANAGER;

    if (isAdmin) {
      // Admins see their own notifications but NOT transfer noise
      return {
        AND: [
          { userId: userId }, // 🚀 STRICTLY SCOPED
          {
            NOT: {
              type: { in: TRANSFER_TYPES as any },
            },
          },
        ],
      };
    }

    // Branch managers see only their own notifications strictly
    return {
      userId: userId, // 🚀 STRICTLY SCOPED
    };
  }
}
