'use strict';
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { config } = require('./config');
const logger = require('./logger');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'frame-src': ["'self'", 'https://*.kemkes.go.id'],
        'script-src': ["'self'"],
        'img-src': ["'self'", 'data:'],
      },
    },
    hsts: config.isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
  }));

  app.use(express.json({ limit: '20kb' }));

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 240,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({
      success: false,
      code: 429,
      message: 'Terlalu banyak request, coba lagi dalam 1 menit',
    }),
  });
  app.use('/api', limiter);

  // Health check (tanpa auth)
  app.get('/health', (_req, res) => res.json({
    status: 'ok',
    default_env: config.defaultEnv,
    uptime_s: Math.floor(process.uptime()),
    ts: new Date().toISOString(),
  }));

  const ssrmeRouter = require('./routes/ssrme');
  const kycRouter = require('./routes/kyc');
  const patientsRouter = require('./routes/patients');

  // External API routes (wajib X-API-Key)
  app.use('/api/ssrme', ssrmeRouter);
  app.use('/api/kyc', kycRouter);
  app.use('/api/patients', patientsRouter);

  // Internal UI routes & static assets (tanpa login, API key otomatis disuntikkan dari .env)
  if (config.enableTestUi) {
    const injectServerApiKey = (req, _res, next) => {
      req.headers['x-api-key'] = config.apiKey;
      next();
    };
    app.use('/ui-api', limiter, injectServerApiKey);
    app.use('/ui-api/ssrme', ssrmeRouter);
    app.use('/ui-api/kyc', kycRouter);
    app.use('/ui-api/patients', patientsRouter);

    app.use(express.static(path.join(__dirname, '..', 'public'), {
      maxAge: '5m',
      etag: true,
    }));
  }

  // 404 handler
  app.use((_req, res) => res.status(404).json({
    success: false, code: 404, message: 'Endpoint tidak ditemukan',
  }));

  // Global error handler
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ success: false, code: 400, message: 'Body JSON tidak valid' });
    }

    const isAbort = err.name === 'AbortError' || err.name === 'TimeoutError';
    const status = isAbort ? 504 : (err.status || 500);

    logger.error('request_failed', {
      path: req.path,
      method: req.method,
      name: err.name,
      message: err.message,
      upstream: err.upstreamStatus,
      stack: config.isProd ? undefined : err.stack,
    });

    let message;
    if (isAbort) message = 'SATUSEHAT tidak merespons dalam batas waktu (timeout)';
    else if (status === 502) message = err.message;
    else if (status < 500 || status === 503) message = err.message || 'Request tidak valid';
    else message = 'Internal server error';

    res.status(status).json({ success: false, code: status, message });
  });

  return app;
}

module.exports = { createApp };
