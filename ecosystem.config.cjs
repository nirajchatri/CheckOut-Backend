const path = require('path');

const instances = Math.max(1, Number(process.env.API_INSTANCES || 1) || 1);

module.exports = {
  apps: [
    {
      name: 'checkout-api',
      cwd: __dirname,
      script: path.join(__dirname, 'index.js'),
      interpreter: 'node',
      node_args: '--import tsx',
      instances,
      exec_mode: instances > 1 ? 'cluster' : 'fork',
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
