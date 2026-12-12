'use strict';
const { config, validate } = require('./config');
const logger = require('./logger');
const { createApp } = require('./app');

const errors = validate();
if (errors.length) {
  errors.forEach((e) => logger.error('config_invalid', { detail: e }));
  process.exit(1);
}

createApp().listen(config.port, () => {
  logger.info('server_started', {
    port: config.port,
    default_env: config.defaultEnv,
    env_override: config.allowEnvOverride,
    test_ui: config.enableTestUi,
  });
  if (config.defaultEnv === 'production') {
    logger.warn('PRODUCTION mode aktif - data pasien nyata!');
  }
});
