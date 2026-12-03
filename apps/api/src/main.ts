import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import * as _cookieParser from 'cookie-parser';
const cookieParser = _cookieParser.default || _cookieParser;
import { AllExceptionsFilter } from './filters/all-exceptions.filter';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';

import { Logger, PinoLogger } from 'nestjs-pino';
import { configureTrustProxy } from './config/trust-proxy';
import { getPublicApiUrl } from './config/public-url';
import { validateStoragePublicEndpoint } from './config/storage-endpoint';
import { validateEmailDeliveryConfig } from './config/email-delivery';
import { validateTokenEncryptionKey } from '@agency-os/database';

export const NEST_APP_OPTIONS = {
  bufferLogs: true,
  rawBody: true,
};

export async function configureApp(
  app: INestApplication,
): Promise<INestApplication> {
  const isProduction = process.env.NODE_ENV === 'production';

  // Configure Express Trust Proxy on the underlying Express instance directly:
  // NestFactory's adapter proxy lacks a `has` trap, so `'set' in app` is false.
  const expressInstance =
    typeof app.getHttpAdapter === 'function'
      ? app.getHttpAdapter()?.getInstance?.()
      : undefined;
  if (
    expressInstance &&
    typeof (expressInstance as { set?: unknown }).set === 'function'
  ) {
    configureTrustProxy(
      expressInstance as { set(setting: string, val: unknown): unknown },
      process.env.TRUST_PROXY,
      isProduction,
    );
  }

  app.enableCors({
    origin: process.env.FRONTEND_URL || 'http://localhost:3000',
    credentials: true,
    allowedHeaders: ['Content-Type', 'Accept', 'x-csrf-token'],
  });

  // Security headers with Helmet
  app.use(
    helmet({
      // HSTS must be disabled in development to prevent browsers from forcing HTTPS on localhost,
      // which would break local development for both frontend and backend.
      hsts: isProduction
        ? { maxAge: 31536000, includeSubDomains: true }
        : false,

      // CSP is largely unnecessary for a JSON API, but we keep a permissive default
      // that allows the OAuth 302 redirects to function without interference.
      contentSecurityPolicy: isProduction ? undefined : false,
    }),
  );

  app.setGlobalPrefix('api');
  app.use(cookieParser());
  app.useGlobalFilters(new AllExceptionsFilter(await app.resolve(PinoLogger)));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  return app;
}

export async function createNestApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    NEST_APP_OPTIONS,
  );
  app.useLogger(app.get(Logger));
  await configureApp(app);
  return app;
}

export async function bootstrap() {
  // Fail-fast startup validation for token encryption key
  validateTokenEncryptionKey();

  // Fail-fast startup validation for API_PUBLIC_URL in production
  getPublicApiUrl();

  // Fail-fast startup validation for OBJECT_STORAGE_PUBLIC_ENDPOINT in production
  validateStoragePublicEndpoint();

  // Fail-fast startup validation for RESEND_API_KEY in production
  validateEmailDeliveryConfig();

  const app = await createNestApp();

  const port = process.env.PORT || 3001;
  await app.listen(port);
  console.log(
    `Application is running on port: ${port} (` + (await app.getUrl()) + `)`,
  );
}
if (process.env.NODE_ENV !== 'test') {
  void bootstrap();
}
