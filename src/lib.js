/* 學生分組系統 — 共用工具（底線開頭不會成為路由） */

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export const bad = (msg, status = 400) => json({ error: msg }, status);

const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let _cachedSecret = null;
let _cachedHmacKey = null;

export async function secret(db, env) {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (_cachedSecret) return _cachedSecret;
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('session_secret').first();
  if (row) {
    _cachedSecret = row.value;
    return _cachedSecret;
  }
  const s = b64u(crypto.getRandomValues(new Uint8Array(32)));
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('session_secret', s).run();
  _cachedSecret = s;
  return s;
}

export async function getHmacKey(db, env) {
  if (_cachedHmacKey) return _cachedHmacKey;
  const sec = await secret(db, env);
  _cachedHmacKey = await crypto.subtle.importKey('raw', enc.encode(sec), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return _cachedHmacKey;
}

export async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}

export async function hmacWithKey(cryptoKey, msg) {
  return b64u(await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(msg)));
}

export async function sha256(text) {
  return b64u(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

export async function makeToken(db, env, payload) {
  const body = b64u(enc.encode(JSON.stringify({ ...payload, exp: Date.now() + 12 * 3600 * 1000 })));
  return `${body}.${await hmac(await secret(db, env), body)}`;
}

export async function readSession(db, env, request) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)gs_session=([^;]+)/);
  if (!m) return null;
  const [body, sig] = decodeURIComponent(m[1]).split('.');
  if (!body || !sig) return null;
  if (sig !== await hmac(await secret(db, env), body)) return null;
  try {
    const raw = Uint8Array.from(atob(body.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(raw));
    return data.exp > Date.now() ? data : null;
  } catch (e) { return null; }
}

export const sessionCookie = (token, maxAge = 12 * 3600) =>
  `gs_session=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAge}`;
export const clearCookie = 'gs_session=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0';

/* ===== 狀態讀取 ===== */
/* 結構遷移與一次性資料修正只在 schema_rev 變動時執行；平時冷啟動僅需 1 次查詢，避免每個 isolate 重跑數十條 ALTER */
const SCHEMA_REV = '2026-10-20a';
let _schemaReady = false;
export async function ensureSchema(db) {
  if (_schemaReady) return;
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'schema_rev'").first().catch(() => null);
  if (!row || row.value !== SCHEMA_REV) {
    await ensureGroupSchema(db);
    await ensureAttendanceSchema(db);
    await ensureSurveySchema(db);
    await ensureAbsenceSurveySchema(db);
    await ensureCareSurveySchema(db);
    await ensureAttendanceReminderSchema(db);
    await ensureReminderCenterSchema(db);
    await ensureSelfCheckinRoster(db);
    await ensureGroup3Restored(db);
    await ensurePanReleased(db);
    try {
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_logs_created ON activity_logs(created_at)').run();
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_survey_logs_created ON survey_logs(created_at)').run();
    } catch (_) {}
    await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_rev', ?)").bind(SCHEMA_REV).run();
  }
  _schemaReady = true;
}

let _ensuredGroupSchema = false;
async function ensureGroupSchema(db) {
  if (_ensuredGroupSchema) return;
  try {
    await db.prepare('ALTER TABLE groups ADD COLUMN allow_edit INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE groups ADD COLUMN edit_deadline TEXT NOT NULL DEFAULT \'\'').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE courses ADD COLUMN notice TEXT NOT NULL DEFAULT \'\'').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE courses ADD COLUMN notice_time TEXT NOT NULL DEFAULT \'\'').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE courses ADD COLUMN max_bonus INTEGER NOT NULL DEFAULT 10').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE courses ADD COLUMN deadline_assigned INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare(`
      UPDATE courses 
      SET deadline_assigned = 1 
      WHERE deadline_assigned = 0 AND (
        id IN (SELECT DISTINCT course_id FROM activity_logs WHERE operator_role = 'system' AND action_type = 'auto-assign')
        OR (deadline != '' AND deadline IS NOT NULL AND deadline <= strftime('%Y-%m-%dT%H:%M', 'now', '+8 hours'))
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE groups ADD COLUMN peer_eval_open INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE groups ADD COLUMN peer_eval_deadline TEXT NOT NULL DEFAULT \'\'').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE groups ADD COLUMN peer_eval_submitted INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE students ADD COLUMN peer_penalty INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE students ADD COLUMN peer_comment TEXT NOT NULL DEFAULT \'\'').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE students ADD COLUMN password_hash TEXT NOT NULL DEFAULT \'\'').run();
  } catch (_) {}
  try {
    await db.prepare('CREATE TABLE IF NOT EXISTS group_snapshots (course_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, created_at INTEGER NOT NULL)').run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS conduct_archives (
        id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL,
        year TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL DEFAULT '',
        max_bonus INTEGER NOT NULL DEFAULT 10,
        record_count INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS activity_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        course_id TEXT NOT NULL,
        group_id TEXT,
        group_name TEXT NOT NULL DEFAULT '',
        operator_role TEXT NOT NULL DEFAULT '',
        operator_id TEXT NOT NULL DEFAULT '',
        operator_name TEXT NOT NULL DEFAULT '',
        action_type TEXT NOT NULL DEFAULT '',
        target_id TEXT NOT NULL DEFAULT '',
        target_name TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_logs_course ON activity_logs(course_id, created_at DESC)').run();
  } catch (_) {}
  _ensuredGroupSchema = true;
}

let _ensuredAttendanceSchema = false;
async function ensureAttendanceSchema(db) {
  if (_ensuredAttendanceSchema) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS attendance_sessions (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        date TEXT NOT NULL DEFAULT '',
        time_slot TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (course_id, id)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_attendance_sessions_course ON attendance_sessions(course_id, date DESC)').run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS attendance_records (
        course_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        student_id TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'present',
        marked_by_id TEXT NOT NULL DEFAULT '',
        marked_by_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (course_id, session_id, student_id)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE attendance_records ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_attendance_records_session ON attendance_records(course_id, session_id)').run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS attendance_unlocks (
        course_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        deadline TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (course_id, session_id, group_id)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS attendance_delegates (
        course_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        delegate_id TEXT NOT NULL,
        delegate_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (course_id, session_id, group_id, delegate_id)
      )
    `).run();
  } catch (_) {}
  _ensuredAttendanceSchema = true;
}

/* 點名自動提醒：每週課表（依星期之第一節上課時間）、課程層級設定（LINE 群組／訊息／截圖）、每日發送紀錄 */
let _ensuredAttendanceReminderSchema = false;
async function ensureAttendanceReminderSchema(db) {
  if (_ensuredAttendanceReminderSchema) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS course_schedule (
        course_id          TEXT NOT NULL,
        weekday            INTEGER NOT NULL,
        first_period_time  TEXT NOT NULL DEFAULT '',
        enabled            INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (course_id, weekday)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS attendance_reminder_settings (
        course_id        TEXT PRIMARY KEY,
        enabled          INTEGER NOT NULL DEFAULT 1,
        message          TEXT NOT NULL DEFAULT '',
        offset_minutes   INTEGER NOT NULL DEFAULT 10,
        line_group_id    TEXT NOT NULL DEFAULT '',
        screenshot       TEXT NOT NULL DEFAULT '',
        screenshot_name  TEXT NOT NULL DEFAULT '',
        updated_at       INTEGER NOT NULL DEFAULT 0
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE attendance_reminder_settings ADD COLUMN vice_delay_minutes INTEGER NOT NULL DEFAULT 5').run();
  } catch (_) {}
  for (const ddl of [
    "ALTER TABLE attendance_reminder_settings ADD COLUMN start_date TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE attendance_reminder_settings ADD COLUMN end_date TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE attendance_reminder_settings ADD COLUMN excluded_dates TEXT NOT NULL DEFAULT '[]'",
    'ALTER TABLE attendance_reminder_settings ADD COLUMN self_checkin INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE attendance_reminder_settings ADD COLUMN geo_lat REAL NOT NULL DEFAULT 0',
    'ALTER TABLE attendance_reminder_settings ADD COLUMN geo_lng REAL NOT NULL DEFAULT 0',
    'ALTER TABLE attendance_reminder_settings ADD COLUMN geo_radius INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE attendance_reminder_settings ADD COLUMN vice_message TEXT NOT NULL DEFAULT ''",
  ]) {
    try { await db.prepare(ddl).run(); } catch (_) {}
  }
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS attendance_reminder_runs (
        course_id   TEXT NOT NULL,
        send_date   TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'ok',
        detail      TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (course_id, send_date)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS line_bindings (
        course_id     TEXT NOT NULL,
        student_id    TEXT NOT NULL,
        line_user_id  TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        PRIMARY KEY (course_id, student_id)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS line_users (
        line_user_id  TEXT PRIMARY KEY,
        status        TEXT NOT NULL DEFAULT 'friend',
        display_name  TEXT NOT NULL DEFAULT '',
        picture_url   TEXT NOT NULL DEFAULT '',
        updated_at    INTEGER NOT NULL
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS selfcheckin_records (
        course_id  TEXT NOT NULL,
        date       TEXT NOT NULL,
        student_id TEXT NOT NULL,
        status     TEXT NOT NULL DEFAULT 'ok',
        photo      TEXT NOT NULL DEFAULT '',
        photo_hash TEXT NOT NULL DEFAULT '',
        code       TEXT NOT NULL DEFAULT '',
        lat        REAL,
        lng        REAL,
        accuracy   REAL,
        distance   REAL,
        device_id  TEXT NOT NULL DEFAULT '',
        ip         TEXT NOT NULL DEFAULT '',
        flags      TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (course_id, date, student_id)
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_selfcheckin_hash ON selfcheckin_records(course_id, photo_hash)').run();
  } catch (_) {}
  _ensuredAttendanceReminderSchema = true;
}

/* 提醒管理：問卷／缺曠自動提醒排程設定、每日發送紀錄（dedupe）、Bot 發送紀錄（集中查詢與刪除） */
let _ensuredReminderCenterSchema = false;
async function ensureReminderCenterSchema(db) {
  if (_ensuredReminderCenterSchema) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS survey_reminder_settings (
        course_id   TEXT NOT NULL,
        kind        TEXT NOT NULL,
        survey_id   TEXT NOT NULL DEFAULT '',
        enabled     INTEGER NOT NULL DEFAULT 0,
        send_time   TEXT NOT NULL DEFAULT '09:00',
        updated_at  INTEGER NOT NULL DEFAULT 0,
        channel     TEXT NOT NULL DEFAULT 'all',
        PRIMARY KEY (course_id, kind, survey_id)
      )
    `).run();
  } catch (_) {}
  try { await db.prepare("ALTER TABLE survey_reminder_settings ADD COLUMN channel TEXT NOT NULL DEFAULT 'all'").run(); } catch (_) {}
  try { await db.prepare("ALTER TABLE survey_reminder_settings ADD COLUMN message TEXT NOT NULL DEFAULT ''").run(); } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS reminder_dedup_runs (
        scope       TEXT NOT NULL,
        send_key    TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'ok',
        detail      TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (scope, send_key)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS line_push_log (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        course_id       TEXT NOT NULL DEFAULT '',
        kind            TEXT NOT NULL DEFAULT '',
        channel         TEXT NOT NULL DEFAULT '',
        target_group_id TEXT NOT NULL DEFAULT '',
        summary         TEXT NOT NULL DEFAULT '',
        message         TEXT NOT NULL DEFAULT '',
        status          TEXT NOT NULL DEFAULT 'ok',
        created_at      INTEGER NOT NULL
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_line_push_log_created ON line_push_log(created_at DESC)').run();
    try { await db.prepare('ALTER TABLE line_push_log ADD COLUMN message TEXT NOT NULL DEFAULT ""').run(); } catch (_) {}
  } catch (_) {}
  _ensuredReminderCenterSchema = true;
}

/* 115-1華語B1輔導班：無分組、修課名單由老師後台「點名管理 → 華語B1輔導課修課點名」勾選或匯入決定（非全體學生），全員自主點名（上傳現場照片）。以固定 id 冪等建立，名單可再由老師後台補登 */
export const SELF_CHECKIN_COURSE_ID = 'c_hb1_1151';
const SELF_CHECKIN_ROSTER = [
  ['41461D06', '鄧中南'], ['41461D14', '阮梅鳳'], ['41461D15', '范玉欣'], ['41461D21', '鄭梅莊'], ['41461D35', '阮文順'],
  ['41461D50', '武德勝'], ['41461D52', '阮林心如'], ['41461D54', '阮氏秋'], ['41461D55', '甲光俊'], ['41461D56', '胡氏玉英'],
  ['41461D59', '羅氏銀串'], ['41461D62', '楊黃創'], ['41461D63', '阮登財'], ['41461D66', '阮氏秋'], ['41461D68', '杜氏金銀'],
];
async function ensureSelfCheckinRoster(db) {
  try {
    const now = Date.now();
    const exists = await db.prepare('SELECT id FROM courses WHERE id = ?').bind(SELF_CHECKIN_COURSE_ID).first();
    if (exists) {
      // 舊名稱（GRO-27 建立）一次性改名並歸入 115 學年度；老師已自行改過的不覆蓋
      await db.prepare("UPDATE courses SET year='115', subject='115-1華語B1輔導班' WHERE id=? AND year='115-1' AND subject='華語B1輔導課修課點名單'").bind(SELF_CHECKIN_COURSE_ID).run();
      return;
    }
    const stmts = [
      db.prepare("INSERT OR IGNORE INTO courses (id, year, subject, group_size, tolerance, max_bonus, created_at) VALUES (?, '115', '115-1華語B1輔導班', 4, 1, 10, ?)")
        .bind(SELF_CHECKIN_COURSE_ID, now),
      db.prepare("INSERT OR IGNORE INTO care_surveys (id, course_id, subtitle, visible, seq, created_at) VALUES (?, ?, '', 1, 1, ?)")
        .bind(DEFAULT_CARE_ID, SELF_CHECKIN_COURSE_ID, now),
      db.prepare("INSERT OR IGNORE INTO attendance_reminder_settings (course_id, enabled, message, offset_minutes, self_checkin, updated_at) VALUES (?, 1, '', 10, 1, ?)")
        .bind(SELF_CHECKIN_COURSE_ID, now),
    ];
    SELF_CHECKIN_ROSTER.forEach(([id, name], i) => {
      stmts.push(db.prepare('INSERT OR IGNORE INTO students (course_id, id, name, seq) VALUES (?,?,?,?)').bind(SELF_CHECKIN_COURSE_ID, id, name, i + 1));
    });
    await db.batch(stmts);
  } catch (err) {
    console.error('ensureSelfCheckinRoster failed', err);
  }
}

let _ensuredSurveySchema = false;
async function ensureSurveySchema(db) {
  if (_ensuredSurveySchema) return;
  try {
    await db.prepare('ALTER TABLE courses ADD COLUMN survey_start TEXT NOT NULL DEFAULT ""').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE courses ADD COLUMN survey_end TEXT NOT NULL DEFAULT ""').run();
  } catch (_) {}
  try {
    await db.prepare('ALTER TABLE courses ADD COLUMN hide_upcoming_surveys INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS survey_submissions (
        course_id   TEXT NOT NULL,
        student_id  TEXT NOT NULL,
        category    TEXT NOT NULL DEFAULT '',
        content     TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (course_id, student_id)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_survey_submissions_course ON survey_submissions(course_id)').run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS survey_logs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        course_id     TEXT NOT NULL,
        student_id    TEXT NOT NULL,
        student_name  TEXT NOT NULL DEFAULT '',
        operator_role TEXT NOT NULL DEFAULT '',
        operator_id   TEXT NOT NULL DEFAULT '',
        operator_name TEXT NOT NULL DEFAULT '',
        action_type   TEXT NOT NULL DEFAULT '',
        prev_category TEXT NOT NULL DEFAULT '',
        new_category  TEXT NOT NULL DEFAULT '',
        prev_content  TEXT NOT NULL DEFAULT '',
        new_content   TEXT NOT NULL DEFAULT '',
        diff_summary  TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_survey_logs_course ON survey_logs(course_id, student_id, created_at DESC)').run();
  } catch (_) {}
  _ensuredSurveySchema = true;
}

/* 缺曠原因調查：課程層級設定（起算／累增節數、生活關懷卡片顯示、卡片排序）、獨立批次問卷與學生回覆 */
let _ensuredAbsenceSchema = false;
async function ensureAbsenceSurveySchema(db) {
  if (_ensuredAbsenceSchema) return;
  const alters = [
    'ALTER TABLE courses ADD COLUMN care_visible INTEGER NOT NULL DEFAULT 1',
    "ALTER TABLE courses ADD COLUMN survey_order TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE courses ADD COLUMN abs_base INTEGER NOT NULL DEFAULT 30',
    'ALTER TABLE courses ADD COLUMN abs_step INTEGER NOT NULL DEFAULT 15',
    "ALTER TABLE courses ADD COLUMN care_subtitle TEXT NOT NULL DEFAULT '1151'",
  ];
  for (const sql of alters) {
    try { await db.prepare(sql).run(); } catch (_) {}
  }
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS absence_surveys (
        id          TEXT NOT NULL,
        course_id   TEXT NOT NULL,
        threshold   INTEGER NOT NULL DEFAULT 0,
        subtitle    TEXT NOT NULL DEFAULT '',
        visible     INTEGER NOT NULL DEFAULT 1,
        seq         INTEGER NOT NULL DEFAULT 0,
        student_ids TEXT NOT NULL DEFAULT '[]',
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (course_id, id)
      )
    `).run();
  } catch (_) {}
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS absence_responses (
        course_id   TEXT NOT NULL,
        survey_id   TEXT NOT NULL,
        student_id  TEXT NOT NULL,
        reason      TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (course_id, survey_id, student_id)
      )
    `).run();
  } catch (_) {}
  _ensuredAbsenceSchema = true;
}

/* 生活關懷問卷多批次：每學期（副標題）為一份獨立問卷，各自有時限、顯示設定、填寫紀錄與日誌；既有資料歸入預設批次 care0 */
export const DEFAULT_CARE_ID = 'care0';
let _ensuredCareSchema = false;
async function ensureCareSurveySchema(db) {
  if (_ensuredCareSchema) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS care_surveys (
        id            TEXT NOT NULL,
        course_id     TEXT NOT NULL,
        subtitle      TEXT NOT NULL DEFAULT '',
        visible       INTEGER NOT NULL DEFAULT 1,
        survey_start  TEXT NOT NULL DEFAULT '',
        survey_end    TEXT NOT NULL DEFAULT '',
        hide_upcoming INTEGER NOT NULL DEFAULT 0,
        seq           INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        PRIMARY KEY (course_id, id)
      )
    `).run();
  } catch (_) {}
  try { await db.prepare("ALTER TABLE survey_logs ADD COLUMN survey_id TEXT NOT NULL DEFAULT 'care0'").run(); } catch (_) {}
  try {
    const info = await db.prepare('PRAGMA table_info(survey_submissions)').all();
    const hasSurveyId = (info.results || []).some(col => col.name === 'survey_id');
    if (!hasSurveyId) {
      // 主鍵由 (course_id, student_id) 改為 (course_id, survey_id, student_id)，SQLite 需重建資料表
      await db.batch([
        db.prepare(`
          CREATE TABLE survey_submissions_new (
            course_id   TEXT NOT NULL,
            survey_id   TEXT NOT NULL DEFAULT 'care0',
            student_id  TEXT NOT NULL,
            category    TEXT NOT NULL DEFAULT '',
            content     TEXT NOT NULL DEFAULT '',
            created_at  INTEGER NOT NULL,
            updated_at  INTEGER NOT NULL,
            PRIMARY KEY (course_id, survey_id, student_id)
          )
        `),
        db.prepare("INSERT INTO survey_submissions_new (course_id, survey_id, student_id, category, content, created_at, updated_at) SELECT course_id, 'care0', student_id, category, content, created_at, updated_at FROM survey_submissions"),
        db.prepare('DROP TABLE survey_submissions'),
        db.prepare('ALTER TABLE survey_submissions_new RENAME TO survey_submissions'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_survey_submissions_course ON survey_submissions(course_id, survey_id)'),
      ]);
    }
  } catch (_) {}
  try {
    // 每門課至少一份生活關懷問卷：沿用課程原有的副標題、時限與顯示設定
    const courses = await db.prepare('SELECT * FROM courses').all();
    const existing = await db.prepare('SELECT course_id FROM care_surveys').all();
    const have = new Set((existing.results || []).map(r => r.course_id));
    for (const c of (courses.results || [])) {
      if (have.has(c.id)) continue;
      await db.prepare('INSERT INTO care_surveys (id, course_id, subtitle, visible, survey_start, survey_end, hide_upcoming, seq, created_at) VALUES (?,?,?,?,?,?,?,1,?)')
        .bind(DEFAULT_CARE_ID, c.id, c.care_subtitle === undefined || c.care_subtitle === null ? '1151' : String(c.care_subtitle),
          c.care_visible === 0 ? 0 : 1, c.survey_start || '', c.survey_end || '', c.hide_upcoming_surveys ? 1 : 0, Date.now()).run();
      const order = parseJsonArray(c.survey_order).map(k => k === 'care' ? 'care:' + DEFAULT_CARE_ID : k);
      if (order.length) await db.prepare('UPDATE courses SET survey_order=? WHERE id=?').bind(JSON.stringify(order), c.id).run();
    }
  } catch (_) {}
  _ensuredCareSchema = true;
}

let _checkedGroup3Restored = false;
export async function ensureGroup3Restored(db) {
  if (_checkedGroup3Restored) return;
  try {
    const existingG3 = await db.prepare('SELECT id FROM groups WHERE course_id = ? AND id = ?')
      .bind('cmu1evo6kq451', 'g_3').first();
    const studentsInG3 = await db.prepare('SELECT COUNT(*) as cnt FROM students WHERE course_id = ? AND group_id = ?')
      .bind('cmu1evo6kq451', 'g_3').first();

    if (!existingG3 || !studentsInG3 || studentsInG3.cnt === 0) {
      const g3Members = [
        { id: '41461D20', name: '宋阮芳草', isLeader: 1 },
        { id: '41461D16', name: '阮秒玲', isLeader: 0 },
        { id: '41461D39', name: '鄧葉英', isLeader: 0 },
        { id: '41461D60', name: '范黎薇', isLeader: 0 },
        { id: '41461D41', name: '李氏玉', isLeader: 0 },
      ];
      const stmts = [
        db.prepare(`
          INSERT OR REPLACE INTO groups (id, course_id, name, seq, allow_edit, edit_deadline, peer_eval_open, peer_eval_deadline, peer_eval_submitted)
          VALUES ('g_3', 'cmu1evo6kq451', '第3組', 3, 0, '', 0, '', 0)
        `),
      ];
      for (const m of g3Members) {
        stmts.push(
          db.prepare('UPDATE students SET group_id = "g_3", is_leader = ?, is_vice = 0, auto_assigned = 0 WHERE course_id = "cmu1evo6kq451" AND id = ?')
            .bind(m.isLeader, m.id)
        );
        stmts.push(
          db.prepare('UPDATE attendance_records SET group_id = "g_3" WHERE course_id = "cmu1evo6kq451" AND student_id = ?')
            .bind(m.id)
        );
      }
      stmts.push(makeLogStmt(db, {
        courseId: 'cmu1evo6kq451',
        groupId: 'g_3',
        groupName: '第3組',
        operatorRole: 'system',
        operatorId: 'system',
        operatorName: '系統管理',
        actionType: 'restore-group',
        detail: '依「原始編組不動」最高分組規則恢復原始第3組，並將原第三組成員（組長：宋阮芳草，組員：阮秒玲、鄧葉英、范黎薇、李氏玉）加回第3組',
      }));
      await db.batch(stmts);
      await markDataChanged(db);
    }
    _checkedGroup3Restored = true;
  } catch (err) {
    console.error('Failed to ensure group 3 restored:', err);
  }
}

let _checkedPanReleased = false;
export async function ensurePanReleased(db) {
  if (_checkedPanReleased) return;
  try {
    // 檢查潘氏哥詩 (41461D47) 是否在截止後遭系統重複觸發誤分派至第3組（auto_assigned = 1 且在 g_3）
    const student = await db.prepare('SELECT course_id, group_id, auto_assigned FROM students WHERE id = ?')
      .bind('41461D47').first();
    if (student && student.group_id === 'g_3' && Number(student.auto_assigned) === 1) {
      await db.prepare('UPDATE students SET group_id = NULL, auto_assigned = 0 WHERE id = ?')
        .bind('41461D47').run();
      await db.prepare(`
        INSERT INTO activity_logs (course_id, group_id, group_name, operator_role, operator_id, operator_name, action_type, target_id, target_name, detail, created_at)
        VALUES (?, '', '', 'system', 'system', '系統', 'fix-unassign', '41461D47', '潘氏哥詩', '系統修正：恢復組員 潘氏哥詩 (41461D47) 至未分組名單（先前因截止自動分組重複觸發而誤分派至第3組）', ?)
      `).bind(student.course_id, Date.now()).run();
      await markDataChanged(db);
    }
    _checkedPanReleased = true;
  } catch (err) {
    console.error('Failed to ensure Pan released:', err);
  }
}

export function makeLogStmt(db, {
  courseId,
  groupId = '',
  groupName = '',
  operatorRole = '',
  operatorId = '',
  operatorName = '',
  actionType = '',
  targetId = '',
  targetName = '',
  detail = '',
  createdAt = Date.now(),
}) {
  return db.prepare(`
    INSERT INTO activity_logs (course_id, group_id, group_name, operator_role, operator_id, operator_name, action_type, target_id, target_name, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    courseId,
    groupId || '',
    groupName || '',
    operatorRole || '',
    operatorId || '',
    operatorName || '',
    actionType || '',
    targetId || '',
    targetName || '',
    detail || '',
    createdAt
  );
}

export async function logActivity(db, params) {
  try {
    await makeLogStmt(db, params).run();
  } catch (err) {
    console.error('Failed to log activity:', err);
  }
}

export const defaultNotice = (maxBonus = 10) => `【期末考成績加減分與評分規定】：
1. 當老師開放組長評分權限時，組長可依據組員之貢獻或配合程度於期末時給予加分 (0 ~ ${maxBonus} 分)。
2. 組長在老師開放評分權限時進行評分，組長自己可獲得 ${maxBonus} 分的加分。`;

export const DEFAULT_NOTICE = defaultNotice(10);

export const parseDate = str => {
  if (!str) return 0;
  const s = String(str).trim();
  if (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) {
    return new Date(s).getTime();
  }
  return new Date(s.replace(' ', 'T') + '+08:00').getTime();
};

/* 點名功能：台北時區（+8）今天日期字串 YYYY-MM-DD */
export const todayDateStr = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

/* 找出適用於某時段＋組別、且尚未過期的老師補登開放紀錄 */
export function attendanceUnlockFor(unlocks, sessionId, groupId) {
  const now = Date.now();
  return (unlocks || []).find(u => u.sessionId === sessionId
    && (u.groupId === groupId || u.groupId === '')
    && (!u.deadline || parseDate(u.deadline) > now)) || null;
}

/* 判斷點名時段是否為一般日常點名 */
export function isDailySession(s) {
  if (!s) return false;
  if (s.isDaily) return true;
  if (s.id && String(s.id).startsWith('daily-')) return true;
  if (s.name === '一般日常點名' || s.name === '日常點名') return true;
  return false;
}

/* 判斷組長／副組長目前是否可編輯某點名時段之紀錄：
   當天可自由編輯；超過當天則需老師針對該時段（或該組）開放補登權限 */
export function isAttendanceEditable(session, unlocks, groupId) {
  if (!session) return false;
  if (session.date === todayDateStr()) return true;
  return !!attendanceUnlockFor(unlocks, session.id, groupId);
}

/* 判斷組長評分是否逾時 */
export const evalDeadlinePassed = g => !!g.peerEvalDeadline && Date.now() > parseDate(g.peerEvalDeadline);

/* 判斷組長重新挑選組員截止時間是否已逾時 */
export const editDeadlinePassed = g => !!g.editDeadline && Date.now() > parseDate(g.editDeadline);

/* 判斷組長當前是否具備挑選／更換組員之權限 */
export function canGroupLeaderEdit(c, g) {
  if (!c) return false;
  if (!deadlinePassed(c)) return true;
  if (!g || !g.allowEdit) return false;
  if (g.editDeadline && editDeadlinePassed(g)) return false;
  return true;
}

/* 計算每位學生的期末考調分與原因 */
export function calcAdjustment(c, g, s) {
  const maxB = Number(c && c.maxBonus) > 0 ? Number(c.maxBonus) : 10;
  const rawBonus = Math.max(0, Number(s.peerPenalty) || 0);
  const commentMsg = s.peerComment ? ` [原因: ${s.peerComment}]` : '';

  if (!s.groupId || !g) {
    if (rawBonus > 0) {
      return {
        score: rawBonus,
        penalty: rawBonus,
        tag: `+${rawBonus}分`,
        reason: `經組長依貢獻度評定加 ${rawBonus} 分${commentMsg}`,
        status: 'member-bonus',
      };
    }
    return { score: 0, tag: '', reason: '', status: 'none' };
  }

  const isEvalOpen = !!g.peerEvalOpen;
  const isSubmitted = !!g.peerEvalSubmitted;
  const isOverdue = isEvalOpen && evalDeadlinePassed(g) && !isSubmitted;

  if (isSubmitted) {
    // 組長已完成評分（組員保留組長原始評分，不受後續加分上限調整截斷）
    if (s.isLeader) {
      return { score: maxB, tag: `+${maxB}分`, reason: `組長於老師開放評分權限時完成評分，組長自己獲得加 ${maxB} 分`, status: 'leader-normal' };
    } else {
      return {
        score: rawBonus,
        penalty: rawBonus,
        tag: (rawBonus > 0 ? `+${rawBonus}` : `${rawBonus}`) + '分',
        reason: rawBonus > 0 ? `經組長依貢獻度評定加 ${rawBonus} 分${commentMsg}` : '組長評定加 0 分（無額外加分）',
        status: rawBonus > 0 ? 'member-bonus' : 'member-zero',
      };
    }
  }

  if (isOverdue) {
    // 開放後已逾時但組長未進行評分
    if (s.isLeader) {
      return { score: 0, tag: '±0分', reason: `組長未於評分截止時間前進行評分，無法獲得 ${maxB} 分加分`, status: 'leader-overdue' };
    } else {
      return { score: 0, tag: '±0分', reason: '組長逾時未進行評分，組員無法獲得加分', status: 'member-overdue' };
    }
  }

  // 評分開放中但尚未截止且尚未提交，或老師尚未開放評分
  if (isEvalOpen) {
    if (s.isLeader) {
      return { score: 0, tag: '評分中', reason: `組長評分進行中（完成評分後組長自己可獲得 ${maxB} 分加分）`, status: 'leader-pending' };
    } else {
      return { score: 0, tag: '評分中', reason: `組長評分進行中（組長可依貢獻度給予 0~${maxB} 分加分）`, status: 'member-pending' };
    }
  }

  // 老師尚未開放評分
  if (s.isLeader) {
    return { score: 0, tag: '待開放', reason: `待老師開放評分權限並完成評分後，組長可獲得 ${maxB} 分加分`, status: 'leader-pending' };
  } else {
    return { score: 0, tag: '待開放', reason: `待老師開放評分權限後，組長可依貢獻度給予 0~${maxB} 分加分`, status: 'member-pending' };
  }
}

/* ===== D1 讀取節流：以 settings.data_rev 作為全域資料版本 =====
   每次寫入遞增 data_rev；各 isolate 只要版本未變就重用記憶體中的原始資料列，
   輪詢只需讀 1 列（data_rev），並可跨 isolate 正確回應 304。 */
const RAW_CACHE_MAX_AGE = 15 * 60 * 1000; // 保險：即使版本未變，15 分鐘後仍重讀（例如有人直接以 wrangler 改資料庫）
let _raw = null;          // { rev, time, rows }
let _recentLogs = null;   // { rev, logs }

/* data_rev 在本 isolate 內短暫快取：多人同時輪詢時共用一次讀取；本 isolate 自己寫入時會立即失效 */
const REV_CACHE_MS = 8000;
let _rev = null; // { value, time }
export async function getDataRev(db) {
  const now = Date.now();
  if (_rev && now - _rev.time < REV_CACHE_MS) return _rev.value;
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'data_rev'").first().catch(() => null);
  const value = row ? String(row.value) : '0';
  _rev = { value, time: now };
  return value;
}

/* 資料已異動：遞增全域版本並清除本 isolate 快取 */
export async function markDataChanged(db) {
  _raw = null;
  _rev = null;
  _pubSettings = null;
  _recentLogs = null;
  try {
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('data_rev', '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
    `).run();
  } catch (err) {
    console.error('Failed to bump data_rev:', err);
  }
}

/* 日誌分類（與前台 logCategoryOf 一致）：attendance* → 點名、survey* → 問卷、其餘 → 分組 */
export const LOG_CATEGORY_WHERE = {
  attendance: "action_type LIKE 'attendance%'",
  survey: "action_type LIKE 'survey%'",
  group: "action_type NOT LIKE 'attendance%' AND action_type NOT LIKE 'survey%'",
};

const mapLog = log => ({
  id: log.id,
  courseId: log.course_id,
  groupId: log.group_id,
  groupName: log.group_name,
  operatorRole: log.operator_role,
  operatorId: log.operator_id,
  operatorName: log.operator_name,
  actionType: log.action_type,
  targetId: log.target_id,
  targetName: log.target_name,
  detail: log.detail,
  createdAt: log.created_at,
});

/* 按需讀取指定課程異動日誌：三類各取最近 limit 筆，避免大量點名日誌擠掉分組／問卷日誌 */
export async function getCourseLogs(db, courseId, limit = 1000) {
  try {
    const rows = await db.batch(Object.values(LOG_CATEGORY_WHERE).map(where =>
      db.prepare(`SELECT * FROM activity_logs WHERE course_id = ? AND ${where} ORDER BY created_at DESC LIMIT ?`).bind(courseId, limit)));
    return rows.flatMap(r => r.results || []).sort((a, b) => b.created_at - a.created_at).map(mapLog);
  } catch (err) {
    console.error('Failed to get course logs:', err);
    return [];
  }
}

/* 自動刪除超過六個月的點名與問卷異動紀錄（由 Cron Trigger 每日執行） */
export const LOG_RETENTION_MS = 183 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
/* 可自動清除的三類日誌：點名異動、問卷設定異動（activity_logs）、問卷填寫異動（survey_logs） */
const PURGE_TARGETS = [
  { key: 'attendance', label: '點名異動日誌', table: 'activity_logs', where: LOG_CATEGORY_WHERE.attendance },
  { key: 'survey', label: '問卷設定異動日誌', table: 'activity_logs', where: LOG_CATEGORY_WHERE.survey },
  { key: 'surveyFill', label: '問卷填寫異動日誌', table: 'survey_logs', where: '1=1' },
];
export async function cleanupOldLogs(db, now = Date.now()) {
  const cutoff = now - LOG_RETENTION_MS;
  const res = await db.batch(PURGE_TARGETS.map(t =>
    db.prepare(`DELETE FROM ${t.table} WHERE created_at < ? AND ${t.where}`).bind(cutoff)));
  const out = { total: 0 };
  PURGE_TARGETS.forEach((t, i) => { out[t.key] = (res[i].meta && res[i].meta.changes) || 0; out.total += out[t.key]; });
  if (out.total) await markDataChanged(db);
  return out;
}

/* ===== 系統運行紀錄：記錄每次排程執行結果，供老師後台檢視 ===== */
const SYSTEM_RUNS_DDL = `CREATE TABLE IF NOT EXISTS system_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, status TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL, detail TEXT NOT NULL DEFAULT '')`;
const SYSTEM_RUNS_KEEP = 180;

export async function runScheduledCleanup(db, now = Date.now()) {
  await db.prepare(SYSTEM_RUNS_DDL).run();
  let status = 'ok', detail;
  try {
    detail = await cleanupOldLogs(db, now);
  } catch (err) {
    status = 'error';
    detail = { error: String((err && err.message) || err) };
  }
  await db.batch([
    db.prepare('INSERT INTO system_runs (job, status, started_at, finished_at, detail) VALUES (?, ?, ?, ?, ?)')
      .bind('log-cleanup', status, now, Date.now(), JSON.stringify(detail)),
    db.prepare('DELETE FROM system_runs WHERE id NOT IN (SELECT id FROM system_runs ORDER BY id DESC LIMIT ?)').bind(SYSTEM_RUNS_KEEP),
  ]);
  return { status, detail };
}

/* Cron "0 19 * * *"（UTC）＝ 台北 03:00；回傳 t 之後的第一次排程時間 */
const CRON_OFFSET_MS = 5 * 3600 * 1000; // UTC 19:00 + 5h = 日界
export function nextCleanupAt(t) {
  return (Math.floor((t + CRON_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - CRON_OFFSET_MS;
}

/* 老師後台：系統運行紀錄與即將自動移除的日誌（按需讀取，不影響輪詢） */
export async function getSystemStatus(db, courseId, now = Date.now(), windowDays = 30) {
  await db.prepare(SYSTEM_RUNS_DDL).run();
  const horizon = now - LOG_RETENTION_MS + windowDays * DAY_MS;
  // 以「排程日」分組：過期時間落在同一排程日者，將於同一次排程被移除
  const bucket = `(created_at + ${LOG_RETENTION_MS + CRON_OFFSET_MS}) / ${DAY_MS}`;
  const stmts = [db.prepare('SELECT * FROM system_runs ORDER BY id DESC LIMIT 30')];
  PURGE_TARGETS.forEach(t => {
    stmts.push(db.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM ${t.table} WHERE course_id = ? AND ${t.where}`).bind(courseId));
    stmts.push(db.prepare(`SELECT ${bucket} AS k, COUNT(*) AS n FROM ${t.table} WHERE course_id = ? AND ${t.where} AND created_at < ? GROUP BY k ORDER BY k`).bind(courseId, horizon));
  });
  const res = await db.batch(stmts);
  const nextRunAt = nextCleanupAt(now);
  const runs = (res[0].results || []).map(r => {
    let detail = {};
    try { detail = JSON.parse(r.detail || '{}'); } catch (_) {}
    return { id: r.id, job: r.job, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at, detail };
  });
  const categories = PURGE_TARGETS.map((t, i) => {
    const sum = (res[1 + i * 2].results || [])[0] || {};
    const upcoming = (res[2 + i * 2].results || []).map(r => ({
      deleteAt: Math.max(nextRunAt, (r.k + 1) * DAY_MS - CRON_OFFSET_MS), count: r.n,
    }));
    return {
      key: t.key, label: t.label, total: sum.n || 0,
      oldest: sum.oldest || null,
      oldestDeleteAt: sum.oldest ? Math.max(nextRunAt, nextCleanupAt(sum.oldest + LOG_RETENTION_MS)) : null,
      upcoming,
    };
  });
  return { now, retentionDays: Math.round(LOG_RETENTION_MS / DAY_MS), windowDays, nextRunAt, runs, categories };
}

async function loadRows(db, rev) {
  const now = Date.now();
  if (_raw && _raw.rev === rev && now - _raw.time < RAW_CACHE_MAX_AGE) return _raw.rows;
  const rows = await Promise.all([
    db.prepare('SELECT * FROM courses ORDER BY year DESC, created_at ASC').all(),
    db.prepare('SELECT * FROM groups ORDER BY seq ASC').all(),
    db.prepare('SELECT * FROM students ORDER BY seq ASC').all(),
    db.prepare('SELECT course_id FROM group_snapshots').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM attendance_sessions ORDER BY date DESC, created_at DESC').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM attendance_records WHERE created_at >= ? OR updated_at >= ? OR created_at = 0').bind(Date.now() - 90 * 24 * 3600 * 1000, Date.now() - 90 * 24 * 3600 * 1000).all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM attendance_unlocks').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM attendance_delegates').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM survey_submissions').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM survey_logs ORDER BY created_at DESC LIMIT 500').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM absence_surveys ORDER BY seq ASC, created_at ASC').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM absence_responses').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM care_surveys ORDER BY seq ASC, created_at ASC').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM course_schedule').all().catch(() => ({ results: [] })),
    // 刻意不選取 screenshot 欄位：課表截圖為 base64 大字串，輪詢資料不應承載圖片內容
    db.prepare('SELECT course_id, enabled, message, vice_message, offset_minutes, vice_delay_minutes, start_date, end_date, excluded_dates, line_group_id, self_checkin, geo_lat, geo_lng, geo_radius, screenshot_name, updated_at, LENGTH(screenshot) AS screenshot_len FROM attendance_reminder_settings').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM survey_reminder_settings').all().catch(() => ({ results: [] })),
  ]);
  _raw = { rev, time: now, rows };
  return rows;
}

export function parseJsonArray(v) {
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; }
}

/* 缺曠原因調查：產生單張問卷卡片的應填名單（含所屬組長與完成狀態）；idOf 決定學號呈現（前台遮罩） */
function buildAbsenceTargets(c, survey, idOf) {
  const doneSet = new Set((c.absenceResponses || []).filter(r => r.surveyId === survey.id).map(r => r.studentId));
  return survey.studentIds.map(sid => c.students.find(s => s.id === sid)).filter(Boolean).map(st => {
    const grp = st.groupId ? c.groups.find(g => g.id === st.groupId) : null;
    const leader = grp ? c.students.find(s => s.groupId === grp.id && s.isLeader) : null;
    return {
      id: idOf(st.id), name: st.name,
      groupName: grp ? grp.name : '未分組',
      leaderName: leader ? `${leader.name} (${idOf(leader.id)})` : '（無組長）',
      done: doneSet.has(st.id),
    };
  });
}

/* 讀取全部課程狀態；原始資料列依 data_rev 快取，時間相關欄位（今日點名、調分）每次重新計算 */
export async function loadState(db, rev = null) {
  await ensureSchema(db);
  if (rev === null) rev = await getDataRev(db);
  const [courses, groups, students, snapshots, attSessions, attRecords, attUnlocks, attDelegates, surveySubs, surveyLogs, absSurveys, absResponses, careSurveyRows, courseScheduleRows, reminderSettingsRows, surveyReminderRows] = await loadRows(db, rev);
  const snapshotSet = new Set((snapshots.results || []).map(r => r.course_id));
  const processedCourses = courses.results.map(c => {
    const courseGroups = groups.results.filter(g => g.course_id === c.id).map(g => ({
      id: g.id,
      name: g.name,
      allowEdit: !!g.allow_edit,
      editDeadline: g.edit_deadline || '',
      peerEvalOpen: !!g.peer_eval_open,
      peerEvalDeadline: g.peer_eval_deadline || '',
      peerEvalSubmitted: !!g.peer_eval_submitted,
    }));
    const courseStudents = students.results.filter(s => s.course_id === c.id).map(s => ({
      id: s.id, name: s.name, groupId: s.group_id,
      isLeader: !!s.is_leader, isVice: !!s.is_vice, autoAssigned: !!s.auto_assigned,
      peerPenalty: Number(s.peer_penalty) || 0,
      peerComment: s.peer_comment || '',
      password_hash: s.password_hash || '',
      hasCustomPassword: !!s.password_hash,
    }));

    // 計算每位同學的調分結果
    const maxBonusVal = Number(c.max_bonus) > 0 ? Number(c.max_bonus) : 10;
    const courseObj = {
      id: c.id, year: c.year, subject: c.subject,
      groupSize: c.group_size, tolerance: c.tolerance,
      maxBonus: maxBonusVal,
      deadline: c.deadline,
      deadlineAssigned: !!c.deadline_assigned,
      notice: c.notice !== undefined && c.notice !== null ? c.notice : defaultNotice(maxBonusVal),
      noticeTime: c.notice_time || (c.created_at ? new Date(c.created_at + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') : ''),
      hasSnapshot: snapshotSet.has(c.id),
      groups: courseGroups,
      students: courseStudents,
      surveyOrder: parseJsonArray(c.survey_order).map(k => k === 'care' ? 'care:' + DEFAULT_CARE_ID : k),
      absenceBase: Number(c.abs_base) > 0 ? Number(c.abs_base) : 30,
      absenceStep: Number(c.abs_step) > 0 ? Number(c.abs_step) : 15,
    };

    courseStudents.forEach(s => {
      const g = courseGroups.find(x => x.id === s.groupId);
      s.adjustment = calcAdjustment(courseObj, g, s);
    });

    courseObj.attendanceSessions = (attSessions.results || []).filter(x => x.course_id === c.id).map(x => ({
      id: x.id, date: x.date || '', timeSlot: x.time_slot || '', name: x.name || '', createdAt: x.created_at,
    }));
    const today = todayDateStr();
    const hasTodayDaily = courseObj.attendanceSessions.some(x => x.date === today && isDailySession(x));
    if (!hasTodayDaily) {
      courseObj.attendanceSessions.unshift({
        id: `daily-${today}`,
        date: today,
        timeSlot: '',
        name: '一般日常點名',
        isDaily: true,
        createdAt: 0,
      });
    }
    courseObj.attendanceRecords = (attRecords.results || []).filter(x => x.course_id === c.id).map(x => {
      const matchedSt = !x.marked_by_id && x.marked_by_name ? courseObj.students.find(s => s.name === x.marked_by_name) : null;
      return {
        sessionId: x.session_id, studentId: x.student_id, groupId: x.group_id || '', status: x.status,
        markedById: x.marked_by_id || (matchedSt ? matchedSt.id : ''), markedByName: x.marked_by_name || (matchedSt ? matchedSt.name : ''),
        createdAt: x.created_at || x.updated_at, updatedAt: x.updated_at,
      };
    });
    courseObj.attendanceUnlocks = (attUnlocks.results || []).filter(x => x.course_id === c.id).map(x => ({
      sessionId: x.session_id, groupId: x.group_id || '', deadline: x.deadline || '', createdAt: x.created_at,
    }));
    courseObj.attendanceDelegates = (attDelegates.results || []).filter(x => x.course_id === c.id).map(x => ({
      sessionId: x.session_id, groupId: x.group_id, delegateId: x.delegate_id,
      delegateName: x.delegate_name || '', createdAt: x.created_at,
    }));

    const careSubs = (surveySubs.results || []).filter(x => x.course_id === c.id);
    const careLogs = (surveyLogs.results || []).filter(x => x.course_id === c.id);
    courseObj.careSurveys = (careSurveyRows.results || []).filter(x => x.course_id === c.id).map(x => ({
      id: x.id,
      subtitle: x.subtitle || '',
      visible: !!x.visible,
      surveyStart: x.survey_start || '',
      surveyEnd: x.survey_end || '',
      hideUpcoming: !!x.hide_upcoming,
      seq: x.seq || 0,
      submissions: careSubs.filter(r => (r.survey_id || DEFAULT_CARE_ID) === x.id).map(r => ({
        courseId: r.course_id,
        surveyId: x.id,
        studentId: r.student_id,
        category: r.category || '',
        content: r.content || '',
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
      logs: careLogs.filter(r => (r.survey_id || DEFAULT_CARE_ID) === x.id).map(r => ({
        id: r.id,
        courseId: r.course_id,
        surveyId: x.id,
        studentId: r.student_id,
        studentName: r.student_name || '',
        operatorRole: r.operator_role,
        operatorId: r.operator_id,
        operatorName: r.operator_name,
        actionType: r.action_type,
        prevCategory: r.prev_category || '',
        newCategory: r.new_category || '',
        prevContent: r.prev_content || '',
        newContent: r.new_content || '',
        diffSummary: r.diff_summary || '',
        createdAt: r.created_at,
      })),
    }));

    courseObj.absenceSurveys = (absSurveys.results || []).filter(x => x.course_id === c.id).map(x => ({
      id: x.id,
      threshold: Number(x.threshold) || 0,
      subtitle: x.subtitle || '',
      visible: !!x.visible,
      seq: x.seq || 0,
      studentIds: parseJsonArray(x.student_ids),
      createdAt: x.created_at,
    }));
    courseObj.absenceResponses = (absResponses.results || []).filter(x => x.course_id === c.id).map(x => ({
      surveyId: x.survey_id,
      studentId: x.student_id,
      reason: x.reason || '',
      createdAt: x.created_at,
      updatedAt: x.updated_at,
    }));

    /* 點名自動提醒：每週課表（7 天皆補齊，前台表單直接逐列編輯） */
    const scheduleByWeekday = {};
    (courseScheduleRows.results || []).filter(x => x.course_id === c.id).forEach(x => {
      scheduleByWeekday[x.weekday] = { weekday: x.weekday, firstPeriodTime: x.first_period_time || '', enabled: !!x.enabled };
    });
    courseObj.courseSchedule = [0, 1, 2, 3, 4, 5, 6].map(w => scheduleByWeekday[w] || { weekday: w, firstPeriodTime: '', enabled: true });

    const reminderRow = (reminderSettingsRows.results || []).find(x => x.course_id === c.id);
    courseObj.attendanceReminder = {
      enabled: reminderRow ? !!reminderRow.enabled : true,
      message: (reminderRow && reminderRow.message) || '',
      viceMessage: (reminderRow && reminderRow.vice_message) || '',
      offsetMinutes: reminderRow && reminderRow.offset_minutes !== undefined && reminderRow.offset_minutes !== null ? Number(reminderRow.offset_minutes) : 10,
      viceDelayMinutes: reminderRow && reminderRow.vice_delay_minutes !== undefined && reminderRow.vice_delay_minutes !== null ? Number(reminderRow.vice_delay_minutes) : 5,
      startDate: (reminderRow && reminderRow.start_date) || '',
      endDate: (reminderRow && reminderRow.end_date) || '',
      excludedDates: parseJsonArray(reminderRow && reminderRow.excluded_dates),
      lineGroupId: (reminderRow && reminderRow.line_group_id) || '',
      selfCheckin: !!(reminderRow && reminderRow.self_checkin),
      geoLat: (reminderRow && Number(reminderRow.geo_lat)) || 0,
      geoLng: (reminderRow && Number(reminderRow.geo_lng)) || 0,
      geoRadius: (reminderRow && Number(reminderRow.geo_radius)) || 0,
      hasScreenshot: !!(reminderRow && Number(reminderRow.screenshot_len) > 0),
      screenshotName: (reminderRow && reminderRow.screenshot_name) || '',
      updatedAt: (reminderRow && reminderRow.updated_at) || 0,
    };

    /* 提醒管理：問卷提醒（care，每課程一份）／缺曠提醒（absence，每批次一份）自動排程設定 */
    const srsRows = (surveyReminderRows.results || []).filter(x => x.course_id === c.id);
    const careSrs = srsRows.find(x => x.kind === 'care');
    courseObj.surveyReminderSettings = {
      care: { enabled: !!(careSrs && careSrs.enabled), sendTime: (careSrs && careSrs.send_time) || '09:00', channel: (careSrs && careSrs.channel) === 'cadre' ? 'cadre' : 'all', message: (careSrs && careSrs.message) || '' },
      absence: Object.fromEntries(
        srsRows.filter(x => x.kind === 'absence').map(x => [x.survey_id, { enabled: !!x.enabled, sendTime: x.send_time || '09:00', channel: x.channel === 'cadre' ? 'cadre' : 'all', message: x.message || '' }])
      ),
    };

    return courseObj;
  });
  return processedCourses;
}

export const cap = c => Number(c.groupSize) + Number(c.tolerance);
export const minCap = c => Math.max(1, Number(c.groupSize) - Number(c.tolerance));
export const membersOf = (c, gid) => c.students.filter(s => s.groupId === gid);
export const deadlinePassed = c => !!c.deadline && Date.now() > parseDate(c.deadline);

export function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/* 逾時：
   重要分組規則：原始編組不動（不解散人數未達最低門檻之組別），
   僅在分組截止時「執行一次」將剩餘未被挑選者隨機分配至組別並標示自動。
   後續若有成員被釋出，將持續保留在未分配名單中，由組長挑選、老師指派或老師手動按鈕隨機分配。 */
export async function applyDeadline(db, courses) {
  const stmts = [];
  for (const c of courses) {
    if (!deadlinePassed(c) || !c.groups.length) continue;
    // 每個截止時限只會執行一次自動分組，已執行過者直接略過
    if (c.deadlineAssigned) continue;

    c.deadlineAssigned = true;
    stmts.push(db.prepare('UPDATE courses SET deadline_assigned = 1 WHERE id = ?').bind(c.id));

    // 將未分組學生隨機分配至現有組別（優先分配至人數較少的組別）
    const unassigned = c.students.filter(x => !x.groupId);
    if (!unassigned.length) continue;

    for (const s of shuffle(unassigned)) {
      const target = c.groups.slice().sort((a, b) => membersOf(c, a.id).length - membersOf(c, b.id).length)[0];
      if (!target || membersOf(c, target.id).length >= cap(c)) continue;
      s.groupId = target.id;
      s.autoAssigned = true;
      stmts.push(db.prepare('UPDATE students SET group_id = ?, auto_assigned = 1 WHERE course_id = ? AND id = ?')
        .bind(target.id, c.id, s.id));
      stmts.push(makeLogStmt(db, {
        courseId: c.id,
        groupId: target.id,
        groupName: target.name,
        operatorRole: 'system',
        operatorId: 'system',
        operatorName: '系統',
        actionType: 'auto-assign',
        targetId: s.id,
        targetName: s.name,
        detail: `系統於分組截止後，自動將未分組學生 ${s.name} (${s.id}) 分配至「${target.name}」`,
      }));
    }
  }
  if (stmts.length) {
    await db.batch(stmts);
    await markDataChanged(db);
  }
  return courses;
}


export async function teacherHash(db) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('teacher_password').first();
  if (row) return row.value;
  const h = await sha256('clear6');                       // 預設密碼
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('teacher_password', h).run();
  return h;
}

export const nextSeq = async (db, table, courseId) => {
  const r = await db.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM ${table} WHERE course_id = ?`).bind(courseId).first();
  return (r && r.m ? r.m : 0) + 1;
};

/* 學生身分遮罩與不可逆代號推導：
   學生檢視前台時學號遮罩（前三碼 + 星號），
   組長操作改用 ref（以 session secret 推導的不可逆代號）。 */
const maskId = id => String(id).slice(0, 3) + '*'.repeat(Math.max(0, String(id).length - 3));

export async function studentRef(db, env, courseId, id, preloadedKey = null) {
  const k = preloadedKey || await getHmacKey(db, env);
  return (await hmacWithKey(k, 'ref:' + courseId + ':' + id)).slice(0, 16);
}

export async function publicize(db, env, courses, session) {
  const computeTodayDoneGroupIds = (c) => {
    const today = todayDateStr();
    const todaySessionIds = new Set((c.attendanceSessions || []).filter(x => x.date === today).map(x => x.id));
    if (!todaySessionIds.size) return [];
    const recordedByGroup = new Map();
    for (const r of (c.attendanceRecords || [])) {
      if (!todaySessionIds.has(r.sessionId) || !r.groupId) continue;
      if (r.status !== 'present' && r.status !== 'absent') continue;
      if (!recordedByGroup.has(r.groupId)) recordedByGroup.set(r.groupId, new Set());
      recordedByGroup.get(r.groupId).add(r.studentId);
    }
    return (c.groups || [])
      .filter(g => {
        const mates = (c.students || []).filter(s => s.groupId === g.id);
        if (!mates.length) return false;
        const recSet = recordedByGroup.get(g.id);
        return !!recSet && mates.every(m => recSet.has(m.id));
      })
      .map(g => g.id);
  };
  if (session && session.role === 'teacher') {
    const rev = _raw ? _raw.rev : null;
    let recentLogs = _recentLogs && _recentLogs.rev === rev ? _recentLogs.logs : null;
    if (!recentLogs) {
      try {
        const logRows = await db.prepare('SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT 15').all();
        recentLogs = (logRows.results || []).map(mapLog);
        _recentLogs = { rev, logs: recentLogs };
      } catch (_) {}
    }
    const logsByCourse = {};
    for (const log of (recentLogs || [])) {
      if (!logsByCourse[log.courseId]) logsByCourse[log.courseId] = [];
      logsByCourse[log.courseId].push(log);
    }
    return courses.map(c => {
      const groupName = gid => (c.groups.find(g => g.id === gid) || {}).name || '';
      const studentName = sid => (c.students.find(s => s.id === sid) || {}).name || '';
      return {
        ...c,
        students: c.students.map(s => {
          const { password_hash, ...rest } = s;
          return { ...rest, hasCustomPassword: !!password_hash };
        }),
        logs: logsByCourse[c.id] || [],
        attendanceSessions: c.attendanceSessions || [],
        todayAttendanceDoneGroupIds: computeTodayDoneGroupIds(c),
        attendanceRecords: (c.attendanceRecords || []).map(r => {
          const st = c.students.find(s => s.id === r.studentId);
          return { ...r, studentName: st ? st.name : '', groupName: groupName(r.groupId) };
        }),
        attendanceUnlocks: c.attendanceUnlocks || [],
        attendanceDelegates: (c.attendanceDelegates || []).map(d => ({
          ...d,
          delegateName: d.delegateName || studentName(d.delegateId),
          delegateGroupName: groupName((c.students.find(s => s.id === d.delegateId) || {}).groupId),
          groupName: groupName(d.groupId),
        })),
        careSurveys: (c.careSurveys || []).map(b => ({
          ...b,
          done: Object.fromEntries(b.submissions.map(sub => [sub.studentId, sub.updatedAt])),
          submissions: b.submissions.map(sub => {
            const st = c.students.find(s => s.id === sub.studentId);
            const grp = st && st.groupId ? c.groups.find(g => g.id === st.groupId) : null;
            const leader = grp ? c.students.find(s => s.groupId === grp.id && s.isLeader) : null;
            return {
              ...sub,
              studentName: st ? st.name : '',
              groupId: grp ? grp.id : '',
              groupName: grp ? grp.name : '未分組',
              leaderName: leader ? `${leader.name} (${leader.id})` : '（無組長）',
            };
          }),
        })),
        absenceSurveys: (c.absenceSurveys || []).map(sv => ({ ...sv, targets: buildAbsenceTargets(c, sv, x => x) })),
        absenceResponses: (c.absenceResponses || []).map(r => {
          const st = c.students.find(s => s.id === r.studentId);
          const grp = st && st.groupId ? c.groups.find(g => g.id === st.groupId) : null;
          const leader = grp ? c.students.find(s => s.groupId === grp.id && s.isLeader) : null;
          return {
            ...r,
            studentName: st ? st.name : '',
            groupName: grp ? grp.name : '未分組',
            leaderName: leader ? `${leader.name} (${leader.id})` : '（無組長）',
          };
        }),
      };
    });
  }
  const selfId = session && session.role === 'student' ? session.id : null;
  const selfCourse = session && session.courseId;
  const hmacKey = await getHmacKey(db, env);
  const out = [];
  for (const c of courses) {
    const students = [];
    const refById = {};
    for (const s of c.students) {
      const mine = selfId && s.id === selfId && c.id === selfCourse;
      const ref = await studentRef(db, env, c.id, s.id, hmacKey);
      refById[s.id] = ref;
      const { password_hash, ...rest } = s;
      students.push({
        ...rest,
        id: mine ? s.id : maskId(s.id),
        ref,
        peerPenalty: 0,
        peerComment: '',
        adjustment: null,
        hasCustomPassword: !!password_hash,
      });
    }
    const isMine = !!selfId && c.id === selfCourse;
    const careSurveys = (c.careSurveys || []).filter(b => b.visible).map(b => {
      const mySub = isMine && selfId ? b.submissions.find(x => x.studentId === selfId) : null;
      return {
        id: b.id,
        subtitle: b.subtitle,
        visible: b.visible,
        surveyStart: b.surveyStart,
        surveyEnd: b.surveyEnd,
        hideUpcoming: b.hideUpcoming,
        seq: b.seq,
        done: Object.fromEntries(b.submissions.map(sub => [refById[sub.studentId], sub.updatedAt])),
        mySurvey: mySub ? { category: mySub.category, content: mySub.content, createdAt: mySub.createdAt, updatedAt: mySub.updatedAt } : null,
        mySurveyLogs: isMine && selfId ? b.logs.filter(l => l.studentId === selfId) : [],
      };
    });

    const selfGroupId = isMine ? (c.students.find(s => s.id === selfId) || {}).groupId : null;
    const myDelegates = isMine ? (c.attendanceDelegates || []).filter(d => d.delegateId === selfId) : [];
    const delegatedGroupIds = new Set(myDelegates.map(d => d.groupId));
    const visibleGroupIds = new Set([selfGroupId, ...delegatedGroupIds].filter(Boolean));
    const attendanceSessions = c.attendanceSessions || [];
    const groupName = gid => (c.groups.find(g => g.id === gid) || {}).name || '';
    const attendanceRecords = (c.attendanceRecords || [])
      .filter(r => (isMine && visibleGroupIds.has(r.groupId)) || r.status === 'absent')
      .map(r => {
        const st = c.students.find(s => s.id === r.studentId);
        return {
          sessionId: r.sessionId,
          groupId: r.groupId,
          status: r.status,
          markedById: r.markedById || '',
          markedByName: r.markedByName,
          updatedAt: r.updatedAt,
          studentId: r.studentId,
          studentName: st ? st.name : '',
          groupName: groupName(r.groupId),
          ref: refById[r.studentId] || '',
        };
      });
    const attendanceUnlocks = isMine
      ? (c.attendanceUnlocks || []).filter(u => !u.groupId || visibleGroupIds.has(u.groupId))
      : [];
    const attendanceDelegates = isMine
      ? myDelegates.map(d => ({
          sessionId: d.sessionId, groupId: d.groupId,
          groupName: (c.groups.find(g => g.id === d.groupId) || {}).name || '',
        }))
      : [];
    const maskIfOther = id => (isMine && id === selfId) ? id : maskId(id);
    const absenceSurveys = (c.absenceSurveys || []).filter(sv => sv.visible).map(sv => {
      const mineResp = isMine ? (c.absenceResponses || []).find(r => r.surveyId === sv.id && r.studentId === selfId) : null;
      const { studentIds, ...pub } = sv;
      return {
        ...pub,
        isTarget: isMine && studentIds.includes(selfId),
        targets: buildAbsenceTargets(c, sv, maskIfOther),
        myResponse: mineResp ? { reason: mineResp.reason, createdAt: mineResp.createdAt, updatedAt: mineResp.updatedAt } : null,
      };
    });
    const { careSurveys: _care, absenceSurveys: _abs, absenceResponses: _absResp, attendanceReminder: _rem, courseSchedule: _sched, surveyReminderSettings: _srs, ...safeCourse } = c;
    out.push({
      ...safeCourse,
      students,
      attendanceSessions,
      todayAttendanceDoneGroupIds: computeTodayDoneGroupIds(c),
      attendanceRecords,
      attendanceUnlocks,
      attendanceDelegates,
      careSurveys,
      absenceSurveys,
    });
  }
  return out;
}

export async function resolveStudent(db, env, c, key) {
  const direct = c.students.find(s => s.id === key);
  if (direct) return direct;
  const hmacKey = await getHmacKey(db, env);
  for (const s of c.students) {
    if (await studentRef(db, env, c.id, s.id, hmacKey) === key) return s;
  }
  return null;
}

export async function getBulletinPageSize(db) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('bulletin_page_size').first().catch(() => null);
  const n = row ? parseInt(row.value, 10) : 10;
  return (n > 0 && n <= 100) ? n : 10;
}

export const ALLOWED_DASHBOARD_WIDGETS = [
  'absence_leaderboard',
  'care_surveys',
  'absence_surveys',
  'today_attendance',
  'class_summary',
  'course_notice',
];

export const DEFAULT_DASHBOARD_LAYOUT = {
  slots: [
    ['absence_leaderboard'],
    ['care_surveys', 'absence_surveys'],
    [],
    [],
  ],
};

export function sanitizeDashboardLayout(raw) {
  const slots = [[], [], [], []];
  const src = raw && Array.isArray(raw.slots) ? raw.slots : null;
  if (!src) return { slots: DEFAULT_DASHBOARD_LAYOUT.slots.map(a => a.slice()) };
  const seen = new Set();
  for (let i = 0; i < 4; i++) {
    const arr = Array.isArray(src[i]) ? src[i] : [];
    for (const item of arr) {
      const key = String(item || '').trim();
      if (ALLOWED_DASHBOARD_WIDGETS.includes(key) && !seen.has(key)) {
        seen.add(key);
        slots[i].push(key);
      }
    }
  }
  return { slots };
}

/* /api/state 與 action 回應所需的公開設定，合併為 1 次查詢；傳入 rev 時依資料版本快取 */
let _pubSettings = null; // { rev, data }
export async function getPublicSettings(db, withGroupId, rev = null) {
  if (rev !== null && _pubSettings && _pubSettings.rev === rev && (!withGroupId || _pubSettings.data.allGroupId !== undefined)) return _pubSettings.data;
  const rows = (await db.prepare("SELECT key, value FROM settings WHERE key IN ('bulletin_page_size','default_course_id','menu_titles','all_students_line_group_id','public_dashboard_layout')").all().catch(() => ({ results: [] }))).results || [];
  const m = {};
  for (const r of rows) m[r.key] = r.value;
  const n = parseInt(m.bulletin_page_size, 10);
  let menuTitles = {};
  try { const o = m.menu_titles ? JSON.parse(m.menu_titles) : {}; if (o && typeof o === 'object') menuTitles = o; } catch (_) {}
  let publicDashboardLayout = { slots: DEFAULT_DASHBOARD_LAYOUT.slots.map(a => a.slice()) };
  if (m.public_dashboard_layout) {
    try { publicDashboardLayout = sanitizeDashboardLayout(JSON.parse(m.public_dashboard_layout)); } catch (_) {}
  }
  const data = {
    bulletinPageSize: (n > 0 && n <= 100) ? n : 10,
    defaultCourseId: m.default_course_id || '',
    menuTitles,
    publicDashboardLayout,
    allGroupId: withGroupId ? (m.all_students_line_group_id || await getAllStudentsLineGroupId(db)) : undefined,
  };
  if (rev !== null) _pubSettings = { rev, data };
  return data;
}

export async function setPublicDashboardLayout(db, layout) {
  const clean = sanitizeDashboardLayout(layout);
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    .bind('public_dashboard_layout', JSON.stringify(clean)).run();
  _pubSettings = null;
  return clean;
}

export async function getDefaultCourseId(db) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('default_course_id').first().catch(() => null);
  return row ? row.value : '';
}

export async function setDefaultCourseId(db, id) {
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('default_course_id', String(id || '')).run();
}

export async function getMenuTitles(db) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('menu_titles').first().catch(() => null);
  try { const o = row ? JSON.parse(row.value) : {}; return (o && typeof o === 'object') ? o : {}; } catch (_) { return {}; }
}

export async function setMenuTitles(db, titles) {
  const clean = {};
  for (const [k, v] of Object.entries(titles || {})) {
    const key = String(k).slice(0, 40), val = String(v || '').trim().slice(0, 60);
    if (key && val) clean[key] = val;
  }
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('menu_titles', JSON.stringify(clean)).run();
  return clean;
}

export async function setBulletinPageSize(db, size) {
  const n = parseInt(size, 10);
  const val = (n > 0 && n <= 100) ? n : 10;
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('bulletin_page_size', String(val)).run();
  return val;
}

/* ===== 點名自動提醒（LINE 群組訊息） ===== */
export const DEFAULT_REMINDER_MESSAGE = '提醒各組組長點名，若組長不在請副組長點名';
export const WEEKDAY_LABELS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024; // 課表截圖僅供老師參考顯示，4MB 已足夠一般手機截圖

export function isValidHm(hm) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(hm || ''));
}

/* 將 "HH:MM" 加上（可為負）分鐘數，溢出以 24 小時制回捲 */
export function addMinutesToHm(hm, minutes) {
  const m = String(hm).match(/^(\d{1,2}):(\d{1,2})$/);
  if (!m) return hm;
  let total = (parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + (parseInt(minutes, 10) || 0)) % 1440;
  if (total < 0) total += 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function hmToMinutes(hm) {
  const m = String(hm).match(/^(\d{1,2}):(\d{1,2})$/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : NaN;
}

/* Cron 每 5 分鐘觸發一次；判斷視窗需 >= cron 間隔，才不會漏掉落在兩次觸發之間的目標時間 */
const REMINDER_CHECK_WINDOW_MINUTES = 5;

/* 以 Worker Secret（LINE_CHANNEL_ACCESS_TOKEN）推送文字訊息給指定 LINE 使用者／群組 */
export async function sendLinePush(env, to, text, mentionUserIds = []) {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN（請於 Cloudflare Worker 以 wrangler secret put 設定）');
  if (!to) throw new Error('缺少 LINE 目標 ID（群組或使用者 ID）');
  /* 有要 tag 的人時改用 textV2：文字中的 {m0}{m1}… 會被替換為 @mention */
  const message = mentionUserIds.length
    ? {
      type: 'textV2',
      text: String(text || ''),
      substitution: Object.fromEntries(mentionUserIds.map((uid, i) => [`m${i}`, { type: 'mention', mentionee: { type: 'user', userId: uid } }])),
    }
    : { type: 'text', text: String(text || '').slice(0, 2000) };
  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ to, messages: [message] }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LINE 推送失敗 (${res.status})：${body.slice(0, 300)}`);
  }
}

/* LINE textV2 單則訊息最多 20 個 mention，超過時分批多則發送 */
export async function pushWithMentions(env, to, head, users, tail = '') {
  const MAX = 20;
  if (!users.length) return sendLinePush(env, to, [head, tail].filter(Boolean).join('\n'));
  for (let i = 0; i < users.length; i += MAX) {
    const chunk = users.slice(i, i + MAX);
    const tags = chunk.map((_, k) => `{m${k}}`).join(' ');
    const last = i + MAX >= users.length;
    await sendLinePush(env, to, [i === 0 ? head : '', tags, last ? tail : ''].filter(Boolean).join('\n'), chunk.map(u => u.line_user_id));
  }
}

/* 解析全體群組 ID（優先讀取老師後台「提醒管理 → LINE 群組 ID 設定」之集中設定，
   否則退回輔導班設定，最後退回預設值 Cd8481a3f8963504dc26a723af6020068）
   規定：除了幹部點名外，輔導班、問卷、缺曠提醒、全班綁定教學等全體通知一律發送於全體群組 */
export async function getAllStudentsLineGroupId(db) {
  const settingRow = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('all_students_line_group_id').first().catch(() => null);
  if (settingRow && settingRow.value) return settingRow.value;
  const b1Row = await db.prepare('SELECT line_group_id FROM attendance_reminder_settings WHERE course_id = ?').bind(SELF_CHECKIN_COURSE_ID).first().catch(() => null);
  if (b1Row && b1Row.line_group_id) return b1Row.line_group_id;
  const directRow = await db.prepare('SELECT line_group_id FROM attendance_reminder_settings WHERE line_group_id = ?').bind('Cd8481a3f8963504dc26a723af6020068').first().catch(() => null);
  if (directRow && directRow.line_group_id) return directRow.line_group_id;
  return 'Cd8481a3f8963504dc26a723af6020068';
}

/* 老師後台「提醒管理 → LINE 群組 ID 設定」儲存全體群組 ID；同步寫入輔導班設定以維持舊表單一致顯示 */
export async function setAllStudentsLineGroupId(db, groupId) {
  const clean = String(groupId || '').trim();
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('all_students_line_group_id', clean).run();
  await upsertReminderSettings(db, SELF_CHECKIN_COURSE_ID, { line_group_id: clean });
  return clean;
}

/* 提醒管理：集中記錄每一次 LINE 推播（供老師查詢與刪除），記錄失敗不影響原推播流程 */
export async function logLinePush(db, { courseId = '', kind = '', channel = '', groupId = '', summary = '', message = '', status = 'ok' } = {}) {
  try {
    await db.prepare(`
      INSERT INTO line_push_log (course_id, kind, channel, target_group_id, summary, message, status, created_at)
      VALUES (?,?,?,?,?,?,?,?)
    `).bind(String(courseId || ''), String(kind || ''), String(channel || ''), String(groupId || ''), String(summary || '').slice(0, 500), String(message || '').slice(0, 2000), status, Date.now()).run();
  } catch (_) {
    try {
      await db.prepare(`
        INSERT INTO line_push_log (course_id, kind, channel, target_group_id, summary, status, created_at)
        VALUES (?,?,?,?,?,?,?)
      `).bind(String(courseId || ''), String(kind || ''), String(channel || ''), String(groupId || ''), String(summary || '').slice(0, 500), status, Date.now()).run();
    } catch (_) {}
  }
}

export async function listLinePushLogs(db, limit = 200) {
  const rows = (await db.prepare('SELECT * FROM line_push_log ORDER BY created_at DESC LIMIT ?').bind(limit).all().catch(() => ({ results: [] }))).results || [];
  return rows.map(r => ({
    id: r.id, courseId: r.course_id, kind: r.kind, channel: r.channel,
    targetGroupId: r.target_group_id, summary: r.summary, message: r.message || '', status: r.status, createdAt: r.created_at,
  }));
}

export async function deleteLinePushLog(db, id) {
  await db.prepare('DELETE FROM line_push_log WHERE id = ?').bind(id).run();
}

export async function clearLinePushLogs(db) {
  await db.prepare('DELETE FROM line_push_log').run();
}

/* 提醒管理：問卷提醒（生活關懷問卷）／缺曠提醒（缺曠原因調查）自動排程設定 */
export async function getSurveyReminderSettings(db, courseId, kind, surveyId = '') {
  return db.prepare('SELECT * FROM survey_reminder_settings WHERE course_id = ? AND kind = ? AND survey_id = ?').bind(courseId, kind, surveyId).first();
}

export async function upsertSurveyReminderSettings(db, courseId, kind, surveyId, patch) {
  const existing = await getSurveyReminderSettings(db, courseId, kind, surveyId);
  const next = {
    enabled: existing ? existing.enabled : 0,
    send_time: existing ? existing.send_time : '09:00',
    channel: existing && existing.channel === 'cadre' ? 'cadre' : 'all',
    message: patch.message !== undefined ? String(patch.message || '') : (existing ? (existing.message || '') : ''),
    ...patch,
    updated_at: Date.now(),
  };
  await db.prepare(`
    INSERT INTO survey_reminder_settings (course_id, kind, survey_id, enabled, send_time, updated_at, channel, message)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(course_id, kind, survey_id) DO UPDATE SET
      enabled = excluded.enabled, send_time = excluded.send_time, updated_at = excluded.updated_at, channel = excluded.channel, message = excluded.message
  `).bind(courseId, kind, surveyId, next.enabled, next.send_time, next.updated_at, next.channel, next.message).run();
  return next;
}

/* 解析問卷／缺曠提醒的發送管道：'cadre' → 該課程幹部群組 ID；其餘（預設）→ 全體群組 ID */
async function resolveSurveyReminderTarget(db, courseId, kind, surveyId) {
  const st = await getSurveyReminderSettings(db, courseId, kind, surveyId).catch(() => null);
  if (st && st.channel === 'cadre') return { channel: 'cadre', groupId: await getCadreLineGroupId(db, courseId), label: '幹部群組', field: 'LINE 群組 ID(幹部)' };
  return { channel: 'all', groupId: await getAllStudentsLineGroupId(db), label: '全體群組', field: 'LINE 群組 ID(全體)' };
}

/* 解析幹部群組 ID（預設 C9525fed4991dc073e4d01be5ec874510，或由一般班級點名提醒設定取得）
   規定：幹部點名（組長／副組長點名提醒）專用 */
export async function getCadreLineGroupId(db, courseId) {
  const row = await db.prepare('SELECT line_group_id FROM attendance_reminder_settings WHERE course_id = ?').bind(courseId).first().catch(() => null);
  if (row && row.line_group_id) return row.line_group_id;
  return 'C9525fed4991dc073e4d01be5ec874510';
}

/* 老師後台「輸入地址→帶入座標」：呼叫 OpenStreetMap Nominatim 免金鑰地理編碼服務。
   台灣門牌（如「…路2號」）常查無完整結果，此時退回路名層級座標（較不精確但仍可供半徑比對使用，並以 approx 標示）。 */
async function nominatimSearch(query) {
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&accept-language=zh-TW&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { 'user-agent': 'groupmyclass-attendance-geocoder (https://groupmyclass.clare8628.workers.dev)' } });
  if (!res.ok) throw new Error(`地址查詢失敗 (${res.status})，請稍後再試`);
  const list = await res.json().catch(() => []);
  return Array.isArray(list) ? list[0] : null;
}

export async function geocodeAddress(address) {
  const q = String(address || '').trim();
  if (!q) throw new Error('請輸入地址');
  let hit = await nominatimSearch(q);
  let approx = false;
  if (!hit) {
    const simplified = q.replace(/\d+[\-\d]*號.*$/, '').trim();
    if (simplified && simplified !== q) {
      hit = await nominatimSearch(simplified);
      approx = !!hit;
    }
  }
  const lat = hit && Number(hit.lat), lng = hit && Number(hit.lon);
  if (!hit || !Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('查無此地址，請改用更完整的地址，或改按「以目前位置設為教室」');
  return { lat, lng, display: hit.display_name || q, approx };
}

export function validateScreenshotDataUrl(dataUrl) {
  const m = /^data:image\/png;base64,([a-zA-Z0-9+/=]+)$/.exec(String(dataUrl || '').trim());
  if (!m) throw new Error('課表截圖僅支援 PNG 格式');
  const base64 = m[1];
  const approxBytes = Math.floor(base64.length * 3 / 4);
  if (approxBytes > MAX_SCREENSHOT_BYTES) throw new Error('課表截圖檔案過大，請控制在 4MB 以內');
  return base64;
}

/* 老師後台：讀取／寫入單一課程之點名自動提醒設定（含截圖，供上傳與下載端點直接存取） */
export async function getReminderSettingsRow(db, courseId) {
  return db.prepare('SELECT * FROM attendance_reminder_settings WHERE course_id = ?').bind(courseId).first();
}

export async function upsertReminderSettings(db, courseId, patch) {
  const existing = await getReminderSettingsRow(db, courseId);
  const next = {
    enabled: existing ? existing.enabled : 1,
    message: existing ? existing.message : '',
    vice_message: existing ? (existing.vice_message || '') : '',
    offset_minutes: existing ? existing.offset_minutes : 10,
    vice_delay_minutes: existing && existing.vice_delay_minutes !== undefined && existing.vice_delay_minutes !== null ? existing.vice_delay_minutes : 5,
    start_date: existing && existing.start_date ? existing.start_date : '',
    end_date: existing && existing.end_date ? existing.end_date : '',
    excluded_dates: existing && existing.excluded_dates ? existing.excluded_dates : '[]',
    line_group_id: existing ? existing.line_group_id : '',
    self_checkin: existing && existing.self_checkin ? 1 : 0,
    geo_lat: existing && existing.geo_lat ? existing.geo_lat : 0,
    geo_lng: existing && existing.geo_lng ? existing.geo_lng : 0,
    geo_radius: existing && existing.geo_radius ? existing.geo_radius : 0,
    screenshot: existing ? existing.screenshot : '',
    screenshot_name: existing ? existing.screenshot_name : '',
    ...patch,
    updated_at: Date.now(),
  };
  await db.prepare(`
    INSERT INTO attendance_reminder_settings (course_id, enabled, message, vice_message, offset_minutes, vice_delay_minutes, start_date, end_date, excluded_dates, line_group_id, screenshot, screenshot_name, updated_at, self_checkin, geo_lat, geo_lng, geo_radius)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(course_id) DO UPDATE SET
      enabled = excluded.enabled, message = excluded.message, vice_message = excluded.vice_message, offset_minutes = excluded.offset_minutes, vice_delay_minutes = excluded.vice_delay_minutes,
      start_date = excluded.start_date, end_date = excluded.end_date, excluded_dates = excluded.excluded_dates,
      line_group_id = excluded.line_group_id, screenshot = excluded.screenshot, screenshot_name = excluded.screenshot_name,
      updated_at = excluded.updated_at, self_checkin = excluded.self_checkin,
      geo_lat = excluded.geo_lat, geo_lng = excluded.geo_lng, geo_radius = excluded.geo_radius
  `).bind(courseId, next.enabled, next.message, next.vice_message, next.offset_minutes, next.vice_delay_minutes, next.start_date, next.end_date, next.excluded_dates, next.line_group_id, next.screenshot, next.screenshot_name, next.updated_at, next.self_checkin, next.geo_lat, next.geo_lng, next.geo_radius).run();
  return next;
}

/* LINE Webhook：驗證官方帳號後台設定之 Channel Secret 簽章（HMAC-SHA256, base64） */
export async function verifyLineSignature(env, rawBody, signature) {
  if (!env.LINE_CHANNEL_SECRET || !signature) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.LINE_CHANNEL_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  return btoa(String.fromCharCode(...new Uint8Array(sig))) === signature;
}

/* 老師將 LINE Bot 加入班級群組時，於群組內回覆該群組 ID，方便老師複製貼到「點名自動提醒」設定 */
export async function replyLineMessage(env, replyToken, text) {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN || !replyToken) return;
  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    body: JSON.stringify({ replyToken, messages: [{ type: 'text', text: String(text || '').slice(0, 2000) }] }),
  });
  if (!res.ok) console.error('LINE reply failed', res.status, await res.text());
}

/* 依 (course_id) 取出所有組長／副組長，並依 group_id 分組，各自帶出是否已綁定 LINE（全域綁定檢查） */
async function groupLeadersByGroup(db, courseId) {
  const rows = (await db.prepare(`
    SELECT s.id AS id, s.name AS name, s.group_id AS group_id, s.is_leader AS is_leader, s.is_vice AS is_vice, lb.line_user_id AS line_user_id
    FROM students s
    LEFT JOIN (
      SELECT student_id, line_user_id, MAX(created_at) AS bound_at
      FROM line_bindings
      GROUP BY student_id
    ) lb ON lb.student_id = s.id
    WHERE s.course_id = ? AND (s.is_leader = 1 OR s.is_vice = 1) AND s.group_id != ''
  `).bind(courseId).all().catch(() => ({ results: [] }))).results || [];
  const byGroup = new Map();
  for (const r of rows) {
    const g = byGroup.get(r.group_id) || {};
    if (r.is_leader) g.leader = r; else g.vice = r;
    byGroup.set(r.group_id, g);
  }
  return byGroup;
}

/* 找出當天尚未完成點名的組長與副組長：該組在當天任何點名時段（含虛擬的 daily-日期）皆無點名紀錄即視為未完成。
   stage='leader'（第一次提醒）：優先私訊已綁定的組長；若組長未綁定但副組長已綁定則改為副組長。
   stage='vice'（組長逾時仍未點名的再提醒）：私訊該組副組長協助點名。 */
async function findPendingLeaders(db, courseId, dateStr, stage = 'leader') {
  await ensureSchema(db);
  const byGroup = await groupLeadersByGroup(db, courseId);
  const hasLeaders = [...byGroup.values()].some(g => g.leader);
  if (!hasLeaders) return { hasLeaders: false, leaders: [] };
  const done = new Set(((await db.prepare(`
    SELECT DISTINCT group_id FROM attendance_records
    WHERE course_id = ? AND (session_id = ? OR session_id IN (SELECT id FROM attendance_sessions WHERE course_id = ? AND date = ?))
  `).bind(courseId, `daily-${dateStr}`, courseId, dateStr).all().catch(() => ({ results: [] }))).results || []).map(r => r.group_id));
  const pending = [];
  for (const [groupId, g] of byGroup) {
    if (!g.leader || done.has(groupId)) continue;
    const groupName = String(groupId).replace(/^g_/, '');
    const leaderBound = !!g.leader.line_user_id;
    const viceBound = !!(g.vice && g.vice.line_user_id);
    if (stage === 'vice') {
      if (viceBound) {
        pending.push({ name: g.vice.name, lineUserId: g.vice.line_user_id, groupName, role: '副組長' });
      } else {
        pending.push({ name: (g.vice && g.vice.name) || '未設定副組長', lineUserId: '', groupName, role: '副組長（未綁定）' });
      }
    } else if (leaderBound) {
      pending.push({ name: g.leader.name, lineUserId: g.leader.line_user_id, groupName, role: '組長' });
    } else if (viceBound) {
      pending.push({ name: g.vice.name, lineUserId: g.vice.line_user_id, groupName, role: '副組長（代理）' });
    } else {
      pending.push({ name: [g.leader, g.vice].filter(Boolean).map(x => x.name).join('／'), lineUserId: '', groupName, role: '未綁定' });
    }
  }
  return { hasLeaders: true, leaders: pending };
}

/* LINE 內輸入「綁定 學號」：將發言者 LINE userId 對應到學生。
   開放全體學生綁定（不論學生在何課程、或在哪個已加入群組／私訊中輸入），
   系統會將該學號在所有修課課程（以及當前群組對應課程）皆完成綁定。 */
export async function bindLineLeader(db, groupId, lineUserId, studentId) {
  await ensureSchema(db);
  const cleanId = (studentId || '').trim();
  if (!cleanId) return '請輸入學號，例如：綁定 41461D01';

  // 1. 在全系統學生名單中查詢該學生（支援大小寫不分）
  let studentRows = (await db.prepare(`
    SELECT s.course_id, s.id, s.name, c.year, c.subject
    FROM students s
    LEFT JOIN courses c ON c.id = s.course_id
    WHERE UPPER(s.id) = UPPER(?)
  `).bind(cleanId).all().catch(() => ({ results: [] }))).results || [];

  // 若精確比對無結果，嘗試 0 與 O 混淆容錯（例如 41461DO1 自動比對 41461D01）
  if (!studentRows.length && /[O0]/i.test(cleanId)) {
    studentRows = (await db.prepare(`
      SELECT s.course_id, s.id, s.name, c.year, c.subject
      FROM students s
      LEFT JOIN courses c ON c.id = s.course_id
      WHERE REPLACE(UPPER(s.id), 'O', '0') = REPLACE(UPPER(?), 'O', '0')
    `).bind(cleanId).all().catch(() => ({ results: [] }))).results || [];
  }

  if (!studentRows.length) {
    return `找不到學號「${cleanId}」。\n請確認學號是否正確（數字「0」請勿輸入為英文字母「O」）。若仍找不到，請洽老師確認是否已加入學生名單。`;
  }

  // 取得正確的學生學號與姓名
  const canonicalId = studentRows[0].id;
  const studentName = studentRows[0].name;

  // 取得當前群組設定（若有）
  let currentCourseId = null;
  if (groupId) {
    const setting = await db.prepare('SELECT course_id FROM attendance_reminder_settings WHERE line_group_id = ?').bind(groupId).first().catch(() => null);
    if (setting && setting.course_id) {
      currentCourseId = setting.course_id;
    }
  }

  // 收集所有需要綁定的 course_id：
  // 包含學生修讀的所有課程，以及當前群組所對應的課程
  const targetCourseIds = new Set(studentRows.map(r => r.course_id));
  if (currentCourseId) {
    targetCourseIds.add(currentCourseId);
  }

  const now = Date.now();
  for (const cid of targetCourseIds) {
    await db.prepare('INSERT OR REPLACE INTO line_bindings (course_id, student_id, line_user_id, created_at) VALUES (?, ?, ?, ?)')
      .bind(cid, canonicalId, lineUserId, now).run().catch(e => console.error('bind error', cid, canonicalId, e));
  }

  // 若在 1 對 1 私訊中綁定，直接登記為 friend
  if (!groupId) {
    await recordLineUserStatus(db, lineUserId, 'friend');
    return `${studentName}（${canonicalId}）已成功綁定 LINE！\n您已設定完成，日後系統將透過此 1 對 1 私訊即時為您送達課堂點名與重要提醒。`;
  }

  return `${studentName}（${canonicalId}）已成功綁定 LINE！\n\n💡 溫馨提醒：請務必點擊課堂小幫手頭像加為好友，才能正常接收 1 對 1 個人點名與缺曠提醒喔！`;
}

/* 查詢 LINE 使用者 Profile（確認是否已加好友或已封鎖） */
export async function getLineUserProfile(env, lineUserId) {
  if (!env || !env.LINE_CHANNEL_ACCESS_TOKEN || !lineUserId) return null;
  const res = await fetch(`https://api.line.me/v2/bot/profile/${encodeURIComponent(lineUserId)}`, {
    headers: { authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (res.status === 200) {
    const data = await res.json().catch(() => null);
    return data ? { ...data, status: 'friend' } : null;
  }
  if (res.status === 404) {
    return { status: 'blocked' };
  }
  return null;
}

/* 查詢 LINE 官方帳號 Bot 自身資訊（取得 basicId 與加好友網址） */
export async function getLineBotInfo(env) {
  if (!env || !env.LINE_CHANNEL_ACCESS_TOKEN) return null;
  const res = await fetch('https://api.line.me/v2/bot/info', {
    headers: { authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data) return null;
  const basicId = data.basicId || '';
  const addFriendUrl = basicId ? `https://line.me/R/ti/p/${encodeURIComponent(basicId)}` : '';
  return {
    basicId,
    displayName: data.displayName || '',
    pictureUrl: data.pictureUrl || '',
    addFriendUrl,
  };
}

/* 查詢 LINE Messaging API 本月免費訊息額度與已使用則數 */
export async function getLineMessageQuota(env) {
  if (!env || !env.LINE_CHANNEL_ACCESS_TOKEN) return null;
  try {
    const auth = { authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` };
    const [quotaRes, consRes] = await Promise.all([
      fetch('https://api.line.me/v2/bot/message/quota', { headers: auth }),
      fetch('https://api.line.me/v2/bot/message/quota/consumption', { headers: auth }),
    ]);
    if (!quotaRes.ok || !consRes.ok) {
      console.error('getLineMessageQuota failed', quotaRes.status, consRes.status);
      return null;
    }
    const quotaData = await quotaRes.json().catch(() => null);
    const consData = await consRes.json().catch(() => null);
    if (!quotaData || !consData) return null;
    const limit = quotaData.type === 'limited' ? quotaData.value : -1;
    const used = consData.totalUsage || 0;
    const remaining = limit >= 0 ? Math.max(0, limit - used) : -1;
    return {
      type: quotaData.type,
      limit,
      used,
      remaining,
    };
  } catch (err) {
    console.error('getLineMessageQuota error', err);
    return null;
  }
}

export async function getTeacherLineUserId(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'teacher_line_user_id'").first().catch(() => null);
  return row ? row.value : '';
}

export async function setTeacherLineUserId(db, lineUserId) {
  const clean = String(lineUserId || '').trim();
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('teacher_line_user_id', ?)").bind(clean).run();
  return clean;
}

/* 記錄或更新 LINE 使用者好友與封鎖狀態 */
export async function recordLineUserStatus(db, lineUserId, status, displayName = '', pictureUrl = '') {
  if (!lineUserId) return;
  const now = Date.now();
  await db.prepare(`
    INSERT INTO line_users (line_user_id, status, display_name, picture_url, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(line_user_id) DO UPDATE SET
      status = excluded.status,
      display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE line_users.display_name END,
      picture_url = CASE WHEN excluded.picture_url != '' THEN excluded.picture_url ELSE line_users.picture_url END,
      updated_at = excluded.updated_at
  `).bind(lineUserId, status, displayName || '', pictureUrl || '', now).run().catch(e => console.error('recordLineUserStatus error', e));
}

/* 老師後台：列出 LINE 綁定狀態（逐人，已綁定／未綁定）＋統計。
   目前已升級為所有學生成員皆需綁定：
   - 當 courseId 為 'all' 或未指定時，直接列出全校／全體學生名單（共 64 位）；
   - 當指定特定課程時，列出該課程學生名單。
   只要該學生在系統內任一處綁定過 LINE，即算已綁定。 */
export async function listAttendanceBindings(db, courseId, botInfo = null) {
  await ensureSchema(db);
  const isAll = !courseId || courseId === 'all';
  const query = isAll ? `
      SELECT s.id AS id, s.name AS name,
             MAX(CASE WHEN s.course_id != ? THEN s.group_id ELSE '' END) AS group_id,
             MAX(CASE WHEN s.course_id != ? THEN s.is_leader ELSE 0 END) AS is_leader,
             MAX(CASE WHEN s.course_id != ? THEN s.is_vice ELSE 0 END) AS is_vice,
             lb.line_user_id AS line_user_id, lb.bound_at AS bound_at,
             lu.status AS friend_status, lu.display_name AS line_display_name, lu.picture_url AS line_picture_url
      FROM students s
      LEFT JOIN (
        SELECT student_id, line_user_id, MAX(created_at) AS bound_at
        FROM line_bindings
        GROUP BY student_id
      ) lb ON lb.student_id = s.id
      LEFT JOIN line_users lu ON lu.line_user_id = lb.line_user_id
      GROUP BY s.id
      ORDER BY s.id
    ` : `
      SELECT s.id AS id, s.name AS name, s.group_id AS group_id, s.is_leader AS is_leader, s.is_vice AS is_vice,
             lb.line_user_id AS line_user_id, lb.bound_at AS bound_at,
             lu.status AS friend_status, lu.display_name AS line_display_name, lu.picture_url AS line_picture_url
      FROM students s
      LEFT JOIN (
        SELECT student_id, line_user_id, MAX(created_at) AS bound_at
        FROM line_bindings
        GROUP BY student_id
      ) lb ON lb.student_id = s.id
      LEFT JOIN line_users lu ON lu.line_user_id = lb.line_user_id
      WHERE s.course_id = ?
      ORDER BY s.group_id, s.is_leader DESC, s.seq, s.id
    `;
  const stmt = isAll
    ? db.prepare(query).bind(SELF_CHECKIN_COURSE_ID, SELF_CHECKIN_COURSE_ID, SELF_CHECKIN_COURSE_ID)
    : db.prepare(query).bind(courseId);
  const rows = (await stmt.all().catch(() => ({ results: [] }))).results || [];
  const toItem = r => {
    const isBound = !!r.line_user_id;
    return {
      id: r.id,
      name: r.name,
      groupName: r.group_id ? String(r.group_id).replace(/^g_/, '') : '',
      role: r.is_leader ? '組長' : r.is_vice ? '副組長' : '',
      boundAt: isBound ? (r.bound_at || 0) : 0,
      exemptViaB1: false,
      isBound,
      lineUserId: r.line_user_id || '',
      friendStatus: isBound ? (r.friend_status || 'unknown') : 'unbound',
      lineDisplayName: r.line_display_name || '',
      linePictureUrl: r.line_picture_url || '',
    };
  };
  const items = rows.map(toItem);
  const bound = items.filter(x => x.isBound);
  const unbound = items.filter(x => !x.isBound);
  const friendCount = bound.filter(x => x.friendStatus === 'friend').length;
  const blockedCount = bound.filter(x => x.friendStatus === 'blocked').length;
  const unknownCount = bound.filter(x => x.friendStatus === 'unknown').length;
  return {
    bound,
    unbound,
    total: items.length,
    boundCount: bound.length,
    unboundCount: unbound.length,
    friendCount,
    blockedCount,
    unknownCount,
    botInfo: botInfo || undefined,
  };
}

/* 老師後台：在線檢測並同步所有已綁定學生的 LINE 好友／封鎖狀態 */
export async function verifyLineFriends(db, env, courseId) {
  await ensureSchema(db);
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) {
    throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN，無法查詢 LINE 好友狀態');
  }

  const isAll = !courseId || courseId === 'all';
  const query = isAll ? `
    SELECT DISTINCT lb.line_user_id
    FROM line_bindings lb
    WHERE lb.line_user_id != ''
  ` : `
    SELECT DISTINCT lb.line_user_id
    FROM students s
    JOIN line_bindings lb ON lb.student_id = s.id
    WHERE s.course_id = ? AND lb.line_user_id != ''
  `;

  const rows = (await (isAll ? db.prepare(query).all() : db.prepare(query).bind(courseId).all()).catch(() => ({ results: [] }))).results || [];
  const userIds = rows.map(r => r.line_user_id).filter(Boolean);

  let verifiedCount = 0;
  let friendCount = 0;
  let blockedCount = 0;

  // 分批併行查詢（每批 5 個），兼顧效能並避免觸發 CF Worker 子請求上限
  const CHUNK_SIZE = 5;
  for (let i = 0; i < userIds.length; i += CHUNK_SIZE) {
    const chunk = userIds.slice(i, i + CHUNK_SIZE);
    await Promise.allSettled(chunk.map(async uid => {
      try {
        const prof = await getLineUserProfile(env, uid);
        if (prof && prof.status === 'friend') {
          await recordLineUserStatus(db, uid, 'friend', prof.displayName, prof.pictureUrl);
          friendCount++;
        } else if (prof && prof.status === 'blocked') {
          await recordLineUserStatus(db, uid, 'blocked');
          blockedCount++;
        }
        verifiedCount++;
      } catch (err) {
        console.error('verify friend error for', uid, err);
      }
    }));
  }

  const botInfo = await getLineBotInfo(env).catch(() => null);
  const bindings = await listAttendanceBindings(db, courseId, botInfo);

  return {
    verifiedCount,
    friendCount,
    blockedCount,
    botInfo,
    bindings,
  };
}

/* 老師後台按鈕「發送全班綁定教學訊息」：
   依規定，全班綁定教學訊息發送至 LINE 群組 ID(全體)（Cd8481a3f8963504dc26a723af6020068），通知尚未綁定的全班同學。 */
export async function sendLineBindingInstructions(db, env, courseId) {
  await ensureSchema(db);
  const targetGroupId = await getAllStudentsLineGroupId(db);
  if (!targetGroupId) throw new Error('請先設定 LINE 群組 ID(全體)');
  const { unbound } = await listAttendanceBindings(db, courseId || 'all');
  if (!unbound.length) return { sent: false, detail: '全體學生皆已綁定，不需發送' };
  const text = [
    '【LINE 綁定提醒】請尚未綁定 LINE 的同學，在本群組輸入「綁定 學號」完成綁定（例如：綁定 41461D01），之後點名提醒、問卷與缺曠通知才能標記到您：',
    unbound.map(x => `${x.name}（${x.id}）`).join('、'),
  ].join('\n');
  await sendLinePush(env, targetGroupId, text);
  await logLinePush(db, { courseId: courseId || 'all', kind: 'binding-instructions', channel: 'all', groupId: targetGroupId, summary: `發送 LINE 綁定教學訊息，通知 ${unbound.length} 人尚未綁定` });
  return { sent: true, detail: `已推播至全體群組，通知 ${unbound.length} 人尚未綁定` };
}

/* 老師後台 / 排程：以 1 對 1 私訊推播「生活關懷問卷填寫提醒」給未填寫的學生（節省群組推播額度） */
export async function sendCareSurveyReminder(db, env, courseId) {
  await ensureSchema(db);

  const c = await db.prepare('SELECT id, year, subject, care_subtitle FROM courses WHERE id = ?').bind(courseId).first();
  if (!c) throw new Error('課程不存在');

  const allStudents = (await db.prepare('SELECT id, name FROM students WHERE course_id = ? ORDER BY seq, id').bind(courseId).all()).results || [];
  const submittedRows = (await db.prepare('SELECT student_id FROM survey_submissions WHERE course_id = ?').bind(courseId).all()).results || [];
  const submittedIds = new Set(submittedRows.map(r => r.student_id));

  const pending = allStudents.filter(s => !submittedIds.has(s.id));
  if (!pending.length) return { sent: false, detail: '全班同學皆已完成生活關懷問卷，不需發送' };

  const boundRows = (await db.prepare('SELECT student_id, line_user_id FROM line_bindings GROUP BY student_id').all()).results || [];
  const bindings = new Map(boundRows.map(r => [r.student_id, r.line_user_id]));

  const bound = [];
  const unbound = [];
  for (const s of pending) {
    const lineUserId = bindings.get(s.id);
    if (lineUserId) bound.push({ id: s.id, name: s.name, line_user_id: lineUserId });
    else unbound.push(s);
  }

  if (!bound.length) {
    return { sent: false, detail: `未填寫同學皆未綁定 LINE（${unbound.map(s => s.name).join('、')} 共 ${unbound.length} 人），無法發送 1 對 1 私訊` };
  }

  const courseTitle = [c.year, c.subject].filter(Boolean).join(' ') || c.id;
  const careSrs = await getSurveyReminderSettings(db, courseId, 'care', '').catch(() => null);
  const careMsg = (careSrs && careSrs.message && careSrs.message.trim()) || '您尚未填寫生活關懷問卷，請儘速登入系統完成填寫。';
  let sentCount = 0, failCount = 0;
  const errors = [], sentNames = [];
  let sampleCareText = '';
  for (const s of bound) {
    const text = [
      `【${courseTitle}】生活關懷問卷填寫提醒`,
      `${s.name} 同學您好：`,
      careMsg,
      `問卷填寫網址：https://groupmyclass.clare8628.workers.dev/`,
    ].join('\n');
    if (!sampleCareText) sampleCareText = text;
    try {
      await sendLinePush(env, s.line_user_id, text);
      sentCount++;
      sentNames.push(s.name);
    } catch (err) {
      failCount++;
      errors.push(`${s.name}(${err.message || err})`);
    }
  }

  const detail = `生活關懷問卷 1 對 1 私訊送出 ${sentCount} 人` + (sentNames.length ? `（${sentNames.join('、')}）` : '') + (failCount ? `、失敗 ${failCount} 人(${errors.join(';')})` : '') + (unbound.length ? `、未綁定 ${unbound.length} 人` : '');
  const status = failCount === 0 ? 'ok' : (sentCount > 0 ? 'partial' : 'error');

  await logLinePush(db, {
    courseId,
    kind: 'survey-care',
    channel: 'direct',
    groupId: '1對1私訊',
    summary: detail,
    message: sampleCareText,
    status,
  });

  return {
    sent: sentCount > 0,
    detail,
  };
}

/* 老師後台 / 排程：以 1 對 1 私訊推播「缺曠原因調查填寫提醒」給缺曠嚴重尚未填寫的學生（節省群組推播額度） */
export async function sendAbsenceSurveyReminder(db, env, courseId, surveyId) {
  await ensureSchema(db);

  const sv = await db.prepare('SELECT id, subtitle, student_ids, threshold FROM absence_surveys WHERE course_id = ? AND id = ?').bind(courseId, surveyId).first();
  if (!sv) throw new Error('缺曠調查問卷不存在');

  let targetStudentIds = [];
  try { targetStudentIds = JSON.parse(sv.student_ids || '[]'); } catch (_) {}
  if (!targetStudentIds.length) return { sent: false, detail: '此缺曠調查問卷尚未選擇需填寫的學生名單' };

  const answeredRows = (await db.prepare('SELECT student_id FROM absence_responses WHERE course_id = ? AND survey_id = ?').bind(courseId, surveyId).all()).results || [];
  const answeredIds = new Set(answeredRows.map(r => r.student_id));

  const pendingIds = targetStudentIds.filter(id => !answeredIds.has(id));
  if (!pendingIds.length) return { sent: false, detail: '所有需填寫的同學皆已完成缺曠原因說明' };

  const students = (await db.prepare('SELECT id, name FROM students WHERE course_id = ?').bind(courseId).all()).results || [];
  const studentMap = new Map(students.map(s => [s.id, s.name]));
  const boundRows = (await db.prepare('SELECT student_id, line_user_id FROM line_bindings GROUP BY student_id').all()).results || [];
  const bindings = new Map(boundRows.map(r => [r.student_id, r.line_user_id]));

  const bound = [];
  const unbound = [];
  for (const id of pendingIds) {
    const name = studentMap.get(id) || id;
    const lineUserId = bindings.get(id);
    if (lineUserId) bound.push({ id, name, line_user_id: lineUserId });
    else unbound.push({ id, name });
  }

  if (!bound.length) {
    return { sent: false, detail: `需填寫同學皆未綁定 LINE（${unbound.map(s => s.name).join('、')} 共 ${unbound.length} 人），無法發送 1 對 1 私訊` };
  }

  const absSrs = await getSurveyReminderSettings(db, courseId, 'absence', surveyId).catch(() => null);
  const absMsg = (absSrs && absSrs.message && absSrs.message.trim()) || '您在課程中的缺曠累計已達調查門檻，請儘速登入系統說明缺曠原因。';
  let sentCount = 0, failCount = 0;
  const errors = [], sentNames = [];
  let sampleAbsText = '';
  for (const s of bound) {
    const text = [
      `【缺曠原因調查－${sv.subtitle}】填寫提醒`,
      `${s.name} 同學您好：`,
      absMsg,
      `填寫網址：https://groupmyclass.clare8628.workers.dev/`,
    ].join('\n');
    if (!sampleAbsText) sampleAbsText = text;
    try {
      await sendLinePush(env, s.line_user_id, text);
      sentCount++;
      sentNames.push(s.name);
    } catch (err) {
      failCount++;
      errors.push(`${s.name}(${err.message || err})`);
    }
  }

  const detail = `缺曠原因調查（${sv.subtitle}）1 對 1 私訊送出 ${sentCount} 人` + (sentNames.length ? `（${sentNames.join('、')}）` : '') + (failCount ? `、失敗 ${failCount} 人(${errors.join(';')})` : '') + (unbound.length ? `、未綁定 ${unbound.length} 人` : '');
  const status = failCount === 0 ? 'ok' : (sentCount > 0 ? 'partial' : 'error');

  await logLinePush(db, {
    courseId,
    kind: 'survey-absence',
    channel: 'direct',
    groupId: '1對1私訊',
    summary: detail,
    message: sampleAbsText,
    status,
  });

  return {
    sent: sentCount > 0,
    detail,
  };
}

/* Cron（每 5 分鐘）：問卷提醒（生活關懷問卷）／缺曠提醒（缺曠原因調查）自動排程。
   規則簡單許多：每天固定時間檢查一次，若尚有未填寫者才發送，已全數完成則略過；以 reminder_dedup_runs 保證當天每份問卷只發送一次。 */
export async function runSurveyReminders(db, env, now = Date.now()) {
  const tw = new Date(now + 8 * 3600 * 1000);
  const nowMinutes = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  const dateStr = tw.toISOString().slice(0, 10);
  const results = [];

  const careRows = (await db.prepare(`
    SELECT cs.course_id AS course_id, srs.send_time AS send_time
    FROM care_surveys cs
    JOIN survey_reminder_settings srs ON srs.course_id = cs.course_id AND srs.kind = 'care' AND srs.survey_id = ''
    WHERE cs.visible = 1 AND srs.enabled = 1
  `).all().catch(() => ({ results: [] }))).results || [];
  for (const row of careRows) {
    const elapsed = ((nowMinutes - hmToMinutes(row.send_time)) % 1440 + 1440) % 1440;
    if (elapsed >= REMINDER_CHECK_WINDOW_MINUTES) continue;
    const sendKey = `${row.course_id}:${dateStr}`;
    if (await db.prepare('SELECT 1 FROM reminder_dedup_runs WHERE scope = ? AND send_key = ?').bind('survey-care', sendKey).first()) continue;
    let status = 'ok', detail = '';
    try {
      const r = await sendCareSurveyReminder(db, env, row.course_id);
      detail = r.detail;
      if (!r.sent) status = 'skipped';
    } catch (err) {
      status = 'error';
      detail = String((err && err.message) || err);
    }
    await db.prepare('INSERT OR REPLACE INTO reminder_dedup_runs (scope, send_key, status, detail, created_at) VALUES (?,?,?,?,?)')
      .bind('survey-care', sendKey, status, detail, Date.now()).run();
    results.push({ courseId: row.course_id, kind: 'survey-care', status, detail });
  }

  const absRows = (await db.prepare(`
    SELECT a.course_id AS course_id, a.id AS survey_id, srs.send_time AS send_time
    FROM absence_surveys a
    JOIN survey_reminder_settings srs ON srs.course_id = a.course_id AND srs.kind = 'absence' AND srs.survey_id = a.id
    WHERE a.visible = 1 AND srs.enabled = 1
  `).all().catch(() => ({ results: [] }))).results || [];
  for (const row of absRows) {
    const elapsed = ((nowMinutes - hmToMinutes(row.send_time)) % 1440 + 1440) % 1440;
    if (elapsed >= REMINDER_CHECK_WINDOW_MINUTES) continue;
    const sendKey = `${row.course_id}:${row.survey_id}:${dateStr}`;
    if (await db.prepare('SELECT 1 FROM reminder_dedup_runs WHERE scope = ? AND send_key = ?').bind('survey-absence', sendKey).first()) continue;
    let status = 'ok', detail = '';
    try {
      const r = await sendAbsenceSurveyReminder(db, env, row.course_id, row.survey_id);
      detail = r.detail;
      if (!r.sent) status = 'skipped';
    } catch (err) {
      status = 'error';
      detail = String((err && err.message) || err);
    }
    await db.prepare('INSERT OR REPLACE INTO reminder_dedup_runs (scope, send_key, status, detail, created_at) VALUES (?,?,?,?,?)')
      .bind('survey-absence', sendKey, status, detail, Date.now()).run();
    results.push({ courseId: row.course_id, surveyId: row.survey_id, kind: 'survey-absence', status, detail });
  }

  return results;
}

/* Cron（每 5 分鐘）：比對台北時間是否已達「當天第一節上課時間＋提醒延遲分鐘」（含 REMINDER_CHECK_WINDOW_MINUTES 容許視窗），
   命中即以 1 對 1 私訊推播給尚未完成點名的組長／副組長；以 attendance_reminder_runs 保證當天每門課各階段只發送一次 */
export async function runAttendanceReminders(db, env, now = Date.now()) {
  const tw = new Date(now + 8 * 3600 * 1000); // 位移至台北時區後，以 UTC 欄位讀出之值即為台北當地時間
  const weekday = tw.getUTCDay();
  const nowHm = `${String(tw.getUTCHours()).padStart(2, '0')}:${String(tw.getUTCMinutes()).padStart(2, '0')}`;
  const nowMinutes = hmToMinutes(nowHm);
  const dateStr = tw.toISOString().slice(0, 10);

  const rows = await db.prepare(`
    SELECT s.course_id AS course_id, s.first_period_time AS first_period_time, s.enabled AS day_enabled,
           r.enabled AS global_enabled, r.message AS message, r.vice_message AS vice_message, r.offset_minutes AS offset_minutes, r.vice_delay_minutes AS vice_delay_minutes, r.start_date AS start_date, r.end_date AS end_date, r.excluded_dates AS excluded_dates, r.line_group_id AS line_group_id,
           c.year AS year, c.subject AS subject
    FROM course_schedule s
    JOIN attendance_reminder_settings r ON r.course_id = s.course_id
    LEFT JOIN courses c ON c.id = s.course_id
    WHERE s.weekday = ? AND COALESCE(r.self_checkin, 0) = 0
  `).bind(weekday).all().catch(() => ({ results: [] }));

  const results = [];
  for (const row of (rows.results || [])) {
    if (!row.day_enabled || !row.global_enabled) continue;
    if (!row.first_period_time) continue;
    // 有效日期區間（開學日～課程結束日）與排除日（國定假日等）：不在區間內或命中排除日則不發送
    if (row.start_date && dateStr < row.start_date) continue;
    if (row.end_date && dateStr > row.end_date) continue;
    if (parseJsonArray(row.excluded_dates).includes(dateStr)) continue;
    const viceDelay = row.vice_delay_minutes === null || row.vice_delay_minutes === undefined ? 5 : Number(row.vice_delay_minutes);
    const baseHm = addMinutesToHm(row.first_period_time, row.offset_minutes);
    const courseTitle = [row.year, row.subject].filter(Boolean).join(' ') || row.course_id;

    // 兩個階段：組長提醒（key＝日期）；組長逾時未點名後再私訊副組長（key＝日期:vice），各自每天只發一次
    const stages = [
      { stage: 'leader', key: dateStr, hm: baseHm },
      { stage: 'vice', key: `${dateStr}:vice`, hm: addMinutesToHm(baseHm, viceDelay) },
    ];
    for (const st of stages) {
      const elapsed = ((nowMinutes - hmToMinutes(st.hm)) % 1440 + 1440) % 1440;
      if (elapsed >= REMINDER_CHECK_WINDOW_MINUTES) continue; // 尚未到時間，或已超出本次 cron 視窗

      const already = await db.prepare('SELECT 1 FROM attendance_reminder_runs WHERE course_id = ? AND send_date = ?')
        .bind(row.course_id, st.key).first();
      if (already) continue;

      let status = 'ok', detail = '', pushed = false, sampleCadreText = '';
      try {
        const pending = await findPendingLeaders(db, row.course_id, dateStr, st.stage);
        if (st.stage === 'vice') {
          if (!pending.leaders.length) {
            status = 'skipped';
            detail = '無需再提醒副組長（所有組皆已完成點名）';
          } else {
            const bound = pending.leaders.filter(l => l.lineUserId);
            const unbound = pending.leaders.filter(l => !l.lineUserId);
            if (!bound.length) {
              status = 'skipped';
              detail = `未點名組之副組長皆未綁定 LINE（${unbound.map(u => `第${u.groupName}組${u.name}`).join('、')}）`;
            } else {
              let sentCount = 0, failCount = 0;
              const errors = [], sentNames = [];
              const viceMsg = (row.vice_message && row.vice_message.trim()) || '今日組長尚未完成點名，請協助登入系統完成點名。';
              for (const l of bound) {
                const text = [
                  `【${courseTitle}】點名提醒（副組長協助）`,
                  `第 ${l.groupName} 組 ${l.name} 副組長您好：`,
                  viceMsg,
                  `點名系統：https://groupmyclass.clare8628.workers.dev/`,
                ].join('\n');
                if (!sampleCadreText) sampleCadreText = text;
                try {
                  await sendLinePush(env, l.lineUserId, text);
                  sentCount++;
                  sentNames.push(`第${l.groupName}組${l.name}`);
                } catch (err) {
                  failCount++;
                  errors.push(`${l.name}(${err.message || err})`);
                }
              }
              pushed = sentCount > 0;
              detail = `副組長 1 對 1 私訊送出 ${sentCount} 人` + (sentNames.length ? `（${sentNames.join('、')}）` : '') + (failCount ? `、失敗 ${failCount} 人(${errors.join(';')})` : '') + (unbound.length ? `、未綁定 ${unbound.length} 人` : '');
              if (failCount > 0 && sentCount === 0) status = 'error';
            }
          }
        } else if (pending.hasLeaders && !pending.leaders.length) {
          status = 'skipped';
          detail = '所有組長皆已完成點名';
        } else {
          const bound = pending.leaders.filter(l => l.lineUserId);
          const unbound = pending.leaders.filter(l => !l.lineUserId);
          if (!bound.length) {
            status = 'skipped';
            detail = `未點名組長皆未綁定 LINE（${unbound.map(u => `第${u.groupName}組${u.name}`).join('、')}）`;
          } else {
            let sentCount = 0, failCount = 0;
            const errors = [], sentNames = [];
            const leaderMsg = (row.message && row.message.trim()) || '今日尚未完成組員點名，請儘速登入系統完成點名。';
            for (const l of bound) {
              const text = [
                `【${courseTitle}】點名提醒`,
                `第 ${l.groupName} 組 ${l.name} 組長您好：`,
                leaderMsg,
                `點名系統：https://groupmyclass.clare8628.workers.dev/`,
              ].join('\n');
              if (!sampleCadreText) sampleCadreText = text;
              try {
                await sendLinePush(env, l.lineUserId, text);
                sentCount++;
                sentNames.push(`第${l.groupName}組${l.name}`);
              } catch (err) {
                failCount++;
                errors.push(`${l.name}(${err.message || err})`);
              }
            }
            pushed = sentCount > 0;
            detail = `組長 1 對 1 私訊送出 ${sentCount} 人` + (sentNames.length ? `（${sentNames.join('、')}）` : '') + (failCount ? `、失敗 ${failCount} 人(${errors.join(';')})` : '') + (unbound.length ? `、未綁定 ${unbound.length} 人` : '');
            if (failCount > 0 && sentCount === 0) status = 'error';
          }
        }
      } catch (err) {
        status = 'error';
        detail = String((err && err.message) || err);
      }
      if (pushed) await logLinePush(db, { courseId: row.course_id, kind: st.stage === 'vice' ? 'attendance-cadre-vice' : 'attendance-cadre', channel: 'direct', groupId: '1對1私訊', summary: detail, message: sampleCadreText, status });
      await db.prepare('INSERT OR REPLACE INTO attendance_reminder_runs (course_id, send_date, status, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(row.course_id, st.key, status, detail, Date.now()).run();
      results.push({ courseId: row.course_id, status, detail });
    }
  }
  return results;
}

