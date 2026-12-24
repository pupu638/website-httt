const fs = require('node:fs');
const path = require('node:path');

const outbox = process.env.AGV_RESET_MAIL_OUTBOX || path.join(__dirname, '..', 'data', 'accounts', 'reset-outbox.jsonl');
const email = (process.argv[2] || '').trim().toLowerCase();
if (!fs.existsSync(outbox)) {
  console.log('Chưa có email thử nghiệm. Hãy gửi yêu cầu Quên mật khẩu trên website trước.');
} else {
  const messages = fs.readFileSync(outbox, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  const latest = messages.filter(mail => !email || mail.to.toLowerCase() === email).at(-1);
  if (!latest) console.log('Không tìm thấy email thử nghiệm phù hợp.');
  else {
    console.log(`Đến: ${latest.to}\nTiêu đề: ${latest.subject}\n${latest.createdAt ? `Thời điểm: ${latest.createdAt}\n` : ''}\n${latest.text}`);
  }
}
