const path = require('node:path');
const fs = require('node:fs');

// Storage and website access remain local in both mail modes.
const realMail = process.argv.includes('--email');
if (realMail) {
  const filename = path.join(__dirname, '..', '.env.local-mail');
  if (fs.existsSync(filename)) process.loadEnvFile(filename);
}
const port = process.env.PORT || '4173';
Object.assign(process.env, {
  NODE_ENV: 'development',
  AGV_STORAGE: 'local',
  SUPABASE_URL: '',
  SUPABASE_SECRET_KEY: '',
  AGV_HOST: '127.0.0.1',
  AGV_PUBLIC_URL: `http://127.0.0.1:${port}`,
  AGV_RESET_MAIL_MODE: realMail ? 'resend' : 'outbox',
  AGV_RESET_MAIL_OUTBOX: process.env.AGV_RESET_MAIL_OUTBOX ||
    path.join(__dirname, '..', 'data', 'accounts', 'reset-outbox.jsonl')
});
if (realMail) {
  process.env.AGV_MAIL_FROM ||= 'AGV Fleet <onboarding@resend.dev>';
  try { require('../src/server/reset-mail').configuration(); }
  catch {
    console.error('Chưa đủ cấu hình email thật. Điền AGV_RESEND_API_KEY trong .env.local-mail rồi chạy lại npm run start:local:email.');
    process.exitCode = 1;
    return;
  }
  console.log('Website và dữ liệu chạy local; liên kết đặt lại được gửi qua Resend tới email của tài khoản.');
} else {
  console.log('Chế độ local: email đặt lại mật khẩu được lưu trên máy. Đọc bằng npm run mail:local.');
}
require('../src/server/start');
