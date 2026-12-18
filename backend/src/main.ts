import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const configService = app.get(ConfigService);
  const isProd =
    configService.get('NODE_ENV') === 'production' ||
    Boolean(configService.get('RENDER'));

  // Trust reverse-proxy headers (Render / Vercel) and remove framework fingerprint header
  const httpAdapter = app.getHttpAdapter().getInstance();
  if (httpAdapter?.set) httpAdapter.set('trust proxy', 1);
  if (httpAdapter?.disable) httpAdapter.disable('x-powered-by');

  // Security headers middleware
  app.use((_req: any, res: any, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=()');
    next();
  });

  // Allowed origins — support comma-separated FRONTEND_URL; localhost only in non-prod
  const rawFrontendUrl = configService.get<string>('FRONTEND_URL') || '';
  const configuredOrigins = rawFrontendUrl
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const allowedOrigins = [
    ...configuredOrigins,
    ...(isProd ? [] : ['http://localhost:5173', 'http://localhost:4173']),
  ];

  app.enableCors({
    origin: (origin, callback) => {
      // Allow server-to-server requests & proxy requests with no Origin header
      if (!origin) return callback(null, true);
      const normalizedOrigin = origin.replace(/\/+$/, '');
      if (allowedOrigins.includes(normalizedOrigin)) return callback(null, true);
      callback(new Error(`CORS: origin "${origin}" is not allowed`));
    },
    credentials: true,
  });

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // Global prefix
  app.setGlobalPrefix('api');

  // Swagger API Documentation — disabled in production to prevent public endpoint enumeration
  const enableSwagger = !isProd || configService.get('ENABLE_SWAGGER') === 'true';
  if (enableSwagger) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Njugush POS API')
      .setDescription('Njugush Enterprises POS & Inventory Management System API')
      .setVersion('1.0.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = configService.get('PORT') || 3000;
  await app.listen(port);

  console.log(`========================================`);
  console.log(`  Njugush POS Backend v1.0.0`);
  console.log(`  Running on port ${port}`);
  console.log(`  Allowed origins: ${allowedOrigins.join(', ') || 'none'}`);
  if (enableSwagger) {
    console.log(`  API Docs: http://localhost:${port}/api/docs`);
  }
  console.log(`========================================`);
}

bootstrap();
