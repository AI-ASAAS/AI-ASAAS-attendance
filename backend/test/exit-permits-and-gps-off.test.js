'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asas-exit-permit-test-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');

const db = require('../src/config/database');
const app = require('../src/secure-app');
const policy = require('../src/services/attendance-policy');
const security = require('../src/services/session-security');
const { closeScheduled } = require('../src/services/duty-maintenance');

function makeToken(accountId) {
  const raw = crypto.randomBytes(24).toString('hex');
  const hash = security.digest(raw);
  return { raw, hash, accountId };
}

async function apiReq(baseUrl, method, route, token, body) {
  const headers = {
    'Content-Type': 'application/json',
    'Origin': 'http://localhost:3000'
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

test('Exit Permits & GPS-Off Auto-Checkout: end-to-end DB + API behavior', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const branch = (await db.query(
      `INSERT INTO branches(name, latitude, longitude, entry_radius, exit_radius, max_accuracy, active)
       VALUES('الفرع الرئيسي', 15.306, 44.198, 120, 180, 250, 1) RETURNING *`
    )).rows[0];

    const adminUser = (await db.query(
      `INSERT INTO accounts(identifier, name, role, branch_id, active, password_hash, permissions)
       VALUES('ADM-1', 'مدير النظام', 'super_admin', $1, 1, 'hash', '["*"]') RETURNING *`,
      [branch.id]
    )).rows[0];

    const empUser = (await db.query(
      `INSERT INTO accounts(identifier, name, role, branch_id, active, is_remote, password_hash, permissions)
       VALUES('EMP-101', 'موظف اختبار', 'employee', $1, 1, 0, 'hash', '[]') RETURNING *`,
      [branch.id]
    )).rows[0];

    const adminTok = makeToken(adminUser.id);
    const empTok = makeToken(empUser.id);

    const expiresAt = new Date(Date.now() + 86400000).toISOString();
    await db.query(
      `INSERT INTO auth_sessions(account_id, token_hash, expires_at) VALUES($1, $2, $3)`,
      [adminUser.id, adminTok.hash, expiresAt]
    );
    await db.query(
      `INSERT INTO auth_sessions(account_id, token_hash, expires_at) VALUES($1, $2, $3)`,
      [empUser.id, empTok.hash, expiresAt]
    );

    // 1. Unauthenticated guards
    const unauthPermit = await apiReq(baseUrl, 'GET', '/api/exit-permits');
    assert.equal(unauthPermit.status, 401);
    const unauthGps = await apiReq(baseUrl, 'POST', '/api/attendance/gps-off', null, {});
    assert.equal(unauthGps.status, 401);

    const todayAden = policy.localDay(new Date());

    // 2. Employee submits exit permit request
    const createReq = await apiReq(baseUrl, 'POST', '/api/exit-permits', empTok.raw, {
      permit_date: todayAden,
      from_time: '11:00',
      to_time: '13:00',
      reason: 'مهمة ميدانية'
    });
    assert.equal(createReq.status, 200);
    assert.equal(createReq.body.data.status, 'pending');
    const permitId = createReq.body.data.id;

    // Duplicate request for same day is blocked
    const dupReq = await apiReq(baseUrl, 'POST', '/api/exit-permits', empTok.raw, {
      permit_date: todayAden,
      reason: 'تكرار'
    });
    assert.equal(dupReq.status, 409);

    // 3. Employee clocks in (inside)
    const shift = (await db.query(
      `INSERT INTO shifts(name, start_time, end_time, grace_minutes, work_days)
       VALUES('الوردية الصباحية', '08:00', '16:00', 15, '["sun","mon","tue","wed","thu","fri","sat"]') RETURNING *`
    )).rows[0];
    const nowIso = new Date().toISOString();
    const endIso = new Date(Date.now() + 8 * 3600000).toISOString();
    await db.query(
      `INSERT INTO duty_records(employee_id, branch_id, shift_id, shift_start, shift_end, first_in, state, close_policy, gps_state, last_seen)
       VALUES($1, $2, $3, $4, $5, $4, 'inside', 'actual_exit', 'inside', $4)`,
      [empUser.id, branch.id, shift.id, nowIso, endIso]
    );

    // 4. Admin approves permit -> GPS off should be permitted and keep employee inside
    const approveRes = await apiReq(baseUrl, 'PATCH', `/api/exit-permits/${permitId}`, adminTok.raw, {
      status: 'approved',
      admin_note: 'موافق'
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.data.status, 'approved');

    const meWithPermit = await apiReq(baseUrl, 'GET', '/api/attendance/me', empTok.raw);
    assert.equal(meWithPermit.status, 200);
    assert.equal(meWithPermit.body.data.active_exit_permit.id, permitId);

    const gpsOffPermitted = await apiReq(baseUrl, 'POST', '/api/attendance/gps-off', empTok.raw, {
      reason: 'permission_denied'
    });
    assert.equal(gpsOffPermitted.status, 200);
    assert.equal(gpsOffPermitted.body.data.permitted, true);
    assert.equal(gpsOffPermitted.body.data.auto_exit, false);

    const stillInside = (await db.query('SELECT state FROM duty_records WHERE employee_id=$1 AND shift_start=$2', [empUser.id, nowIso])).rows[0];
    assert.equal(stillInside.state, 'inside');

    // 5. Admin revokes permit -> GPS off now triggers automatic checkout
    const revokeRes = await apiReq(baseUrl, 'PATCH', `/api/exit-permits/${permitId}`, adminTok.raw, {
      status: 'revoked',
      admin_note: 'انتهاء المهمة'
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.body.data.status, 'revoked');

    const gpsOffAutoExit = await apiReq(baseUrl, 'POST', '/api/attendance/gps-off', empTok.raw, {
      reason: 'permission_denied'
    });
    assert.equal(gpsOffAutoExit.status, 200);
    assert.equal(gpsOffAutoExit.body.data.permitted, false);
    assert.equal(gpsOffAutoExit.body.data.auto_exit, true);
    assert.equal(gpsOffAutoExit.body.data.action, 'exit');

    const afterExit = (await db.query('SELECT state, gps_state, exit_reason, deduct_away FROM duty_records WHERE employee_id=$1 AND shift_start=$2', [empUser.id, nowIso])).rows[0];
    assert.equal(afterExit.state, 'outside');
    assert.equal(afterExit.gps_state, 'gps_off');
    assert.equal(afterExit.deduct_away, true);
    assert.match(afterExit.exit_reason, /GPS/);

    // 6. App stopped / stale GPS (> 5 min) without permit -> closeScheduled auto-exits at last_seen and enables deduct_away
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    await db.query(
      `UPDATE duty_records SET state='inside', gps_state='inside', first_in=$1, last_seen=$2, last_out=NULL, away_started=NULL, deduct_away=0, exit_reason=NULL
       WHERE employee_id=$3 AND shift_start=$4`,
      [twentyMinAgo, tenMinAgo, empUser.id, nowIso]
    );
    await closeScheduled();
    const afterAppStop = (await db.query('SELECT state, gps_state, last_out, away_started, deduct_away, exit_reason FROM duty_records WHERE employee_id=$1 AND shift_start=$2', [empUser.id, nowIso])).rows[0];
    assert.equal(afterAppStop.state, 'outside');
    assert.equal(afterAppStop.gps_state, 'app_stopped');
    assert.equal(afterAppStop.last_out, tenMinAgo);
    assert.equal(afterAppStop.away_started, tenMinAgo);
    assert.equal(afterAppStop.deduct_away, true);
    assert.match(afterAppStop.exit_reason, /إيقاف التطبيق/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  }
});
