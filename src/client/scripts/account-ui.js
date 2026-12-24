(() => {
  const token = () => sessionStorage.getItem('agvSessionToken') || '';
  const me = () => { try { return JSON.parse(sessionStorage.getItem('agvSessionUser') || 'null'); } catch { return null; } };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  async function api(url, method = 'GET', body) {
    const response = await fetch(url, { method, headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined });
    const data = await response.json(); if (!response.ok) throw Error(data.error || 'Thao tác không thành công.'); return data;
  }
  const dialog = document.createElement('dialog'); dialog.className = 'account-dialog';
  dialog.innerHTML = `<form method="dialog" id="accountForm"><h2 id="accountTitle">Hồ sơ</h2>
    <label>Họ và tên<input name="fullName" required></label><label>Email<input name="email" type="email" required></label>
    <label>Số điện thoại<input name="phone"></label>
    <label class="admin-field">Vai trò<select name="role"><option value="admin">Quản trị viên</option><option value="member">Nhân viên</option></select></label>
    <label class="admin-field"><input name="active" type="checkbox" checked> Tài khoản đang hoạt động</label>
    <label id="currentPasswordField">Mật khẩu hiện tại<input name="currentPassword" type="password" autocomplete="current-password"></label>
    <label>Mật khẩu mới (ít nhất 8 ký tự, để trống nếu giữ nguyên)<input name="newPassword" type="password" minlength="8" autocomplete="new-password"></label>
    <p id="accountError" role="alert"></p><div class="account-dialog-actions"><button type="button" id="closeAccount" class="button button-outline">Đóng</button>
    <button type="submit" class="button button-primary">Lưu</button></div></form>`;
  document.body.appendChild(dialog);
  const form = dialog.querySelector('form'); let editing = null;
  dialog.querySelector('#closeAccount').addEventListener('click', () => dialog.close());
  const profileButton = document.createElement('button'); profileButton.type = 'button';
  profileButton.className = 'logout-button'; profileButton.textContent = 'Hồ sơ của tôi';
  document.querySelector('.sidebar-bottom .user-menu')?.insertBefore(profileButton, document.querySelector('.sidebar-bottom .user-menu .logout-button'));
  async function openProfile() {
    try { const {account} = await api('/api/me'); editing = { type:'self', account }; fill(account, false); }
    catch (error) { alert(error.message); }
  }
  profileButton.addEventListener('click', openProfile);
  function fill(account, admin) {
    form.reset(); form.elements.fullName.value = account.fullName || '';
    form.elements.email.value = account.email || '';
    form.elements.phone.value = account.phone || '';
    form.elements.role.value = account.role || 'member'; form.elements.active.checked = account.active !== false;
    dialog.querySelectorAll('.admin-field').forEach(element => element.hidden = !admin);
    dialog.querySelector('#currentPasswordField').hidden = admin;
    dialog.querySelector('#accountTitle').textContent = admin ? `Quản lý ${account.username}` : 'Hồ sơ của tôi';
    dialog.querySelector('#accountError').textContent = '';
    dialog.showModal();
  }
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!editing) return;
    const body = { fullName: form.elements.fullName.value.trim(), email: form.elements.email.value.trim(),
      phone: form.elements.phone.value.trim() };
    const password = form.elements.newPassword.value;
    if (editing.type === 'admin') {
      body.role = form.elements.role.value; body.active = form.elements.active.checked;
      if (password) body.password = password;
    } else if (password) { body.newPassword = password; body.currentPassword = form.elements.currentPassword.value; }
    try { await api(editing.type === 'admin' ? `/api/accounts/${encodeURIComponent(editing.account.username)}` : '/api/me',
      editing.type === 'admin' ? 'PATCH' : 'PUT', body);
      dialog.close(); if (editing.type === 'admin') await renderMembers(); else toast('Đã cập nhật hồ sơ.'); }
    catch (error) { dialog.querySelector('#accountError').textContent = error.message; }
  });
  renderMembers = async function () {
    if (me()?.role !== 'admin' || !token()) return;
    document.querySelector('#view-members h1').textContent = 'Quản lý tài khoản';
    document.querySelector('#view-members .page-heading p').textContent = 'Duyệt đăng ký, chỉnh hồ sơ, phân quyền và vô hiệu hóa tài khoản.';
    try {
      const [pending, listed] = await Promise.all([api('/api/members'), api('/api/accounts')]);
      document.querySelector('#pendingCount').textContent = pending.members.length;
      document.querySelector('#memberSummary').textContent = `${pending.members.length} yêu cầu chờ duyệt`;
      document.querySelector('#noMembers').classList.toggle('hidden', pending.members.length > 0);
      document.querySelector('#memberRows').innerHTML = pending.members.map(a => `<tr><td>${esc(a.fullName)}</td><td>${esc(a.username)}</td><td>${esc(a.phone)}</td><td>${esc(a.email)}</td><td><button class="button button-primary button-small approve-member" data-username="${esc(a.username)}">Duyệt</button> <button type="button" class="button button-outline button-small reject-member" data-username="${esc(a.username)}" data-name="${esc(a.fullName)}">Từ chối</button></td></tr>`).join('');
      document.querySelector('#approvedSummary').textContent = `${listed.accounts.length} tài khoản`;
      document.querySelector('#noApproved').classList.toggle('hidden', listed.accounts.length > 0);
      document.querySelector('#approvedRows').innerHTML = listed.accounts.map(a => `<tr><td>${esc(a.fullName)}</td><td><b>${esc(a.username)}</b><small>${a.role === 'admin' ? ' · Quản trị viên' : ' · Nhân viên'}</small></td><td>${esc(a.phone)}</td><td>${esc(a.email)}</td><td><span>${a.active ? 'Hoạt động' : 'Đã vô hiệu hóa'}</span> <button type="button" class="button button-outline button-small account-edit" data-username="${esc(a.username)}">Sửa</button> ${a.username === me()?.username ? '' : `<button type="button" class="button button-outline button-small account-toggle" data-username="${esc(a.username)}" data-active="${a.active}">${a.active ? 'Vô hiệu hóa' : 'Kích hoạt'}</button> <button type="button" class="button button-outline button-small account-delete" data-username="${esc(a.username)}">Xóa</button>`}</td></tr>`).join('');
      window.accountList = listed.accounts;
    } catch (error) { document.querySelector('#approvedSummary').textContent = error.message; }
  };
  const rejectDialog = document.createElement('dialog'); rejectDialog.className = 'account-dialog';
  rejectDialog.innerHTML = `<form id="rejectForm"><h2>Từ chối đơn đăng ký</h2><p id="rejectTarget"></p>
    <label>Lý do (người đăng ký sẽ thấy khi đăng nhập)<textarea name="reason" rows="3" maxlength="300" required></textarea></label>
    <p class="account-form-error" role="alert"></p><div class="account-dialog-actions"><button type="button" class="button button-outline" data-close>Đóng</button>
    <button type="submit" class="button button-primary">Từ chối đơn</button></div></form>`;
  document.body.appendChild(rejectDialog);
  const rejectForm = rejectDialog.querySelector('form'), rejectError = rejectDialog.querySelector('[role="alert"]');
  rejectDialog.querySelector('[data-close]').addEventListener('click', () => rejectDialog.close());
  document.querySelector('#memberRows')?.addEventListener('click', event => {
    const button = event.target.closest('.reject-member'); if (!button) return;
    rejectForm.reset(); rejectError.textContent = ''; rejectForm.dataset.username = button.dataset.username;
    rejectDialog.querySelector('#rejectTarget').textContent = `${button.dataset.name} (${button.dataset.username})`;
    rejectDialog.showModal();
  });
  rejectForm.addEventListener('submit', async event => {
    event.preventDefault(); const submit = rejectForm.querySelector('[type="submit"]');
    submit.disabled = true; rejectError.textContent = '';
    try {
      await api(`/api/members/${encodeURIComponent(rejectForm.dataset.username)}/reject`, 'POST', { reason: rejectForm.elements.reason.value });
      rejectDialog.close(); await renderMembers(); toast(`Đã từ chối đơn của ${rejectForm.dataset.username}.`);
    } catch (error) { rejectError.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  document.querySelector('#approvedRows')?.addEventListener('click', async event => {
    const button = event.target.closest('button[data-username]'); if (!button) return;
    const username = button.dataset.username, account = window.accountList?.find(a => a.username === username);
    if (!account) return;
    if (button.classList.contains('account-edit')) {
      if (account.username === me()?.username) return openProfile();
      editing = { type:'admin', account }; fill(account, true); return;
    }
    const deleting = button.classList.contains('account-delete');
    if (!confirm(`${deleting ? 'Xóa' : account.active ? 'Vô hiệu hóa' : 'Kích hoạt'} tài khoản ${username}?`)) return;
    try { await api(`/api/accounts/${encodeURIComponent(username)}`, deleting ? 'DELETE' : 'PATCH',
      deleting ? undefined : { active: !account.active }); await renderMembers(); }
    catch (error) { alert(error.message); }
  });
})();
