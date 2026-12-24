const persistence = require('./cloud-persistence');

persistence.initialize().then(() => {
  require('./server');
}).catch(error => {
  console.error('Không khởi động được AGV Fleet:', error.message);
  process.exitCode = 1;
});
