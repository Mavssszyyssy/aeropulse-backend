const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const env = require('../src/config/env');
const User = require('../src/models/User');
const OtpRequest = require('../src/models/OtpRequest');
const BranchCoverage = require('../src/models/BranchCoverage');
const { clearBranchCoverageCache } = require('../src/services/branchCoverageService');
const auth = require('../src/controllers/authController');
const { accountRegistrationDevice } = require('../src/domain/accountRegistrationDevice');
const { hashVerificationCode } = require('../src/services/emailVerificationService');
const { LEGAL_VERSION, validateRegistrationConsent } = require('../src/domain/registrationConsent');
const agreed = { version: LEGAL_VERSION, app: true, service: true, warranty: true, privacy: true };
const response = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; return this; } });
const body = legalConsent => ({ name_first: 'QA', name_last: 'Customer', email: 'legal@gmail.com', password: 'PlanetVelvet7DriftCopper#', legalConsent, registrationVerificationToken: jwt.sign({ purpose: 'registration_verification', email: 'legal@gmail.com' }, env.jwtSecret) });
test('current, explicit consent is required; missing, stale and truthy strings fail', () => {
  assert.equal(validateRegistrationConsent(agreed), '');
  for (const value of [undefined, {}, {...agreed, version:'old'}, ...['app','service','warranty','privacy'].flatMap(key => [ {...agreed,[key]:false}, {...agreed,[key]:'true'} ])]) assert.ok(validateRegistrationConsent(value));
});
test('verified email does not bypass legal acceptance or create an account', async t => {
  const create = t.mock.method(User, 'create', async () => { throw new Error('Must not create'); });
  const res=response(); await auth.register({body:body(undefined)},res);
  assert.equal(res.statusCode,400); assert.match(res.body.message,/Terms/); assert.equal(create.mock.callCount(),0);
});
test('registration persists server-stamped acceptance, ignoring forged timestamps', async t => {
  let saved;
  t.mock.method(User, 'create', async data => { saved=new User(data); await saved.validate(); return saved; });
  t.mock.method(OtpRequest, 'deleteMany', async () => ({}));
  const start=Date.now();const res=response();
  await auth.register({body:body({...agreed,acceptedAt:'1999-01-01'})},res);
  assert.equal(res.statusCode,200); assert.equal(res.body.success,true);
  assert.equal(saved.legalConsent.version,LEGAL_VERSION); assert.ok(saved.legalConsent.acceptedAt.getTime()>=start);
  assert.equal(saved.role,'customer');
  assert.equal(new User({}).legalConsent,undefined); // No invented acceptance for older accounts.
});

test("registration classifies browsers and existing native clients without storing user-agent strings", () => {
  const variants = [
    ["Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/128.0 Safari/537.36 Edg/128.0", { platform: "desktop_web", browser: "edge" }],
    ["Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/128.0 Mobile Safari/537.36", { platform: "mobile_web", browser: "chrome" }],
    ["Mozilla/5.0 (iPad) AppleWebKit/605.1 Version/17.5 Mobile/15E148 Safari/604.1", { platform: "tablet_web", browser: "safari" }],
    ["Mozilla/5.0 (iPhone) AppleWebKit/605.1 CriOS/128.0 Mobile/15E148 Safari/604.1", { platform: "mobile_web", browser: "chrome" }],
    ["Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 SamsungBrowser/26.0 Chrome/128.0 Mobile Safari/537.36", { platform: "mobile_web", browser: "samsung_internet" }],
    ["okhttp/4.9.2", { platform: "android_app" }],
    ["ColdAir/1 CFNetwork/1490 Darwin/23.0", { platform: "ios_app" }],
    ["custom-client/1.0", undefined],
  ];
  for (const [userAgent, expected] of variants) {
    assert.deepEqual(accountRegistrationDevice({ platform: "staff_created" }, { "user-agent": userAgent }), expected);
  }
  assert.deepEqual(accountRegistrationDevice(undefined, {
    "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"Android"',
  }), { platform: "tablet_web" });
});

test("a customer keeps their original registration device after verifying sign-in on a different device", async (t) => {
  let registered;
  t.mock.method(User, "create", async (data) => {
    registered = new User(data);
    await registered.validate();
    return registered;
  });
  t.mock.method(OtpRequest, "deleteMany", async () => ({}));
  const created = response();
  await auth.register({
    body: { ...body(agreed), registrationAppPlatform: "ios", registrationDevice: { platform: "staff_created" } },
    headers: { "user-agent": "generic native client" },
  }, created);
  assert.equal(created.statusCode, 200);
  assert.deepEqual(registered.registrationDevice.toObject(), { platform: "ios_app" });
  assert.equal(created.body.user.registrationDevice, undefined);

  const existing = User.hydrate(registered.toObject());
  const challenge = {
    accountId: existing.id, challengeId: "another-device", email: existing.email, action: "login_verification", code: "123456",
  };
  const otp = { _id: "fixture-otp", codeHash: hashVerificationCode(challenge), expiresAt: new Date(Date.now() + 60_000) };
  t.mock.method(User, "findById", async () => existing);
  t.mock.method(OtpRequest, "findOne", () => ({ sort: async () => otp }));
  t.mock.method(OtpRequest, "findOneAndUpdate", async () => otp);
  t.mock.method(existing, "save", async () => {
    assert.equal(existing.isModified("registrationDevice"), false);
  });
  const signIn = response();
  await auth.verifyLoginEmail({
    headers: { "user-agent": "okhttp/4.9.2" },
    body: {
      code: challenge.code,
      challengeToken: jwt.sign({
        purpose: "login_email_verification", sub: existing.id, jti: challenge.challengeId, securityVersion: 0,
      }, env.jwtSecret),
    },
  }, signIn);
  assert.equal(signIn.statusCode, 200);
  assert.ok(existing.lastLogin);
  assert.equal(existing.registrationDevice.platform, "ios_app");
  assert.equal(signIn.body.user.registrationDevice, undefined);
});
test('registration stores the delivery contact on the saved address and rejects invalid phone or ZIP', async (t) => {
  const address = {
    region: 'CALABARZON', province: 'Cavite', city: 'Bacoor', barangay: 'Molino I',
    street: '539 Test Street', postalCode: '4102', phone: '+63 912-345-6789',
  };
  const register = async (overrides) => {
    const res = response();
    const deliveryAddress = { ...address, ...overrides };
    if (deliveryAddress.phone === undefined) delete deliveryAddress.phone;
    await auth.register({ body: { ...body(agreed), locations: [{ address: deliveryAddress }] } }, res);
    return res;
  };
  let saved;
  const create = t.mock.method(User, 'create', async (data) => {
    saved = new User(data);
    await saved.validate();
    return saved;
  });
  t.mock.method(OtpRequest, 'deleteMany', async () => ({}));
  t.mock.method(BranchCoverage, 'bulkWrite', async () => {});
  t.mock.method(BranchCoverage, 'find', () => ({
    select() { return this; }, sort() { return this; }, lean: async () => [],
  }));
  clearBranchCoverageCache();
  t.after(clearBranchCoverageCache);

  const badPhone = await register({ phone: 'abc09123456789' });
  assert.equal(badPhone.statusCode, 400);
  assert.match(badPhone.body.fields.phone, /delivery mobile number/);
  const blankPhone = await register({ phone: '' });
  assert.equal(blankPhone.statusCode, 400);
  assert.match(blankPhone.body.fields.phone, /delivery mobile number/);
  const missingZip = await register({ postalCode: '' });
  assert.equal(missingZip.statusCode, 400);
  assert.match(missingZip.body.fields.postalCode, /required/);
  const badZip = await register({ postalCode: '1300' });
  assert.equal(badZip.statusCode, 400);
  assert.match(badZip.body.fields.postalCode, /does not match/);
  assert.equal(create.mock.callCount(), 0);

  const valid = await register({});
  assert.equal(valid.statusCode, 200);
  assert.equal(saved.addresses[0].phone, '09123456789');
  assert.equal(saved.addresses[0].postalCode, '4102');
  assert.equal(saved.addresses[0].isDefault, true);
  assert.equal(saved.phone, undefined);

  const legacyClient = await register({ phone: undefined, postalCode: '' });
  assert.equal(legacyClient.statusCode, 200);
  assert.equal(saved.addresses[0].phone, '');
});

test('offline mobile policies match web documents verbatim', () => {
  const root=path.join(__dirname,'../..');
  const web=fs.readFileSync(path.join(root,'front/src/domain/legalPolicies.js'),'utf8');
  const canonical=Function(web.replace(/export /g,'')+';return {lastUpdated:LEGAL_LAST_UPDATED,policies:LEGAL_POLICIES};')();
  const mobile=JSON.parse(fs.readFileSync(path.join(root,'bork5/caact-mobile/constants/legalPolicies.json'),'utf8'));
  assert.deepEqual(mobile,canonical);
  assert.equal(new Date(mobile.lastUpdated+' 00:00:00 UTC').toISOString().slice(0,10),LEGAL_VERSION);
});

test("registration rejects the username as a password before creating the account", async () => {
  const req = { body: { ...body(null), alias: "River.Customer", password: "River.Customer2026!" } };
  const res = response();
  await auth.register(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.fields.password, /username/);
});
