import { Controller, Get, Post, Body, Headers, Ip, UseGuards, Req } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RequestDeviceCodeDto } from './dto/request-device-code.dto';
import { VerifyDeviceCodeDto } from './dto/verify-device-code.dto';
import { LockoutCheckDto } from './dto/lockout-check.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { GetUser } from './decorators/get-user.decorator';
import { RateLimit } from '../common/guards/rate-limit.guard';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('login')
  @RateLimit({
    max: 12,
    windowMs: 15 * 60 * 1000,
    keyPrefix: 'auth_login',
    message: 'Too many sign-in attempts from your network. Please wait or contact support.',
  })
  @ApiOperation({ summary: 'Login with email and password' })
  async login(
    @Body() loginDto: LoginDto,
    @Ip() ipAddress: string,
    @Headers('user-agent') userAgent: string,
    @Req() req: Request,
  ) {
    // Honour X-Forwarded-For when behind a proxy/load-balancer
    const realIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      ipAddress;
    return this.authService.login(loginDto, realIp, userAgent);
  }

  @Post('lockout-status')
  @RateLimit({
    max: 30,
    windowMs: 60 * 1000,
    keyPrefix: 'auth_lockout_status',
  })
  @ApiOperation({ summary: 'Check if device or IP is currently locked out from login' })
  async checkLockoutStatus(
    @Body() dto: LockoutCheckDto,
    @Ip() ipAddress: string,
    @Headers('user-agent') userAgent: string,
    @Req() req: Request,
  ) {
    const realIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      ipAddress;
    return this.authService.checkLockoutStatus(dto.deviceFingerprint, realIp, userAgent);
  }

  @Post('device/request')
  @RateLimit({
    max: 5,
    windowMs: 15 * 60 * 1000,
    keyPrefix: 'auth_device_request',
  })
  @ApiOperation({ summary: 'Request device authorization code' })
  async requestDeviceCode(
    @Body() requestDto: RequestDeviceCodeDto,
    @Ip() ip: string,
    @Req() req: any,
  ) {
    const realIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      ip ||
      req.ip ||
      'unknown';
    return this.authService.requestDeviceCode(requestDto, {
      ipAddress: realIp,
      userAgent: req.headers['user-agent'] || 'unknown',
    });
  }

  @Post('device/verify')
  @RateLimit({
    max: 5,
    windowMs: 15 * 60 * 1000,
    keyPrefix: 'auth_device_verify',
    keyByBodyField: 'requestId',
    message: 'Too many OTP verification attempts. Please wait 15 minutes or request a new code.',
  })
  @ApiOperation({ summary: 'Verify device authorization code' })
  async verifyDeviceCode(
    @Body() verifyDto: VerifyDeviceCodeDto,
    @Ip() ip: string,
    @Req() req: any,
  ) {
    const realIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      ip ||
      req.ip ||
      'unknown';
    return this.authService.verifyDeviceCode(verifyDto, {
      ipAddress: realIp,
      userAgent: req.headers['user-agent'] || 'unknown',
    });
  }

  @Post('logout-other-sessions')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout all other active sessions' })
  async logoutOtherSessions(
    @GetUser('userId') userId: string,
    @Ip() ipAddress: string,
    @Req() req: any,
  ) {
    const realIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      ipAddress ||
      req.ip ||
      'unknown';
    const userAgent = (req.headers && req.headers['user-agent']) || 'unknown';
    return this.authService.logoutOtherSessions(userId, realIp, userAgent);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user profile and branch status' })
  async getProfile(@GetUser('userId') userId: string) {
    return this.authService.getProfile(userId);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout user' })
  async logout(
    @GetUser('userId') userId: string,
    @Ip() ip: string,
    @Req() req: any,
  ) {
    return this.authService.logout(userId, {
      ipAddress: ip || req.ip || 'unknown',
      userAgent: req.headers['user-agent'] || 'unknown',
    });
  }
}
