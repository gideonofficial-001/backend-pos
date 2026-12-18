import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { DevicesService } from '../devices/devices.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { GeolocationService, LocationCheckResult } from './geolocation.service';
import { LoginDto } from './dto/login.dto';
import { RequestDeviceCodeDto } from './dto/request-device-code.dto';
import { VerifyDeviceCodeDto } from './dto/verify-device-code.dto';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private devicesService: DevicesService,
    private auditLogsService: AuditLogsService,
    private geoService: GeolocationService,
  ) {}

  private buildClientKey(ipAddress: string, userAgent?: string): string {
    return (
      'ip:' +
      createHash('sha256')
        .update(`${ipAddress || 'unknown'}|${userAgent || ''}`)
        .digest('hex')
        .slice(0, 32)
    );
  }

  async checkLockoutStatus(
    deviceFingerprint: string | undefined,
    ipAddress: string,
    userAgent: string,
  ) {
    const now = new Date();
    const clientKey = this.buildClientKey(ipAddress, userAgent);

    const lockWhereOr: any[] = [
      { email: '__ip_lock__', deviceId: clientKey },
    ];
    if (deviceFingerprint) {
      lockWhereOr.push({ deviceId: deviceFingerprint });
    }

    const activeLock = await this.prisma.loginAttempt.findFirst({
      where: {
        lockedUntil: { gt: now },
        OR: lockWhereOr,
      },
      orderBy: { lockedUntil: 'desc' },
    });

    if (activeLock?.lockedUntil) {
      const remainingSeconds = Math.ceil(
        (activeLock.lockedUntil.getTime() - now.getTime()) / 1000,
      );
      const remainingMinutes = Math.max(1, Math.ceil(remainingSeconds / 60));
      return {
        locked: true,
        lockedUntil: activeLock.lockedUntil.toISOString(),
        message: `Sign-in has been temporarily locked after too many failed attempts. Please wait ${remainingMinutes} minute${remainingMinutes > 1 ? 's' : ''} or contact support below.`,
      };
    }

    return { locked: false };
  }

  async login(loginDto: LoginDto, ipAddress: string, userAgent: string) {
    const {
      email,
      password,
      latitude,
      longitude,
      accuracy,
      deviceType,
      deviceFingerprint,
    } = loginDto;

    const normalizedEmail = email.trim().toLowerCase();
    const clientKey = this.buildClientKey(ipAddress, userAgent);
    const deviceId = deviceFingerprint || clientKey;
    const now = new Date();
    const MAX_ATTEMPTS = 7;

    // 0. Check Login Throttling across account, device, and IP+browser (blocks new-tab / email-switch / incognito bypass)
    const activeLock = await this.prisma.loginAttempt.findFirst({
      where: {
        lockedUntil: { gt: now },
        OR: [
          { email: normalizedEmail, deviceId },
          { email: '__device_lock__', deviceId },
          { email: '__ip_lock__', deviceId: clientKey },
          { email: normalizedEmail },
        ],
      },
      orderBy: { lockedUntil: 'desc' },
    });

    if (activeLock?.lockedUntil) {
      const remainingSeconds = Math.ceil(
        (activeLock.lockedUntil.getTime() - now.getTime()) / 1000,
      );
      const remainingMinutes = Math.max(1, Math.ceil(remainingSeconds / 60));
      throw new ForbiddenException({
        message: `Sign-in is locked after ${MAX_ATTEMPTS} failed login attempts. Try again in ${remainingMinutes} minute${remainingMinutes > 1 ? 's' : ''} or contact support.`,
        locked: true,
        lockedUntil: activeLock.lockedUntil.toISOString(),
      });
    }

    const handleFailedAttempt = async (foundUser?: any, reason?: string) => {
      await this.recordFailedLogin(
        foundUser?.id ?? null,
        normalizedEmail,
        ipAddress,
        userAgent,
        latitude,
        longitude,
        reason || 'Authentication failed',
      );

      const keys = [
        { email: normalizedEmail, deviceId },
        { email: '__device_lock__', deviceId },
        { email: '__ip_lock__', deviceId: clientKey },
      ];

      const existingRows = await this.prisma.loginAttempt.findMany({
        where: { OR: keys },
      });

      const nextCounts = keys.map((k) => {
        const row = existingRows.find(
          (r) => r.email === k.email && r.deviceId === k.deviceId,
        );
        const expired = row?.lockedUntil && row.lockedUntil <= now;
        return expired ? 1 : (row?.attemptCount || 0) + 1;
      });

      const highestCount = Math.max(...nextCounts);
      const isLocked = highestCount >= MAX_ATTEMPTS;
      const lockedUntil = isLocked
        ? new Date(now.getTime() + 10 * 60 * 1000)
        : null;

      await Promise.all(
        keys.map((k, idx) =>
          this.prisma.loginAttempt.upsert({
            where: { email_deviceId: k },
            update: {
              attemptCount: nextCounts[idx],
              lockedUntil,
              success: false,
            },
            create: {
              email: k.email,
              deviceId: k.deviceId,
              userId: k.email === normalizedEmail ? (foundUser?.id ?? null) : null,
              attemptCount: nextCounts[idx],
              lockedUntil,
              success: false,
            },
          }),
        ),
      );

      if (isLocked && lockedUntil) {
        throw new ForbiddenException({
          message: `Sign-in has been locked for 10 minutes after ${MAX_ATTEMPTS} failed login attempts. Please contact support.`,
          locked: true,
          lockedUntil: lockedUntil.toISOString(),
        });
      }

      const remaining = Math.max(1, MAX_ATTEMPTS - highestCount);
      throw new UnauthorizedException(
        `Incorrect email or password. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining before lockout.`,
      );
    };

    // 1. Find user (case-insensitive email lookup)
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      include: { branch: true, managedBranch: true },
    });

    if (user && !user.branchId && user.managedBranch?.id) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { branchId: user.managedBranch.id },
      });
      user.branchId = user.managedBranch.id;
    }

    if (!user) {
      await handleFailedAttempt(null, 'User not found');
      throw new UnauthorizedException('Incorrect email or password');
    }

    // 2. Verify password
    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      await this.auditLogsService.create({
        action: 'LOGIN',
        entityType: 'USER',
        description: `Failed login attempt for ${normalizedEmail} — incorrect password`,
        ipAddress,
        userAgent,
      });
      await handleFailedAttempt(user, 'Invalid password');
      throw new UnauthorizedException('Incorrect email or password');
    }

    // Clear failed login attempts upon successful password validation
    await this.prisma.loginAttempt.deleteMany({
      where: {
        OR: [
          { email: normalizedEmail, deviceId },
          { email: '__device_lock__', deviceId },
          { email: '__ip_lock__', deviceId: clientKey },
        ],
      },
    }).catch(() => {});

    // 3. Check account status
    if (user.status === 'SUSPENDED') {
      throw new ForbiddenException(
        'Your account has been suspended. Contact administrator.',
      );
    }
    if (user.status === 'INACTIVE') {
      throw new ForbiddenException(
        'Your account is inactive. Contact administrator.',
      );
    }
    if (user.status !== 'ACTIVE') {
      await this.recordFailedLogin(
        user.id, email, ipAddress, userAgent, latitude, longitude, 'Account inactive',
      );
      throw new ForbiddenException('Account is not active');
    }

    // 4. Device check & registration
    if (user.role === 'SUPER_ADMIN') {
      // Auto-register Super Admin device so it is visible in Device Management
      if (deviceFingerprint) {
        let locationCity: string | undefined;
        let locationRegion: string | undefined;
        let locationCountry: string | undefined;
        let locationIsp: string | undefined;
        let lat = latitude;
        let lng = longitude;
        try {
          const ipLoc = await this.geoService.getIpLocation(ipAddress);
          locationCity    = ipLoc.city;
          locationRegion  = ipLoc.region;
          locationCountry = ipLoc.country;
          locationIsp     = ipLoc.isp;
          if (!lat && ipLoc.latitude) lat = ipLoc.latitude;
          if (!lng && ipLoc.longitude) lng = ipLoc.longitude;
        } catch (_) {}

        const adminDevice = await this.prisma.device.findFirst({
          where: { userId: user.id, fingerprint: deviceFingerprint },
        });

        if (adminDevice) {
          await this.prisma.device.update({
            where: { id: adminDevice.id },
            data: {
              status: 'APPROVED',
              lastUsedAt: new Date(),
              loginIpAddress: ipAddress,
              loginLatitude:  lat ?? undefined,
              loginLongitude: lng ?? undefined,
              loginCity:      locationCity,
              loginRegion:    locationRegion,
              loginCountry:   locationCountry,
              isp:            locationIsp,
            },
          });
        } else {
          await this.prisma.device.create({
            data: {
              userId: user.id,
              fingerprint: deviceFingerprint,
              name: `Super Admin Device (${deviceType || 'Browser'})`,
              status: 'APPROVED',
              approvedById: user.id,
              lastUsedAt: new Date(),
              loginIpAddress: ipAddress,
              loginLatitude:  lat ?? undefined,
              loginLongitude: lng ?? undefined,
              loginCity:      locationCity,
              loginRegion:    locationRegion,
              loginCountry:   locationCountry,
              isp:            locationIsp,
            },
          });
        }
      }
    } else {
      // Guard: fingerprint is marked @IsOptional in DTO but is required for the
      // device-auth flow. Any client that omits it gets a clear 400 error instead
      // of a Prisma crash from querying a @unique field with undefined.
      if (!deviceFingerprint) {
        throw new BadRequestException(
          'Device fingerprint is required. Please log in from the official app.',
        );
      }

      const deviceCheck = await this.devicesService.validateDevice(
        user.id,
        deviceFingerprint,
        { userAgent, deviceType },
      );

      if (!deviceCheck.isAuthorized) {
        // Resolve a human-readable location for the admin approval card.
        // Use browser GPS if provided; fall back to IP lookup either way.
        let locationCity: string | undefined;
        let locationRegion: string | undefined;
        let locationCountry: string | undefined;
        let locationIsp: string | undefined;
        try {
          const ipLoc = await this.geoService.getIpLocation(ipAddress);
          locationCity    = ipLoc.city;
          locationRegion  = ipLoc.region;
          locationCountry = ipLoc.country;
          locationIsp     = ipLoc.isp;
        } catch (_) {
          // Non-blocking — location display is best-effort
        }

        const deviceResult = await this.devicesService.requestAuthorization(
          user.id,
          deviceFingerprint,
          {
            ipAddress,
            userAgent,
            latitude:  latitude  ?? undefined,
            longitude: longitude ?? undefined,
            city:    locationCity,
            region:  locationRegion,
            country: locationCountry,
            isp:     locationIsp,
            forceReverify: Boolean(
              deviceCheck.deviceMismatch || deviceCheck.legacyCollision,
            ),
          },
        );

        return {
          requiresDeviceAuth: true,
          message: 'New device detected. Device authorization required.',
          deviceRequestId: deviceResult.requestId,
        };
      }

      await this.devicesService.updateLastUsed(user.id, deviceFingerprint);
    }

    // 5. Location check
    const location =
      latitude && longitude ? { latitude, longitude, accuracy } : null;
    const locationCheck = await this.geoService.checkLoginLocation(
      user.id,
      user.branchId,
      location,
      ipAddress,
    );

    // 6. Block HIGH-risk logins
    if (!locationCheck.isAllowed && locationCheck.riskLevel === 'HIGH') {
      await this.recordBlockedLogin(
        user.id, email, ipAddress, userAgent, latitude, longitude, locationCheck,
      );
      await this.notifyAdminOfSuspiciousLogin(user, locationCheck, ipAddress);
      throw new ForbiddenException(
        `Login blocked: ${locationCheck.reason}. Please contact your administrator.`,
      );
    }

    // 7. Record login location
    const loginRecord = await this.prisma.loginLocation.create({
      data: {
        userId: user.id,
        latitude: latitude ?? null,
        longitude: longitude ?? null,
        accuracy: accuracy ?? null,
        ipAddress,
        userAgent: userAgent ?? null,
        deviceType: deviceType ?? null,
        isSuspicious: locationCheck.riskLevel !== 'LOW',
        status: 'SUCCESS',
      },
    });

    // 8. Enrich with IP geolocation if browser location not provided
    if (!latitude || !longitude) {
      const ipLocation = await this.geoService.getIpLocation(ipAddress);
      if (ipLocation.latitude) {
        await this.prisma.loginLocation.update({
          where: { id: loginRecord.id },
          data: {
            latitude: ipLocation.latitude,
            longitude: ipLocation.longitude,
            city: ipLocation.city,
            region: ipLocation.region,
            country: ipLocation.country,
          },
        });
      }
    }

    // 9. Update last login
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    // 10. Generate JWT — includes tokenVersion for session invalidation
    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      branchId: user.branchId,
      tokenVersion: user.tokenVersion,
    };
    const access_token = this.jwtService.sign(payload);

    // 11. Audit log
    await this.auditLogsService.create({
      userId: user.id,
      action: 'LOGIN',
      entityType: 'USER',
      description: `User ${email} logged in successfully`,
      ipAddress,
      userAgent,
    });

    const { password: _, ...userWithoutPassword } = user;

    return {
      access_token,
      user: userWithoutPassword,
      // Only included when MEDIUM risk; undefined otherwise (no noise for normal logins)
      locationWarning:
        locationCheck.riskLevel !== 'LOW' ? locationCheck.reason : undefined,
    };
  }

  async requestDeviceCode(
    requestDto: RequestDeviceCodeDto,
    deviceInfo: { ipAddress: string; userAgent: string },
  ) {
    const { email, deviceFingerprint } = requestDto;

    const user = await this.prisma.user.findFirst({
      where: { email: { equals: email.trim().toLowerCase(), mode: 'insensitive' } },
    });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const result = await this.devicesService.requestAuthorization(
      user.id,
      deviceFingerprint,
      deviceInfo,
    );

    return {
      message:
        'Device authorization requested. Please contact admin for approval.',
      requestId: result.requestId,
    };
  }

  async verifyDeviceCode(
    verifyDto: VerifyDeviceCodeDto,
    deviceInfo: { ipAddress: string; userAgent: string },
  ) {
    const { requestId, authorizationCode } = verifyDto;

    const result = await this.devicesService.verifyAuthorizationCode(
      requestId,
      authorizationCode,
    );

    if (!result.valid) {
      throw new BadRequestException('Invalid or expired authorization code');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: result.userId },
      include: { branch: true },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      branchId: user.branchId,
      tokenVersion: user.tokenVersion,
    };
    const access_token = this.jwtService.sign(payload);

    await this.auditLogsService.create({
      userId: user.id,
      action: 'DEVICE_APPROVED',
      entityType: 'DEVICE',
      description: 'New device approved and user logged in',
      ipAddress: deviceInfo.ipAddress,
      userAgent: deviceInfo.userAgent,
    });

    const { password: _, ...userWithoutPassword } = user;

    return { access_token, user: userWithoutPassword };
  }

  async logoutOtherSessions(userId: string, ipAddress: string, userAgent: string) {
    // Bump tokenVersion — all existing tokens with the old version become invalid
    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    });

    // Issue a fresh token with the new version for the current session
    const payload = {
      sub: updatedUser.id,
      email: updatedUser.email,
      role: updatedUser.role,
      branchId: updatedUser.branchId,
      tokenVersion: updatedUser.tokenVersion,
    };
    const access_token = this.jwtService.sign(payload);

    try {
      await this.auditLogsService.create({
        userId,
        action: 'LOGOUT',
        entityType: 'USER',
        entityId: userId,
        description: 'User revoked all other sessions',
        ipAddress,
        userAgent,
      });
    } catch (err: any) {
      this.logger.warn(`Failed to create audit log for logout other sessions: ${err?.message}`);
    }

    return { access_token, message: 'All other sessions have been logged out.' };
  }

  async logout(
    userId: string,
    deviceInfo: { ipAddress: string; userAgent: string },
  ) {
    await this.auditLogsService.create({
      userId,
      action: 'LOGOUT',
      entityType: 'USER',
      description: 'User logged out',
      ipAddress: deviceInfo.ipAddress,
      userAgent: deviceInfo.userAgent,
    });
    return { message: 'Logged out successfully' };
  }

  async validateUser(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      include: { branch: true },
    });
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  private async recordFailedLogin(
    userId: string | null,
    email: string,
    ipAddress: string,
    userAgent: string,
    latitude?: number,
    longitude?: number,
    reason?: string,
  ) {
    if (userId) {
      try {
        await this.prisma.loginLocation.create({
          data: {
            userId,
            latitude: latitude ?? null,
            longitude: longitude ?? null,
            ipAddress,
            userAgent,
            status: 'FAILED',
            blockReason: reason,
          },
        });
      } catch (e) {
        this.logger.warn('Could not record failed login location', e);
      }
    }
    this.logger.warn(
      `Failed login for ${email} from ${ipAddress}: ${reason}`,
    );
  }

  private async recordBlockedLogin(
    userId: string,
    email: string,
    ipAddress: string,
    userAgent: string,
    latitude?: number,
    longitude?: number,
    locationCheck?: LocationCheckResult,
  ) {
    try {
      await this.prisma.loginLocation.create({
        data: {
          userId,
          latitude: latitude ?? null,
          longitude: longitude ?? null,
          ipAddress,
          userAgent,
          isSuspicious: true,
          status: 'BLOCKED',
          blockReason: locationCheck?.reason,
        },
      });
    } catch (e) {
      this.logger.warn('Could not record blocked login location', e);
    }
    this.logger.warn(
      `Blocked login for ${email} from ${ipAddress}: ${locationCheck?.reason}`,
    );
  }

  private async notifyAdminOfSuspiciousLogin(
    user: any,
    locationCheck: LocationCheckResult,
    ipAddress: string,
  ) {
    try {
      await this.prisma.notification.create({
        data: {
          type: 'SYSTEM',
          title: 'Suspicious Login Attempt Blocked',
          message: `${user.firstName} ${user.lastName} (${user.email}) was blocked from logging in. Reason: ${locationCheck.reason}. IP: ${ipAddress}`,
          userId: null, // global — picked up by admin dashboard
          entityId: user.id,
          entityType: 'USER',
        },
      });
    } catch (e) {
      this.logger.warn('Could not create suspicious login notification', e);
    }
  }

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        branch: { select: { id: true, name: true, code: true, address: true, phone: true } },
        managedBranch: { select: { id: true, name: true, code: true } },
      },
    });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    if (!user.branchId && user.managedBranch?.id) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { branchId: user.managedBranch.id },
      });
      user.branchId = user.managedBranch.id;
    }
    const { password: _, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }
}
