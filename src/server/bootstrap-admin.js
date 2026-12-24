const crypto = require('node:crypto');

function bootstrapAdmin(env = process.env) {
  const username = String(env.AGV_BOOTSTRAP_ADMIN_USERNAME || '').trim();
  const password = env.AGV_BOOTSTRAP_ADMIN_PASSWORD || '';
  if (env.NODE_ENV === 'production' || username || password) {
    if (!username || password.length < 12) {
      throw new Error('Cần cấu hình AGV_BOOTSTRAP_ADMIN_USERNAME và AGV_BOOTSTRAP_ADMIN_PASSWORD (ít nhất 12 ký tự) để khởi tạo admin.');
    }
    return { fullName: 'Administrator', username, password };
  }
  // Bản chạy local: không có mật khẩu mặc định trong mã nguồn.
  const demo = env.AGV_DEMO_ADMIN_PASSWORD || crypto.randomBytes(6).toString('hex');
  if (!env.AGV_DEMO_ADMIN_PASSWORD) console.log(`Tài khoản admin mới: phuong / ${demo} (chỉ hiện một lần, hãy ghi lại).`);
  return { fullName: 'Phuong Admin', username: 'phuong', password: demo };
}

module.exports = { bootstrapAdmin };
