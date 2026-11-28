module.exports = {
  apps: [
    {
      name: 'mio-api',
      cwd: __dirname + '/..',
      script: 'src/server.js',
      node_args: '--env-file=.env',
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '400M',
      kill_timeout: 30_000,
      time: true,
      env: { NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '3001' },
    },
  ],
};
