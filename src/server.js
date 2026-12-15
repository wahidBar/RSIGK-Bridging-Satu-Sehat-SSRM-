'use strict';
const { config, validate } = require('./config');
const logger = require('./logger');
const { createApp } = require('./app');

const errors = validate();
if (errors.length) {
  errors.forEach((e) => logger.error('config_invalid', { detail: e }));
  process.exit(1);
}

async function start() {
  let redisClient;
  let sessionStore;
  if (config.sso.secret) {
    const { createClient } = require('redis');
    const RedisStore = require('connect-redis').default;
    redisClient = createClient({ url: config.sso.redisUrl });
    redisClient.on('error', (err) => logger.error('redis_error', { message: err.message }));
    await redisClient.connect();
    sessionStore = new RedisStore({ client: redisClient, prefix: 'satu-sehat:session:' });
  }

  const server = createApp({ redisClient, sessionStore }).listen(config.port, () => {
    logger.info('server_started', {
      port: config.port,
      default_env: config.defaultEnv,
      env_override: config.allowEnvOverride,
      test_ui: config.enableTestUi,
      sso: Boolean(config.sso.secret),
    });
    if (config.defaultEnv === 'production') {
      logger.warn('PRODUCTION mode aktif - data pasien nyata!');
    }
  });
  const close = async () => {
    server.close();
    if (redisClient) await redisClient.quit();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

start().catch((err) => {
  logger.error('server_start_failed', { message: err.message });
  process.exitCode = 1;
});
