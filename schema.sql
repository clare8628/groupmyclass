-- 學生分組系統 D1 schema
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS courses (
  id          TEXT PRIMARY KEY,
  year        TEXT NOT NULL DEFAULT '',
  subject     TEXT NOT NULL DEFAULT '',
  group_size  INTEGER NOT NULL DEFAULT 4,
  tolerance   INTEGER NOT NULL DEFAULT 1,
  max_bonus   INTEGER NOT NULL DEFAULT 10,
  deadline          TEXT NOT NULL DEFAULT '',
  deadline_assigned INTEGER NOT NULL DEFAULT 0,
  notice            TEXT NOT NULL DEFAULT '',
  notice_time       TEXT NOT NULL DEFAULT '',
  survey_start      TEXT NOT NULL DEFAULT '',
  survey_end        TEXT NOT NULL DEFAULT '',
  hide_upcoming_surveys INTEGER NOT NULL DEFAULT 0,
  care_visible      INTEGER NOT NULL DEFAULT 1,   -- 生活關懷問卷卡片是否顯示於前台
  survey_order      TEXT NOT NULL DEFAULT '',     -- 問卷卡片排序 JSON：['care','abs:<id>',...]
  abs_base          INTEGER NOT NULL DEFAULT 30,  -- 缺曠輔導起算節數
  abs_step          INTEGER NOT NULL DEFAULT 15,  -- 缺曠輔導累增節數
  care_subtitle     TEXT NOT NULL DEFAULT '1151', -- 生活關懷問卷副標題（每學期一次）
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  id                  TEXT NOT NULL,
  course_id           TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  seq                 INTEGER NOT NULL DEFAULT 0,
  allow_edit          INTEGER NOT NULL DEFAULT 0,
  edit_deadline       TEXT NOT NULL DEFAULT '',
  peer_eval_open      INTEGER NOT NULL DEFAULT 0,
  peer_eval_deadline  TEXT NOT NULL DEFAULT '',
  peer_eval_submitted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (course_id, id)
);

CREATE TABLE IF NOT EXISTS students (
  course_id     TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  id            TEXT NOT NULL,          -- 學號
  name          TEXT NOT NULL,
  group_id      TEXT,
  is_leader     INTEGER NOT NULL DEFAULT 0,
  is_vice       INTEGER NOT NULL DEFAULT 0,
  auto_assigned INTEGER NOT NULL DEFAULT 0,
  peer_penalty  INTEGER NOT NULL DEFAULT 0,  -- 加分 (0 到 10)
  peer_comment  TEXT NOT NULL DEFAULT '',    -- 加分原因與貢獻說明
  password_hash TEXT NOT NULL DEFAULT '',    -- 自訂密碼 SHA-256 雜湊，空白表示使用預設學號
  seq           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (course_id, id)
);

CREATE INDEX IF NOT EXISTS idx_students_group ON students(course_id, group_id);

CREATE TABLE IF NOT EXISTS group_snapshots (
  course_id  TEXT PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
  snapshot   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id     TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  group_id      TEXT,
  group_name    TEXT NOT NULL DEFAULT '',
  operator_role TEXT NOT NULL DEFAULT '',
  operator_id   TEXT NOT NULL DEFAULT '',
  operator_name TEXT NOT NULL DEFAULT '',
  action_type   TEXT NOT NULL DEFAULT '',
  target_id     TEXT NOT NULL DEFAULT '',
  target_name   TEXT NOT NULL DEFAULT '',
  detail        TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logs_course ON activity_logs(course_id, created_at DESC);

-- 點名功能：老師設定的點名時段
CREATE TABLE IF NOT EXISTS attendance_sessions (
  id          TEXT NOT NULL,
  course_id   TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  date        TEXT NOT NULL DEFAULT '',   -- YYYY-MM-DD
  time_slot   TEXT NOT NULL DEFAULT '',   -- 時段文字，例如「第3-4節」
  name        TEXT NOT NULL DEFAULT '',   -- 點名名稱，可空白
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (course_id, id)
);

CREATE INDEX IF NOT EXISTS idx_attendance_sessions_course ON attendance_sessions(course_id, date DESC);

-- 點名功能：組長／副組長為組員標記之出缺席紀錄
CREATE TABLE IF NOT EXISTS attendance_records (
  course_id      TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  student_id     TEXT NOT NULL,           -- 學號
  group_id       TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'present',  -- 'present' | 'absent'
  marked_by_id   TEXT NOT NULL DEFAULT '',
  marked_by_name TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL DEFAULT 0,  -- 首次點名時間
  updated_at     INTEGER NOT NULL,            -- 最後修正時間
  PRIMARY KEY (course_id, session_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_attendance_records_session ON attendance_records(course_id, session_id);

-- 點名功能：老師針對特定時段／組別開放「超過當日」之補登權限
CREATE TABLE IF NOT EXISTS attendance_unlocks (
  course_id  TEXT NOT NULL,
  session_id TEXT NOT NULL,
  group_id   TEXT NOT NULL DEFAULT '',    -- '' 表示開放給該時段的全部組別
  deadline   TEXT NOT NULL DEFAULT '',    -- 可空白＝不限期
  created_at INTEGER NOT NULL,
  PRIMARY KEY (course_id, session_id, group_id)
);

-- 點名功能：老師授權某位組長／副組長跨組代理特定時段／組別之點名
CREATE TABLE IF NOT EXISTS attendance_delegates (
  course_id     TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  group_id      TEXT NOT NULL,   -- 被代理的組別
  delegate_id   TEXT NOT NULL,   -- 代理點名之學生學號（通常為另一組組長／副組長）
  delegate_name TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (course_id, session_id, group_id, delegate_id)
);

-- 生活關懷問卷：每學期（副標題）為一份獨立問卷
CREATE TABLE IF NOT EXISTS care_surveys (
  id            TEXT NOT NULL,
  course_id     TEXT NOT NULL,
  subtitle      TEXT NOT NULL DEFAULT '',   -- 副標題，如 1151
  visible       INTEGER NOT NULL DEFAULT 1, -- 前台是否顯示
  survey_start  TEXT NOT NULL DEFAULT '',
  survey_end    TEXT NOT NULL DEFAULT '',
  hide_upcoming INTEGER NOT NULL DEFAULT 0,
  seq           INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (course_id, id)
);

-- 生活關懷問卷：學生填寫之問卷紀錄
CREATE TABLE IF NOT EXISTS survey_submissions (
  course_id   TEXT NOT NULL,
  survey_id   TEXT NOT NULL DEFAULT 'care0',
  student_id  TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT '',      -- 輔導面向(擇一)
  content     TEXT NOT NULL DEFAULT '',      -- 自述目前狀況或反映問題
  created_at  INTEGER NOT NULL,             -- 首次填寫時間戳記
  updated_at  INTEGER NOT NULL,             -- 最後修改時間戳記
  PRIMARY KEY (course_id, survey_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_survey_submissions_course ON survey_submissions(course_id, survey_id);

-- 生活關懷問卷：填寫與修改歷程日誌
CREATE TABLE IF NOT EXISTS survey_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id     TEXT NOT NULL,
  survey_id     TEXT NOT NULL DEFAULT 'care0',
  student_id    TEXT NOT NULL,
  student_name  TEXT NOT NULL DEFAULT '',
  operator_role TEXT NOT NULL DEFAULT '',    -- 'student' | 'teacher'
  operator_id   TEXT NOT NULL DEFAULT '',    -- 學號或 'teacher'
  operator_name TEXT NOT NULL DEFAULT '',
  action_type   TEXT NOT NULL DEFAULT '',    -- 'create' | 'update' | 'delete'
  prev_category TEXT NOT NULL DEFAULT '',
  new_category  TEXT NOT NULL DEFAULT '',
  prev_content  TEXT NOT NULL DEFAULT '',
  new_content   TEXT NOT NULL DEFAULT '',
  diff_summary  TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_survey_logs_course ON survey_logs(course_id, student_id, created_at DESC);

-- 缺曠原因調查：每個副標題（批次）為一份獨立問卷
CREATE TABLE IF NOT EXISTS absence_surveys (
  id          TEXT NOT NULL,
  course_id   TEXT NOT NULL,
  threshold   INTEGER NOT NULL DEFAULT 0,    -- 該批次曠課節數門檻
  subtitle    TEXT NOT NULL DEFAULT '',      -- 副標題，如「達30節」
  visible     INTEGER NOT NULL DEFAULT 1,    -- 前台是否顯示
  seq         INTEGER NOT NULL DEFAULT 0,
  student_ids TEXT NOT NULL DEFAULT '[]',    -- 需填寫學生學號 JSON
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (course_id, id)
);

-- 缺曠原因調查：學生填寫之缺曠原因說明
CREATE TABLE IF NOT EXISTS absence_responses (
  course_id   TEXT NOT NULL,
  survey_id   TEXT NOT NULL,
  student_id  TEXT NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (course_id, survey_id, student_id)
);


CREATE INDEX IF NOT EXISTS idx_logs_created ON activity_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_survey_logs_created ON survey_logs(created_at);

-- 點名自動提醒：每週課表（依星期設定當天第一節上課時間），weekday 0=週日...6=週六
CREATE TABLE IF NOT EXISTS course_schedule (
  course_id          TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  weekday            INTEGER NOT NULL,
  first_period_time  TEXT NOT NULL DEFAULT '',  -- HH:MM，空白表示當天沒課
  enabled            INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (course_id, weekday)
);

-- 點名自動提醒：課程層級設定（LINE 群組、提醒訊息、課表截圖、總開關）
CREATE TABLE IF NOT EXISTS attendance_reminder_settings (
  course_id        TEXT PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
  enabled          INTEGER NOT NULL DEFAULT 1,  -- 總開關，寒暑假可關閉
  message          TEXT NOT NULL DEFAULT '',
  vice_message     TEXT NOT NULL DEFAULT '',
  offset_minutes   INTEGER NOT NULL DEFAULT 10,
  vice_delay_minutes INTEGER NOT NULL DEFAULT 5,  -- 組長逾此分鐘仍未點名才 tag 副組長
  start_date       TEXT NOT NULL DEFAULT '',    -- 有效期間起（開學日 YYYY-MM-DD，空白＝不限）
  end_date         TEXT NOT NULL DEFAULT '',    -- 有效期間迄（課程結束日，空白＝不限）
  excluded_dates   TEXT NOT NULL DEFAULT '[]',  -- 期間內排除日（國定假日等）JSON 陣列
  line_group_id    TEXT NOT NULL DEFAULT '',
  self_checkin     INTEGER NOT NULL DEFAULT 0,  -- 1＝自主點名模式（學生上傳現場照片，取代組長點名提醒）
  geo_lat          REAL NOT NULL DEFAULT 0,     -- 教室座標與容許半徑（公尺，0＝不檢查定位）
  geo_lng          REAL NOT NULL DEFAULT 0,
  geo_radius       INTEGER NOT NULL DEFAULT 0,
  screenshot       TEXT NOT NULL DEFAULT '',    -- 課表截圖 base64（僅供老師參考，不出現在輪詢資料）
  screenshot_name  TEXT NOT NULL DEFAULT '',
  updated_at       INTEGER NOT NULL DEFAULT 0
);

-- 點名自動提醒：每日發送紀錄，避免同一天重複發送並供老師查看歷史
CREATE TABLE IF NOT EXISTS attendance_reminder_runs (
  course_id   TEXT NOT NULL,
  send_date   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'ok',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (course_id, send_date)
);

-- 系統運行紀錄：每日排程（自動清除逾期日誌）之執行結果，保留最近 180 筆
CREATE TABLE IF NOT EXISTS system_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job         TEXT NOT NULL,                 -- 'log-cleanup'
  status      TEXT NOT NULL,                 -- 'ok' | 'error'
  started_at  INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  detail      TEXT NOT NULL DEFAULT ''       -- JSON：各類刪除筆數或錯誤訊息
);

-- 自主點名：學生當日上傳之現場照片與防弊資訊（照片為壓縮後 JPEG base64，不隨 /api/state 傳送）
CREATE TABLE IF NOT EXISTS selfcheckin_records (
  course_id  TEXT NOT NULL,
  date       TEXT NOT NULL,
  student_id TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'ok',   -- 'ok' | 'rejected'（老師退回）
  photo      TEXT NOT NULL DEFAULT '',
  photo_hash TEXT NOT NULL DEFAULT '',
  code       TEXT NOT NULL DEFAULT '',     -- 伺服器簽發之當次驗證碼（照片上須出現）
  lat        REAL,
  lng        REAL,
  accuracy   REAL,
  distance   REAL,
  device_id  TEXT NOT NULL DEFAULT '',
  ip         TEXT NOT NULL DEFAULT '',
  flags      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (course_id, date, student_id)
);
CREATE INDEX IF NOT EXISTS idx_selfcheckin_hash ON selfcheckin_records(course_id, photo_hash);

-- 提醒管理：問卷提醒（生活關懷問卷）／缺曠提醒（缺曠原因調查）自動排程設定
-- kind='care' 時 survey_id 固定為空字串（每課程僅一份生效中的生活關懷問卷）；kind='absence' 時 survey_id 對應 absence_surveys.id
CREATE TABLE IF NOT EXISTS survey_reminder_settings (
  course_id   TEXT NOT NULL,
  kind        TEXT NOT NULL,                -- 'care' | 'absence'
  survey_id   TEXT NOT NULL DEFAULT '',
  enabled     INTEGER NOT NULL DEFAULT 0,
  send_time   TEXT NOT NULL DEFAULT '09:00', -- 每日發送時間 HH:MM（台北時間）
  updated_at  INTEGER NOT NULL DEFAULT 0,
  channel     TEXT NOT NULL DEFAULT 'all',  -- 發送管道：'all' 全體群組 | 'cadre' 幹部群組
  message     TEXT NOT NULL DEFAULT '',     -- 自訂私訊提醒內容（空白＝使用預設）
  PRIMARY KEY (course_id, kind, survey_id)
);

-- 提醒管理：問卷／缺曠自動提醒每日發送紀錄（避免同一天重複發送），比照 attendance_reminder_runs 的用法
CREATE TABLE IF NOT EXISTS reminder_dedup_runs (
  scope       TEXT NOT NULL,
  send_key    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'ok',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (scope, send_key)
);

-- 提醒管理：Bot 發送紀錄（所有 LINE 推播的集中記錄，供老師查詢與刪除）
CREATE TABLE IF NOT EXISTS line_push_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id       TEXT NOT NULL DEFAULT '',
  kind            TEXT NOT NULL DEFAULT '',   -- 'attendance-cadre' | 'selfcheckin' | 'survey-care' | 'survey-absence' | 'binding-instructions' | ...
  channel         TEXT NOT NULL DEFAULT '',   -- 'cadre' | 'all'
  target_group_id TEXT NOT NULL DEFAULT '',
  summary         TEXT NOT NULL DEFAULT '',
  message         TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'ok', -- 'ok' | 'error'
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_line_push_log_created ON line_push_log(created_at DESC);

-- LINE 學生學號綁定表
CREATE TABLE IF NOT EXISTS line_bindings (
  course_id     TEXT NOT NULL,
  student_id    TEXT NOT NULL,
  line_user_id  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (course_id, student_id)
);

-- LINE 官方帳號使用者好友與封鎖狀態
CREATE TABLE IF NOT EXISTS line_users (
  line_user_id  TEXT PRIMARY KEY,
  status        TEXT NOT NULL DEFAULT 'friend', -- 'friend' | 'blocked'
  display_name  TEXT NOT NULL DEFAULT '',
  picture_url   TEXT NOT NULL DEFAULT '',
  updated_at    INTEGER NOT NULL
);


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
);
