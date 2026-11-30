const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const User = require('../src/models/User');
const { changePassword } = require('../src/controllers/userController');
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

test('first-time setup must actually replace the initial password', async (t) => {
  const user = new User({ name_first: 'Test', name_last: 'Technician', role: 'technician', isFirstLogin: true });
  user.passwordHash = await bcrypt.hash('Woven meadow quartz sailboat9!', 4);
  const save = t.mock.method(user, 'save', async () => user);
  const res = response();
  await changePassword({ authUser: user, body: { newPassword: 'Woven meadow quartz sailboat9!' } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /different/i);
  assert.equal(user.isFirstLogin, true);
  assert.equal(save.mock.callCount(), 0);
});

test('invalid or conflicting contact numbers cannot partly change a technician password', async (t) => {
  const user = new User({ name_first: 'Test', name_last: 'Technician', role: 'technician', isFirstLogin: true });
  user.passwordHash = await bcrypt.hash('Woven meadow quartz sailboat9!', 4);
  const originalHash = user.passwordHash;
  const save = t.mock.method(user, 'save', async () => user);
  const invalid = response();
  await changePassword({ authUser: user, body: { phone: '123', newPassword: 'Planet velvet 7 drift copper#' } }, invalid);
  assert.equal(invalid.statusCode, 400);
  const find = t.mock.method(User, 'findOne', () => ({ select: async () => ({ _id: 'another-user' }) }));
  const conflict = response();
  await changePassword({ authUser: user, body: { phone: '09123456789', newPassword: 'Planet velvet 7 drift copper#' } }, conflict);
  assert.equal(conflict.statusCode, 409);
  assert.equal(user.passwordHash, originalHash);
  assert.equal(user.isFirstLogin, true);
  assert.equal(save.mock.callCount(), 0);
  find.mock.mockImplementation(() => ({ select: async () => null }));
  const corrected = response();
  await changePassword({ authUser: user, body: { phone: '+639123456789', newPassword: 'Planet velvet 7 drift copper#' } }, corrected);
  assert.equal(corrected.statusCode, 200);
  assert.equal(user.phone, '09123456789');
  assert.equal(user.isFirstLogin, false);
  assert.ok(await bcrypt.compare('Planet velvet 7 drift copper#', user.passwordHash));
});

test('technician first password change completes setup while preserving email verification sign-in', async (t) => {
  const user = new User({ name_first: 'Test', name_last: 'Technician', role: 'technician', username: 'tech.cavite.test', isFirstLogin: true });
  user.passwordHash = await bcrypt.hash('cavite.test', 4);
  user.phone = '09123456789';
  t.mock.method(User, 'findOne', () => ({ select: async () => null }));
  t.mock.method(user, 'save', async () => user);
  const res = response();
  await changePassword({ authUser: user, body: { newPassword: 'Planet velvet 7 drift copper#' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(user.isFirstLogin, false);
  assert.ok(user.technicianOnboardedAt);
  assert.ok(await bcrypt.compare('Planet velvet 7 drift copper#', user.passwordHash));
  assert.equal(await bcrypt.compare('cavite.test', user.passwordHash), false);
});

test('rejects a password based on the account username or the proposed alias during setup', async (t) => {
  const user = new User({ name_first: 'Sample', name_last: 'Technician', username: 'tech.branch.fixture', role: 'technician', isFirstLogin: true });
  const save = t.mock.method(user, 'save', async () => user);
  for (const body of [
    { newPassword: 'Tech.Branch.Fixture2026!' },
    { alias: 'Fixture.NewAlias', newPassword: 'Fixture-NewAlias.2026!' },
  ]) {
    const res = response();
    await changePassword({ authUser: user, body }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.fields.newPassword, /username/);
    assert.equal(user.isFirstLogin, true);
  }
  assert.equal(save.mock.callCount(), 0);
});

test('technician profile password change requires current password and persists a valid replacement', async (t) => {
  const user = new User({ name_first: 'Test', name_last: 'Technician', role: 'technician', isFirstLogin: false });
  user.passwordHash = await bcrypt.hash('OldPass123!', 4);
  t.mock.method(user, 'save', async () => user);
  const missing = response();
  await changePassword({ authUser: user, body: { newPassword: 'Planet velvet 7 drift copper#' } }, missing);
  assert.equal(missing.statusCode, 400);
  const wrong = response();
  await changePassword({ authUser: user, body: { currentPassword: 'wrong', newPassword: 'Planet velvet 7 drift copper#' } }, wrong);
  assert.equal(wrong.statusCode, 400);
  const reused = response();
  await changePassword({ authUser: user, body: { currentPassword: 'OldPass123!', newPassword: 'OldPass123!' } }, reused);
  assert.equal(reused.statusCode, 400);
  const valid = response();
  await changePassword({ authUser: user, body: { currentPassword: 'OldPass123!', newPassword: 'Planet velvet 7 drift copper#' } }, valid);
  assert.equal(valid.statusCode, 200);
  assert.equal(user.security.sessionVersion, 1);
  assert.equal(typeof valid.body.token, 'string');
  assert.ok(await bcrypt.compare('Planet velvet 7 drift copper#', user.passwordHash));
  assert.equal(await bcrypt.compare('OldPass123!', user.passwordHash), false);
});

test('administrator password change rejects a wrong current password and rotates the session', async (t) => {
  const user = new User({ name_first: 'Branch', name_last: 'Admin', role: 'admin', isFirstLogin: false });
  user.passwordHash = await bcrypt.hash('OldPass123!', 4);
  const save = t.mock.method(user, 'save', async () => user);
  const wrong = response();
  await changePassword({ authUser: user, body: { currentPassword: 'invalid', newPassword: 'Planet velvet 7 drift copper#' } }, wrong);
  assert.equal(wrong.statusCode, 400);
  assert.equal(save.mock.callCount(), 0);
  const valid = response();
  await changePassword({ authUser: user, body: { currentPassword: 'OldPass123!', newPassword: 'Planet velvet 7 drift copper#' } }, valid);
  assert.equal(valid.statusCode, 200);
  assert.equal(user.security.sessionVersion, 1);
  assert.ok(valid.body.token);
  assert.ok(await bcrypt.compare('Planet velvet 7 drift copper#', user.passwordHash));
});
