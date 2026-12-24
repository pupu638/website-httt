const fs = require('node:fs');
const path = require('node:path');

function configuration() {
  const base = process.env.AGV_PUBLIC_URL;
  const mode = process.env.AGV_RESET_MAIL_MODE || 'resend';
  if (!base) throw new Error('Chưa cấu hình AGV_PUBLIC_URL để gửi liên kết đặt lại mật khẩu.');
  const origin = new URL(base);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)))
    throw new Error('AGV_PUBLIC_URL phải dùng HTTPS (hoặc localhost khi chạy thử).');
  if (mode === 'outbox') {
    if (origin.hostname !== 'localhost' && origin.hostname !== '127.0.0.1')
      throw new Error('Hộp thư thử nghiệm chỉ được dùng với localhost.');
    return { mode, origin };
  }
  if (mode !== 'resend' || !process.env.AGV_RESEND_API_KEY || !process.env.AGV_MAIL_FROM)
    throw new Error('Chưa cấu hình AGV_RESEND_API_KEY và AGV_MAIL_FROM.');
  return { mode, origin };
}

async function sendResetEmail(email, token) {
  const { mode, origin } = configuration();
  const link = new URL(origin.href);
  link.searchParams.set('screen', 'reset');
  link.hash = `token=${encodeURIComponent(token)}`;
  const subject = 'Đặt lại mật khẩu AGV Fleet';
  const text = `Bạn đã yêu cầu đặt lại mật khẩu AGV Fleet.\n\nMở liên kết sau trong vòng 15 phút:\n${link.href}\n\nLiên kết chỉ dùng được một lần. Nếu không yêu cầu, hãy bỏ qua email này.`;
  if (mode === 'outbox') {
    const outbox = process.env.AGV_RESET_MAIL_OUTBOX || path.join(__dirname, '..', '..', 'data', 'accounts', 'reset-outbox.jsonl');
    fs.mkdirSync(path.dirname(outbox), { recursive: true });
    fs.appendFileSync(outbox, `${JSON.stringify({ to: email, subject, text, link: link.href, createdAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    return;
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { Authorization: `Bearer ${process.env.AGV_RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.AGV_MAIL_FROM, to: [email], subject, text })
  });
  if (!response.ok) throw new Error(`Dịch vụ email từ chối yêu cầu (${response.status}).`);
}

module.exports = { configuration, sendResetEmail };
