const path = require('path');

module.exports = {
  apps: [
    {
      name: 'checkout-api',
      cwd: __dirname,
      script: path.join(__dirname, 'index.js'),
      interpreter: 'node',
      node_args: '--import tsx',
      instances: 1,
      exec_mode: 'fork',
      treekill: true,
      kill_timeout: 8000,
      listen_timeout: 15000,
      min_uptime: '8s',
      max_restarts: 20,
      exp_backoff_restart_delay: 200,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
