'use strict';
const path = require('path');
const http = require('node:http');
const https = require('node:https');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const { config } = require('./config');
const logger = require('./logger');

function probeReturnUrl(target) {
  const url = new URL(target);
  url.pathname = url.pathname.replace(/\/[^/]*$/, '/');
  url.search = '';
  url.hash = '';
  const client = url.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    const request = client.request(url, { method: 'HEAD', timeout: 3000 }, (response) => {
      response.resume();
      resolve({ reachable: response.statusCode < 500, status: response.statusCode });
    });
    request.on('timeout', () => request.destroy(new Error('Probe timeout')));
    request.on('error', (error) => resolve({ reachable: false, error: error.message }));
    request.end();
  });
}

function createApp({ redisClient, sessionStore } = {}) {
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
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'frame-ancestors': ["'none'"],
      },
    },
    hsts: config.isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
  }));

  app.use(express.json({ limit: '20kb' }));
  app.use(express.urlencoded({ extended: false, limit: '4kb' }));

  const ssoReady = Boolean(config.sso.secret && redisClient && sessionStore);
  if (ssoReady) {
    app.use(session({
      name: 'satu_sehat.sid',
      secret: config.sso.sessionSecret,
      store: sessionStore,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        secure: config.isProd,
        sameSite: 'lax',
        maxAge: 30 * 60 * 1000,
      },
    }));
  }

  const requireSsoSession = (req, res, next) => {
    if (!ssoReady) return res.sendStatus(503);
    if (!req.session.user) {
      if (req.accepts('html') && req.method === 'GET' && req.path === '/') {
        return res.redirect(303, '/auth/logout');
      }
      res.set('Location', '/auth/logout');
      return res.status(401).json({
        success: false,
        code: 401,
        message: 'Sesi SSO berakhir atau belum login',
      });
    }
    next();
  };

  const createLimiter = () => rateLimit({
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
  const apiLimiter = createLimiter();
  const uiApiLimiter = createLimiter();
  app.use('/api', apiLimiter);

  // Health check (tanpa auth)
  app.get('/health', (_req, res) => res.json({
    status: 'ok',
    default_env: config.defaultEnv,
    uptime_s: Math.floor(process.uptime()),
    ts: new Date().toISOString(),
  }));

  app.post('/auth/sso', async (req, res, next) => {
    if (!ssoReady) return res.sendStatus(503);
    res.set('Cache-Control', 'no-store');
    const token = req.body && req.body.sso_token;
    if (typeof token !== 'string' || token.length > 4096) return res.sendStatus(401);

    let claims;
    try {
      claims = jwt.verify(token, config.sso.secret, {
        algorithms: ['HS256'],
        issuer: 'billing2',
        audience: 'satu-sehat',
        maxAge: '60s',
      });
    } catch (_err) {
      return res.sendStatus(401);
    }

    if (!claims || typeof claims !== 'object' || Array.isArray(claims)
      || typeof claims.sub !== 'string' || !claims.sub
      || typeof claims.username !== 'string' || !claims.username
      || typeof claims.jti !== 'string' || !claims.jti) {
      return res.sendStatus(401);
    }

    let firstUse;
    try {
      firstUse = await redisClient.set(`sso:${claims.jti}`, '1', { NX: true, EX: 120 });
    } catch (err) {
      return next(err);
    }
    if (firstUse !== 'OK') return res.sendStatus(401);

    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.user = { id: claims.sub, username: claims.username };
      req.session.save((saveErr) => {
        if (saveErr) return next(saveErr);
        res.redirect(303, '/');
      });
    });
  });

  app.get('/auth/logout', (req, res, next) => {
    if (!ssoReady) return res.sendStatus(503);
    res.set('Cache-Control', 'no-store');
    const finishLogout = async () => {
      res.clearCookie('satu_sehat.sid', {
        httpOnly: true,
        secure: config.isProd,
        sameSite: 'lax',
        path: '/',
      });
      const primary = await probeReturnUrl(config.sso.logoutReturnUrl);
      const destination = primary.reachable
        ? config.sso.logoutReturnUrl
        : config.sso.logoutFallbackUrl;
      if (!primary.reachable) {
        logger.warn('logout_primary_unreachable', {
          status: primary.status,
          message: primary.error,
        });
      }
      res.redirect(303, destination);
    };

    if (!req.session || !req.session.user) {
      finishLogout().catch(next);
      return;
    }
    req.session.destroy((err) => {
      if (err) return next(err);
      finishLogout().catch(next);
    });
  });

  const ssrmeRouter = require('./routes/ssrme');
  const kycRouter = require('./routes/kyc');
  const patientsRouter = require('./routes/patients');

  // External API routes (wajib X-API-Key)
  app.use('/api/ssrme', ssrmeRouter);
  app.use('/api/kyc', kycRouter);
  app.use('/api/patients', patientsRouter);

  // Internal UI routes & static assets require SSO; API key stays server-side.
  if (config.enableTestUi) {
    const injectServerApiKey = (req, _res, next) => {
      req.headers['x-api-key'] = config.apiKey;
      next();
    };
    app.use('/ui-api', uiApiLimiter, requireSsoSession, injectServerApiKey);
    app.get('/ui-api/config', (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({
        success: true,
        ssrme_enabled: config.enableSsrme,
        env: config.defaultEnv,
        allow_env_override: config.allowEnvOverride,
      });
    });
    app.use('/ui-api/ssrme', ssrmeRouter);
    app.use('/ui-api/kyc', kycRouter);
    app.use('/ui-api/patients', patientsRouter);

    app.use(requireSsoSession, express.static(path.join(__dirname, '..', 'public'), {
      maxAge: 0,
      etag: true,
      setHeaders(res) {
        res.set('Cache-Control', 'no-store');
      },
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
