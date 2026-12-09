import {
  json, bad, sha256, makeToken, readSession, sessionCookie, clearCookie,
  loadState, cap, minCap, membersOf, deadlinePassed, shuffle, teacherHash, nextSeq, parseDate,
  applyDeadline, publicize, resolveStudent, canGroupLeaderEdit,
  makeLogStmt, logActivity, evalDeadlinePassed, isAttendanceEditable,
  isDailySession, todayDateStr, getDataRev, markDataChanged, getCourseLogs, LOG_CATEGORY_WHERE, getSystemStatus,
  getPublicSettings, getBulletinPageSize, setBulletinPageSize, getMenuTitles, setMenuTitles, getDefaultCourseId, setDefaultCourseId, setPublicDashboardLayout, DEFAULT_CARE_ID,
  WEEKDAY_LABELS, isValidHm, validateScreenshotDataUrl, upsertReminderSettings, getReminderSettingsRow, sendLinePush, DEFAULT_REMINDER_MESSAGE,
  sendLineBindingInstructions, listAttendanceBindings, SELF_CHECKIN_COURSE_ID, geocodeAddress,
  sendCareSurveyReminder, sendAbsenceSurveyReminder, logLinePush, listLinePushLogs, deleteLinePushLog, clearLinePushLogs,
  getAllStudentsLineGroupId, setAllStudentsLineGroupId, upsertSurveyReminderSettings,
  getLineBotInfo, verifyLineFriends, getLineMessageQuota, getTeacherLineUserId, setTeacherLineUserId,
} from './lib.js';
import { APP_VERSION } from './version.js';
import { listSelfCheckin, reviewSelfCheckin, sendSelfCheckinInstructions } from './checkin.js';
import { fetchNotionBulletin } from './bulletin.js';

/* 生活關懷問卷批次：依 id 取得；未指定 id 時取第一份 */
const careBatchOf = (c, id) => (c.careSurveys || []).find(x => x.id === id) || (id ? null : (c.careSurveys || [])[0]) || null;
const careTitleOf = b => `生活關懷問卷調查${b && b.subtitle ? '-' + b.subtitle : ''}`;

/* 確保點名時段寫入資料庫（用於日常點名自動建立或補登驗證） */
async function ensureSessionInDb(db, courseId, s) {
  if (!s) return;
  const isDaily = isDailySession(s);
  await db.prepare(`
    INSERT OR IGNORE INTO attendance_sessions (id, course_id, date, time_slot, name, created_at)
    VALUES (?,?,?,?,?,?)
  `).bind(s.id, courseId, s.date, s.timeSlot || '', s.name || (isDaily ? '一般日常點名' : ''), s.createdAt || Date.now()).run();
}

/* GET /api/state — 公開讀取全部課程／名單／分組（ETag 條件快取與 304 防護）
   ETag = 全域資料版本 + 5 分鐘時間桶（讓截止時間、今日點名等時間相關欄位定期刷新）+ 身分 + 程式版本；
   資料未變時僅讀取 1 列 data_rev 即回 304。 */
const ETAG_TIME_BUCKET_MS = 5 * 60 * 1000;
export async function handleState(request, env, db) {
  const session = await readSession(db, env, request);
  const rev = await getDataRev(db);
  const bucket = Math.floor(Date.now() / ETAG_TIME_BUCKET_MS);
  const sessionKey = session ? `${session.role}:${session.id || ''}:${session.courseId || ''}:${session.simulatedBy || ''}` : 'anon';
  const etag = `W/"${rev}-${bucket}-${sessionKey}-${APP_VERSION}"`;

  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        'etag': etag,
        'cache-control': 'private, no-cache',
      },
    });
  }

  const courses = await applyDeadline(db, await loadState(db, rev));
  const isTeacher = !!(session && session.role === 'teacher');
  const [bulletin, pub, teacherLineUserId] = await Promise.all([
    fetchNotionBulletin(),
    getPublicSettings(db, isTeacher, rev),
    isTeacher ? getTeacherLineUserId(db) : undefined,
  ]);
  return json(
    { courses: await publicize(db, env, courses, session), session, version: APP_VERSION, bulletin, bulletinPageSize: pub.bulletinPageSize, lineConfigured: !!env.LINE_CHANNEL_ACCESS_TOKEN, selfCheckinCourseId: SELF_CHECKIN_COURSE_ID, defaultCourseId: pub.defaultCourseId, menuTitles: pub.menuTitles, publicDashboardLayout: pub.publicDashboardLayout, allGroupId: pub.allGroupId, teacherLineUserId },
    200,
    { 'etag': etag, 'cache-control': 'private, no-cache' }
  );
}

/* POST /api/action — 所有異動，依角色驗證 */
export async function handleAction(request, env, db, body) {
  const action = body && body.action;
  if (!action) return bad('缺少 action');
  const session = await readSession(db, env, request);
  const courses = await loadState(db);
  const course = id => courses.find(c => c.id === id);
  const readOnly = ['login-teacher', 'login-student', 'exit-simulation', 'logout', 'teacher:simulate-student', 'teacher:selfcheckin-list'].includes(action);
  const ok = async (extra = {}, headers = {}) => {
    if (!readOnly) await markDataChanged(db);
    const view = extra.session !== undefined ? extra.session : session;
    const isTeacher = !!(session && session.role === 'teacher');
    const [pub, teacherLineUserId] = await Promise.all([
      getPublicSettings(db, isTeacher),
      isTeacher ? getTeacherLineUserId(db) : undefined,
    ]);
    return json({ ok: true, courses: await publicize(db, env, await loadState(db), view), version: APP_VERSION, lineConfigured: !!env.LINE_CHANNEL_ACCESS_TOKEN, selfCheckinCourseId: SELF_CHECKIN_COURSE_ID, defaultCourseId: pub.defaultCourseId, menuTitles: pub.menuTitles, publicDashboardLayout: pub.publicDashboardLayout, allGroupId: pub.allGroupId, teacherLineUserId, ...extra }, 200, headers);
  };

  const saveSnapshot = async (db, courseId) => {
    const [snapGroups, snapStudents] = await Promise.all([
      db.prepare('SELECT id, course_id, name, seq, allow_edit, edit_deadline, peer_eval_open, peer_eval_deadline, peer_eval_submitted FROM groups WHERE course_id = ?').bind(courseId).all(),
      db.prepare('SELECT id, group_id, is_leader, is_vice, auto_assigned, peer_penalty, peer_comment FROM students WHERE course_id = ?').bind(courseId).all(),
    ]);
    const payload = JSON.stringify({
      groups: snapGroups.results || [],
      students: snapStudents.results || [],
    });
    await db.prepare('INSERT OR REPLACE INTO group_snapshots (course_id, snapshot, created_at) VALUES (?, ?, ?)')
      .bind(courseId, payload, Date.now()).run();
  };

  /* ---- 登入／登出 ---- */
  if (action === 'login-teacher') {
    if (await sha256(String(body.password || '')) !== await teacherHash(db)) return bad('密碼錯誤', 401);
    const token = await makeToken(db, env, { role: 'teacher' });
    return ok({ session: { role: 'teacher' } }, { 'set-cookie': sessionCookie(token) });
  }
  if (action === 'login-student') {
    const c = course(body.courseId);
    if (!c) return bad('課程不存在', 404);
    const inputAccount = String(body.name || body.account || '').trim();
    const inputPassword = String(body.password || body.sid || '').trim();
    if (!inputAccount || !inputPassword) {
      return bad('請輸入學生姓名與密碼（Vui lòng nhập họ tên cùng mật khẩu）', 400);
    }
    // 依姓名尋找學生（若有多位同名學生，搭配學號密碼比對）
    const normName = v => String(v || '').normalize('NFKC').replace(/\s+/g, '');
    const matchingByName = c.students.filter(x => normName(x.name) === normName(inputAccount));
    let s = null;
    if (matchingByName.length === 1) {
      s = matchingByName[0];
    } else if (matchingByName.length > 1) {
      for (const candidate of matchingByName) {
        let valid = false;
        if (candidate.password_hash) {
          valid = (await sha256(inputPassword)) === candidate.password_hash;
        } else {
          valid = inputPassword === candidate.id;
        }
        if (valid) { s = candidate; break; }
      }
      if (!s) s = matchingByName[0];
    } else {
      // 容錯支援：若學生誤輸入學號，亦允許對應以維持最佳操作體驗
      s = c.students.find(x => x.id === inputAccount);
    }
    if (!s) {
      // 提示：該姓名可能在其他課程名單中（常見情形：學生停在錯誤的課程分頁登入）
      const norm = v => String(v || '').normalize('NFKC').replace(/\s+/g, '');
      const other = courses.find(oc => oc.id !== c.id && oc.students.some(x => norm(x.name) === norm(inputAccount) || x.id === inputAccount));
      const hint = other ? `；此姓名在課程「${other.year} ${other.subject}」名單中，請先切換到該課程再登入（Vui lòng chuyển sang đúng khóa học rồi đăng nhập）` : '';
      return bad(`找不到該學生姓名，或不在本課程修課名單中（Không tìm thấy họ tên sinh viên trong khóa học này）${hint}`, 401);
    }

    // 驗證密碼：若有自訂密碼 hash 則比對雜湊；若尚未自訂則預設密碼為學號
    let valid = false;
    if (s.password_hash) {
      valid = (await sha256(inputPassword)) === s.password_hash;
    } else {
      valid = inputPassword === s.id;
    }
    if (!valid) {
      return bad('密碼錯誤（Mật khẩu không đúng. Mật khẩu mặc định là mã SV, nếu đã đổi hãy nhập mật khẩu mới; nếu quên hãy nhờ giáo viên đặt lại）', 401);
    }
    const token = await makeToken(db, env, { role: 'student', id: s.id, courseId: c.id });
    return ok({ session: { role: 'student', id: s.id, courseId: c.id } }, { 'set-cookie': sessionCookie(token) });
  }
  if (action === 'exit-simulation') {
    if (!session || session.simulatedBy !== 'teacher') return bad('非模擬身分', 400);
    const token = await makeToken(db, env, { role: 'teacher' });
    return ok({ session: { role: 'teacher' } }, { 'set-cookie': sessionCookie(token) });
  }
  if (action === 'logout') return ok({ session: null }, { 'set-cookie': clearCookie });

  /* ---- 老師 ---- */
  if (action.startsWith('teacher:')) {
    if (!session || session.role !== 'teacher') return bad('需要老師權限', 403);
    const op = action.slice(8);

    if (op === 'get-logs') {
      const courseId = body.courseId ? String(body.courseId) : '';
      if (!courseId) return bad('缺少課程', 400);
      const logs = await getCourseLogs(db, courseId);
      return json({ ok: true, logs });
    }

    if (op === 'system-status') {
      const courseId = body.courseId ? String(body.courseId) : '';
      return json({ ok: true, status: await getSystemStatus(db, courseId) });
    }

    if (op === 'set-default-course') {
      const id = body.courseId ? String(body.courseId) : '';
      if (id && !course(id)) return bad('找不到課程', 404);
      await setDefaultCourseId(db, id);
      return ok();
    }

    if (op === 'set-menu-titles') {
      return ok({ menuTitles: await setMenuTitles(db, body.titles) });
    }

    if (op === 'save-dashboard-layout') {
      const publicDashboardLayout = await setPublicDashboardLayout(db, body.layout);
      return ok({ publicDashboardLayout });
    }

    if (op === 'set-bulletin-settings') {
      const size = parseInt(body.pageSize, 10);
      if (!size || size < 1 || size > 100) return bad('顯示筆數必須為 1 至 100 之間的整數', 400);
      await setBulletinPageSize(db, size);
      return ok({ bulletinPageSize: size });
    }

    if (op === 'change-password') {
      if (await sha256(String(body.current || '')) !== await teacherHash(db)) return bad('目前密碼錯誤', 401);
      const next = String(body.next || '');
      if (next.length < 4) return bad('新密碼至少 4 碼');
      await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
        .bind('teacher_password', await sha256(next)).run();
      return ok();
    }
    if (op === 'change-student-password') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const studentId = String(body.studentId || '').trim();
      const s = c.students.find(x => x.id === studentId);
      if (!s) return bad('找不到該學生', 404);
      const resetToDefault = !!body.resetToDefault;
      let newHash = '';
      if (!resetToDefault) {
        const next = String(body.next || '').trim();
        if (next.length < 4) return bad('新密碼至少需 4 碼', 400);
        newHash = await sha256(next);
      }
      await db.prepare('UPDATE students SET password_hash=? WHERE course_id=? AND id=?')
        .bind(newHash, c.id, s.id).run();

      const roleLabel = s.isLeader ? '組長' : s.isVice ? '副組長' : '學生';
      const myGroup = s.groupId ? c.groups.find(g => g.id === s.groupId) : null;
      const gName = myGroup ? `「${myGroup.name}」` : '';
      await logActivity(db, {
        courseId: c.id,
        groupId: s.groupId || '',
        groupName: myGroup ? myGroup.name : '',
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'password-reset',
        targetId: s.id,
        targetName: s.name,
        detail: `老師將${gName}${roleLabel} ${s.name} (${s.id}) 的登入密碼${resetToDefault ? '重設為預設學號' : '修改為新自訂密碼'}`,
      });
      return ok({ studentId: s.id, hasCustomPassword: !resetToDefault });
    }
    if (op === 'save-course') {
      const exists = course(body.id);
      const id = exists ? body.id : ('c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
      const nowStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
      const noticeVal = body.notice !== undefined ? String(body.notice) : '';
      const noticeTime = (exists && exists.notice === noticeVal && exists.noticeTime) ? exists.noticeTime : nowStr;
      const newDeadline = body.deadline || '';

      // 若老師重設或延後截止時間（新時間在未來），重置 deadline_assigned 為 0，以便新截止時間到達時能再次執行一次自動分組
      let deadlineAssignedVal = exists && exists.deadlineAssigned ? 1 : 0;
      if (!exists) {
        deadlineAssignedVal = 0;
      } else if (newDeadline !== (exists.deadline || '')) {
        const isFuture = !!newDeadline && parseDate(newDeadline) > Date.now();
        deadlineAssignedVal = isFuture ? 0 : (newDeadline ? 1 : 0);
      }

      const args = [
        body.year || '',
        body.subject || '',
        Number(body.groupSize) || 4,
        Number(body.tolerance) || 0,
        Number(body.maxBonus) > 0 ? Number(body.maxBonus) : 10,
        newDeadline,
        deadlineAssignedVal,
        noticeVal,
        noticeTime,
      ];
      if (exists) {
        await db.prepare('UPDATE courses SET year=?, subject=?, group_size=?, tolerance=?, max_bonus=?, deadline=?, deadline_assigned=?, notice=?, notice_time=? WHERE id=?').bind(...args, id).run();
      } else {
        await db.prepare('INSERT INTO courses (id, year, subject, group_size, tolerance, max_bonus, deadline, deadline_assigned, notice, notice_time, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .bind(id, ...args, Date.now()).run();
        await db.prepare('INSERT INTO care_surveys (id, course_id, subtitle, visible, seq, created_at) VALUES (?,?,?,1,1,?)')
          .bind(DEFAULT_CARE_ID, id, '', Date.now()).run();
      }
      return ok({ courseId: id });
    }
    if (op === 'del-course') {
      await db.batch([
        db.prepare('DELETE FROM activity_logs WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM students WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM groups WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM survey_submissions WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM survey_logs WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM care_surveys WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM absence_surveys WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM absence_responses WHERE course_id = ?').bind(body.courseId),
        db.prepare('DELETE FROM courses WHERE id = ?').bind(body.courseId),
      ]);
      return ok();
    }
    if (op === 'del-groups') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const groupIds = Array.isArray(body.groupIds) ? body.groupIds : [];
      if (!groupIds.length) return bad('請選擇欲刪除的組別', 400);

      const delNames = [];
      const stmts = [];
      for (const gid of groupIds) {
        const g = c.groups.find(x => x.id === gid);
        if (g) delNames.push(g.name);
        // 將該組成員重置為未分組
        stmts.push(db.prepare('UPDATE students SET group_id=NULL, is_leader=0, is_vice=0, auto_assigned=0 WHERE course_id=? AND group_id=?').bind(c.id, gid));
        stmts.push(db.prepare('DELETE FROM groups WHERE course_id=? AND id=?').bind(c.id, gid));
      }
      stmts.push(makeLogStmt(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'del-groups',
        detail: `老師刪除組別「${delNames.join('、')}」，組員已釋出為未分組`,
      }));
      await db.batch(stmts);
      return ok();
    }
    if (op === 'restore-group-3') {
      const courseId = body.courseId || 'cmu1evo6kq451';
      const c = course(courseId);
      if (!c) return bad('課程不存在', 404);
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
          VALUES ('g_3', ?, '第3組', 3, 0, '', 0, '', 0)
        `).bind(courseId),
      ];
      for (const m of g3Members) {
        stmts.push(
          db.prepare('UPDATE students SET group_id = "g_3", is_leader = ?, is_vice = 0, auto_assigned = 0 WHERE course_id = ? AND id = ?')
            .bind(m.isLeader, courseId, m.id)
        );
        stmts.push(
          db.prepare('UPDATE attendance_records SET group_id = "g_3" WHERE course_id = ? AND student_id = ?')
            .bind(courseId, m.id)
        );
      }
      stmts.push(makeLogStmt(db, {
        courseId,
        groupId: 'g_3',
        groupName: '第3組',
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'restore-group',
        detail: '老師依「原始編組不動」最高分組規則恢復原始第3組，並將原第三組成員（組長：宋阮芳草，組員：阮秒玲、鄧葉英、范黎薇、李氏玉）加回第3組',
      }));
      await db.batch(stmts);
      return ok();
    }
    if (op === 'add-students') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      let seq = await nextSeq(db, 'students', c.id);
      const seen = new Set(c.students.map(s => s.id));
      const rows = [];
      for (const x of (body.students || [])) {
        const id = String(x.id || '').trim(), name = String(x.name || '').trim();
        if (!id || !name || seen.has(id)) continue;
        seen.add(id);
        rows.push({ id, name });
      }
      if (!rows.length) return ok({ added: 0 });
      await db.batch(rows.map(x => db.prepare('INSERT INTO students (course_id, id, name, seq) VALUES (?,?,?,?)')
        .bind(c.id, x.id, x.name, seq++)));
      return ok({ added: rows.length });
    }
    if (op === 'del-student') {
      const cc = course(body.courseId);
      const victim = cc && await resolveStudent(db, env, cc, body.studentId);
      if (!victim) return bad('學生不存在', 404);
      await db.prepare('DELETE FROM students WHERE course_id = ? AND id = ?').bind(body.courseId, victim.id).run();
      return ok();
    }
    if (op === 'assign-student') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const s = await resolveStudent(db, env, c, body.studentId);
      if (!s) return bad('學生不存在', 404);
      const gid = body.groupId || null;
      if (gid && s.groupId !== gid && membersOf(c, gid).length >= cap(c)) return bad(`該組已達上限 ${cap(c)} 人`);
      const targetG = gid ? c.groups.find(x => x.id === gid) : null;
      const targetGName = targetG ? targetG.name : '未分組';
      const detail = `老師將學生 ${s.name} (${s.id}) ${gid ? `指派至「${targetGName}」` : '移至未分組名單'}`;
      await db.batch([
        db.prepare('UPDATE students SET group_id=?, auto_assigned=0, is_leader=CASE WHEN ? IS NULL THEN 0 ELSE is_leader END, is_vice=CASE WHEN ? IS NULL THEN 0 ELSE is_vice END WHERE course_id=? AND id=?')
          .bind(gid, gid, gid, c.id, s.id),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: gid || '',
          groupName: targetGName,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'teacher-assign',
          targetId: s.id,
          targetName: s.name,
          detail,
        }),
      ]);
      return ok();
    }
    if (op === 'set-leader') {
      const c = course(body.courseId);
      const s = c && await resolveStudent(db, env, c, body.studentId);
      if (!s || !s.groupId) return bad('學生未分組', 400);
      const g = c.groups.find(x => x.id === s.groupId);
      const gName = g ? g.name : '';
      const on = body.on ? 1 : 0;
      const detail = `老師${on ? '指定' : '取消'}學生 ${s.name} (${s.id}) 為「${gName}」組長`;
      await db.batch([
        db.prepare('UPDATE students SET is_leader=0 WHERE course_id=? AND group_id=?').bind(c.id, s.groupId),
        db.prepare('UPDATE students SET is_leader=?, is_vice=CASE WHEN ?=1 THEN 0 ELSE is_vice END WHERE course_id=? AND id=?')
          .bind(on, on, c.id, s.id),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: s.groupId,
          groupName: gName,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'teacher-set-leader',
          targetId: s.id,
          targetName: s.name,
          detail,
        }),
      ]);
      return ok();
    }
    if (op === 'set-vice') {
      const c = course(body.courseId);
      const s = c && await resolveStudent(db, env, c, body.studentId);
      if (!s || !s.groupId) return bad('學生未分組', 400);
      const g = c.groups.find(x => x.id === s.groupId);
      const gName = g ? g.name : '';
      const on = body.on ? 1 : 0;
      const detail = `老師${on ? '指定' : '取消'}學生 ${s.name} (${s.id}) 為「${gName}」副組長`;
      await db.batch([
        db.prepare('UPDATE students SET is_vice=0 WHERE course_id=? AND group_id=?').bind(c.id, s.groupId),
        db.prepare('UPDATE students SET is_vice=?, is_leader=CASE WHEN ?=1 THEN 0 ELSE is_leader END WHERE course_id=? AND id=?')
          .bind(on, on, c.id, s.id),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: s.groupId,
          groupName: gName,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'teacher-set-vice',
          targetId: s.id,
          targetName: s.name,
          detail,
        }),
      ]);
      return ok();
    }
    if (op === 'make-groups') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      await saveSnapshot(db, c.id);
      const n = Math.max(1, Math.ceil(c.students.length / Math.max(1, c.groupSize)));
      const stmts = [
        db.prepare('DELETE FROM groups WHERE course_id = ?').bind(c.id),
        db.prepare('UPDATE students SET group_id=NULL, is_leader=0, is_vice=0, auto_assigned=0 WHERE course_id=?').bind(c.id),
      ];
      for (let i = 1; i <= n; i++) {
        stmts.push(db.prepare('INSERT INTO groups (id, course_id, name, seq) VALUES (?,?,?,?)')
          .bind('g' + i, c.id, '第 ' + i + ' 組', i));
      }
      stmts.push(makeLogStmt(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'make-groups',
        detail: `老師重新建立 ${n} 個空組別（清空現有分組）`,
      }));
      await db.batch(stmts);
      return ok();
    }
    if (op === 'make-remaining-groups') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const unassigned = c.students.filter(s => !s.groupId);
      if (!unassigned.length) return bad('目前所有學生皆已分組，無未分組學生', 400);

      await saveSnapshot(db, c.id);
      const needCount = Math.max(1, Math.ceil(unassigned.length / Math.max(1, c.groupSize)));
      const curCount = c.groups.length;
      let seq = await nextSeq(db, 'groups', c.id);

      const stmts = [];
      for (let i = 1; i <= needCount; i++) {
        const gid = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const gname = '第 ' + (curCount + i) + ' 組';
        stmts.push(db.prepare('INSERT INTO groups (id, course_id, name, seq) VALUES (?,?,?,?)')
          .bind(gid, c.id, gname, seq++));
      }
      stmts.push(makeLogStmt(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'make-remaining-groups',
        detail: `老師為剩餘 ${unassigned.length} 位未分組學生建立 ${needCount} 個新組別`,
      }));
      await db.batch(stmts);
      return ok({ addedGroups: needCount });
    }
    if (op === 'restore-groups-snapshot') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const row = await db.prepare('SELECT snapshot FROM group_snapshots WHERE course_id = ?').bind(c.id).first();
      if (!row || !row.snapshot) return bad('目前無可復原的步驟紀錄', 400);

      let data = null;
      try {
        data = JSON.parse(row.snapshot);
      } catch (e) {
        return bad('快照資料損壞無法復原', 500);
      }

      const snapGroups = Array.isArray(data.groups) ? data.groups : [];
      const snapStudents = Array.isArray(data.students) ? data.students : [];

      const stmts = [
        db.prepare('DELETE FROM groups WHERE course_id = ?').bind(c.id),
        db.prepare('UPDATE students SET group_id=NULL, is_leader=0, is_vice=0, auto_assigned=0, peer_penalty=0, peer_comment=\'\' WHERE course_id=?').bind(c.id),
      ];

      for (const g of snapGroups) {
        stmts.push(db.prepare('INSERT INTO groups (id, course_id, name, seq, allow_edit, edit_deadline, peer_eval_open, peer_eval_deadline, peer_eval_submitted) VALUES (?,?,?,?,?,?,?,?,?)')
          .bind(g.id, c.id, g.name, g.seq || 0, g.allow_edit ? 1 : 0, g.edit_deadline || '', g.peer_eval_open ? 1 : 0, g.peer_eval_deadline || '', g.peer_eval_submitted ? 1 : 0));
      }

      for (const s of snapStudents) {
        stmts.push(db.prepare('UPDATE students SET group_id=?, is_leader=?, is_vice=?, auto_assigned=?, peer_penalty=?, peer_comment=? WHERE course_id=? AND id=?')
          .bind(s.group_id, s.is_leader ? 1 : 0, s.is_vice ? 1 : 0, s.auto_assigned ? 1 : 0, Number(s.peer_penalty) || 0, s.peer_comment || '', c.id, s.id));
      }

      stmts.push(db.prepare('DELETE FROM group_snapshots WHERE course_id = ?').bind(c.id));
      stmts.push(makeLogStmt(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'restore-snapshot',
        detail: '老師執行復原分組（回到上一步快照狀態）',
      }));

      await db.batch(stmts);
      return ok();
    }
    if (op === 'add-group') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const seq = await nextSeq(db, 'groups', c.id);
      const gname = '第 ' + (c.groups.length + 1) + ' 組';
      const gid = 'g' + Date.now().toString(36);
      await db.batch([
        db.prepare('INSERT INTO groups (id, course_id, name, seq) VALUES (?,?,?,?)').bind(gid, c.id, gname, seq),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: gid,
          groupName: gname,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'add-group',
          detail: `老師新增一組「${gname}」`,
        }),
      ]);
      return ok();
    }
    if (op === 'clear-groups') {
      const c = course(body.courseId);
      if (c) {
        await saveSnapshot(db, c.id);
      }
      await db.batch([
        db.prepare('DELETE FROM groups WHERE course_id = ?').bind(body.courseId),
        db.prepare('UPDATE students SET group_id=NULL, is_leader=0, is_vice=0, auto_assigned=0 WHERE course_id=?').bind(body.courseId),
        makeLogStmt(db, {
          courseId: body.courseId,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'clear-groups',
          detail: '老師清除所有分組與學生組別分配',
        }),
      ]);
      return ok();
    }
    if (op === 'toggle-group-edit') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const g = c.groups.find(x => x.id === body.groupId);
      if (!g) return bad('組別不存在', 404);
      const allow = body.allowEdit ? 1 : 0;
      const editDeadline = allow ? (body.editDeadline !== undefined ? String(body.editDeadline) : '') : '';
      const deadlineInfo = (allow && editDeadline) ? `（專屬截止時間：${editDeadline.replace('T', ' ')}）` : '';
      const detail = `老師${allow ? '開放' : '關閉'}「${g.name}」組長挑選權限${deadlineInfo}`;
      await db.batch([
        db.prepare('UPDATE groups SET allow_edit=?, edit_deadline=? WHERE course_id=? AND id=?')
          .bind(allow, editDeadline, c.id, g.id),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: g.id,
          groupName: g.name,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'toggle-group-edit',
          detail,
        }),
      ]);
      return ok();
    }
    if (op === 'set-peer-eval') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const g = c.groups.find(x => x.id === body.groupId);
      if (!g) return bad('組別不存在', 404);
      const open = body.open ? 1 : 0;
      const deadline = body.deadline !== undefined ? String(body.deadline) : g.peerEvalDeadline;
      await db.prepare('UPDATE groups SET peer_eval_open=?, peer_eval_deadline=? WHERE course_id=? AND id=?')
        .bind(open, deadline, c.id, g.id).run();
      return ok();
    }
    if (op === 'set-all-peer-eval') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const open = body.open ? 1 : 0;
      const deadline = body.deadline !== undefined ? String(body.deadline) : '';
      await db.prepare('UPDATE groups SET peer_eval_open=?, peer_eval_deadline=? WHERE course_id=?')
        .bind(open, deadline, c.id).run();
      return ok();
    }
    if (op === 'list-conduct-archives') {
      const res = await db.prepare(
        'SELECT id, course_id, year, subject, label, max_bonus, record_count, created_at FROM conduct_archives ORDER BY created_at DESC'
      ).all();
      const archives = (res.results || []).map(r => ({
        id: r.id,
        courseId: r.course_id,
        year: r.year || '',
        subject: r.subject || '',
        label: r.label || '',
        maxBonus: Number(r.max_bonus) || 10,
        recordCount: Number(r.record_count) || 0,
        createdAt: Number(r.created_at) || 0,
      }));
      return json({ ok: true, archives });
    }
    if (op === 'archive-conduct') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const sortedStudents = c.students.slice().sort((a, b) =>
        String(a.id).localeCompare(String(b.id), undefined, { numeric: true, sensitivity: 'base' })
      );
      const records = sortedStudents.map(s => {
        const g = c.groups.find(x => x.id === s.groupId);
        const adj = s.adjustment || { score: 0, reason: '' };
        return {
          id: s.id,
          name: s.name,
          groupName: g ? g.name : '',
          role: s.isLeader ? '組長' : s.isVice ? '副組長' : '組員',
          autoAssigned: s.autoAssigned ? 'Y' : 'N',
          score: adj.score,
          reason: adj.reason || '',
          peerPenalty: Number(s.peerPenalty) || 0,
          peerComment: s.peerComment || '',
        };
      });
      const archiveId = `arch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const label = String(body.label || '').trim().slice(0, 80) || `${c.year || ''} ${c.subject || ''} 操行成績封存`.trim();
      const now = Date.now();
      await db.prepare(
        'INSERT INTO conduct_archives (id, course_id, year, subject, label, max_bonus, record_count, data_json, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
      ).bind(
        archiveId, c.id, c.year || '', c.subject || '', label,
        Number(c.maxBonus) > 0 ? Number(c.maxBonus) : 10,
        records.length, JSON.stringify(records), now
      ).run();
      return json({
        ok: true,
        archive: {
          id: archiveId,
          courseId: c.id,
          year: c.year || '',
          subject: c.subject || '',
          label,
          maxBonus: Number(c.maxBonus) > 0 ? Number(c.maxBonus) : 10,
          recordCount: records.length,
          createdAt: now,
        },
      });
    }
    if (op === 'get-conduct-archive') {
      const archiveId = String(body.archiveId || '').trim();
      if (!archiveId) return bad('缺少封存檔 ID', 400);
      const r = await db.prepare(
        'SELECT id, course_id, year, subject, label, max_bonus, record_count, data_json, created_at FROM conduct_archives WHERE id = ?'
      ).bind(archiveId).first();
      if (!r) return bad('找不到該筆操行成績封存檔', 404);
      let records = [];
      try { records = JSON.parse(r.data_json || '[]'); } catch (_) {}
      return json({
        ok: true,
        archive: {
          id: r.id,
          courseId: r.course_id,
          year: r.year || '',
          subject: r.subject || '',
          label: r.label || '',
          maxBonus: Number(r.max_bonus) || 10,
          recordCount: Number(r.record_count) || records.length,
          createdAt: Number(r.created_at) || 0,
          records,
        },
      });
    }
    if (op === 'auto-assign') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const unassignedStudents = c.students.filter(x => !x.groupId);
      if (!unassignedStudents.length) return bad('目前沒有未分組學生', 400);

      const min = minCap(c);
      const max = cap(c);

      // 1. 優先篩選「尚未完成分組」的組別（成員數小於最低門檻 minCap）
      let candidateGroups = c.groups.filter(g => membersOf(c, g.id).length < min);

      // 2. 若所有組別皆已達最低門檻，則依「隨機加入人數較少的組別」規則，篩選尚未達人數上限（< max）的現有組別
      if (!candidateGroups.length) {
        candidateGroups = c.groups.filter(g => membersOf(c, g.id).length < max);
      }

      // 3. 若現有組別皆已達人數上限（或完全無組別），動態建立新組別供剩餘學生分配
      if (!candidateGroups.length) {
        const groupSize = Math.max(1, Number(c.groupSize) || 4);
        const needNewGroups = Math.max(1, Math.ceil(unassignedStudents.length / groupSize));
        let seq = await nextSeq(db, 'groups', c.id);
        const newGroupStmts = [];
        const createdGroups = [];
        for (let i = 0; i < needNewGroups; i++) {
          const newGid = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5) + i;
          const newName = '第 ' + (c.groups.length + i + 1) + ' 組';
          newGroupStmts.push(db.prepare('INSERT INTO groups (id, course_id, name, seq) VALUES (?,?,?,?)')
            .bind(newGid, c.id, newName, seq++));
          createdGroups.push({ id: newGid, name: newName });
        }
        await db.batch(newGroupStmts);
        candidateGroups = createdGroups;
      }

      const stmts = [];
      const shuffled = shuffle(unassignedStudents);
      const groupCounts = {};
      candidateGroups.forEach(g => {
        groupCounts[g.id] = membersOf(c, g.id).length;
      });

      for (const s of shuffled) {
        // 依照候選組別目前人數由少到多排序
        const target = candidateGroups.slice().sort((a, b) => groupCounts[a.id] - groupCounts[b.id])[0];
        if (!target || groupCounts[target.id] >= max) {
          // 若所有候選組別皆已達人數上限，動態開新組收納剩餘組員
          const newGid = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
          const newName = '第 ' + (c.groups.length + candidateGroups.length + 1) + ' 組';
          const seq = await nextSeq(db, 'groups', c.id);
          stmts.push(db.prepare('INSERT INTO groups (id, course_id, name, seq) VALUES (?,?,?,?)')
            .bind(newGid, c.id, newName, seq));
          const newG = { id: newGid, name: newName };
          candidateGroups.push(newG);
          groupCounts[newGid] = 1;
          s.groupId = newGid;
          s.autoAssigned = true;
          stmts.push(db.prepare('UPDATE students SET group_id=?, auto_assigned=1 WHERE course_id=? AND id=?').bind(newGid, c.id, s.id));
          continue;
        }

        groupCounts[target.id]++;
        s.groupId = target.id;
        s.autoAssigned = true;
        stmts.push(db.prepare('UPDATE students SET group_id=?, auto_assigned=1 WHERE course_id=? AND id=?').bind(target.id, c.id, s.id));
      }

      stmts.push(makeLogStmt(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'teacher-auto-assign',
        detail: `老師執行系統隨機分配剩餘未分組學生（共分配 ${shuffled.length} 位學生至各組）`,
      }));

      if (stmts.length) await db.batch(stmts);
      return ok();
    }
    if (op === 'save-attendance-session') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const date = String(body.date || '').trim();
      if (!date) return bad('請填寫點名日期', 400);
      const timeSlot = String(body.timeSlot || '').trim();
      const name = String(body.name || '').trim();
      const existing = body.id && (c.attendanceSessions || []).find(x => x.id === body.id);
      const id = existing ? existing.id : ('as' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
      await db.prepare(`
        INSERT INTO attendance_sessions (id, course_id, date, time_slot, name, created_at)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT(course_id, id) DO UPDATE SET date=excluded.date, time_slot=excluded.time_slot, name=excluded.name
      `).bind(id, c.id, date, timeSlot, name, Date.now()).run();
      const isDaily = isDailySession({ id, name });
      const label = `${date}${timeSlot ? ` ${timeSlot}` : ''}${name ? ` ${name}` : (isDaily ? ' 一般日常點名' : '')}`;
      await logActivity(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'attendance-session-save',
        detail: `老師${existing ? '修改' : '新增'}點名時段「${label}」`,
      });
      return ok({ sessionId: id });
    }
    if (op === 'del-attendance-session') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const s = (c.attendanceSessions || []).find(x => x.id === body.sessionId);
      if (!s) return bad('點名時段不存在', 404);
      const isDaily = isDailySession(s);
      await db.batch([
        db.prepare('DELETE FROM attendance_records WHERE course_id=? AND session_id=?').bind(c.id, s.id),
        db.prepare('DELETE FROM attendance_unlocks WHERE course_id=? AND session_id=?').bind(c.id, s.id),
        db.prepare('DELETE FROM attendance_delegates WHERE course_id=? AND session_id=?').bind(c.id, s.id),
        db.prepare('DELETE FROM attendance_sessions WHERE course_id=? AND id=?').bind(c.id, s.id),
        makeLogStmt(db, {
          courseId: c.id,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-session-delete',
          detail: `老師刪除點名時段「${s.date}${s.timeSlot ? ` ${s.timeSlot}` : ''}${s.name ? ` ${s.name}` : (isDaily ? ' 一般日常點名' : '')}」及其所有點名紀錄`,
        }),
      ]);
      return ok();
    }
    if (op === 'save-course-schedule') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const days = Array.isArray(body.days) ? body.days : [];
      const byWeekday = new Map(days.map(d => [Number(d.weekday), d]));
      const stmts = [];
      for (let weekday = 0; weekday <= 6; weekday++) {
        const d = byWeekday.get(weekday) || {};
        const firstPeriodTime = String(d.firstPeriodTime || '').trim();
        if (firstPeriodTime && !isValidHm(firstPeriodTime)) return bad(`「${WEEKDAY_LABELS[weekday]}」上課時間格式錯誤，請用 HH:MM`, 400);
        const enabled = d.enabled === false ? 0 : 1;
        stmts.push(db.prepare(`
          INSERT INTO course_schedule (course_id, weekday, first_period_time, enabled) VALUES (?,?,?,?)
          ON CONFLICT(course_id, weekday) DO UPDATE SET first_period_time=excluded.first_period_time, enabled=excluded.enabled
        `).bind(c.id, weekday, firstPeriodTime, enabled));
      }
      stmts.push(makeLogStmt(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'attendance-reminder-schedule-save',
        detail: '老師更新每週課表（各星期第一節上課時間），用於點名自動提醒排程',
      }));
      await db.batch(stmts);
      return ok();
    }
    if (op === 'save-attendance-reminder') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const message = String(body.message || '').trim();
      const viceMessage = String(body.viceMessage || '').trim();
      const offsetMinutes = Math.max(0, Math.min(120, parseInt(body.offsetMinutes, 10) || 0));
      const viceDelayParsed = parseInt(body.viceDelayMinutes, 10);
      const viceDelayMinutes = Math.max(0, Math.min(120, Number.isNaN(viceDelayParsed) ? 5 : viceDelayParsed));
      const lineGroupId = String(body.lineGroupId || '').trim();
      const enabled = body.enabled === false ? 0 : 1;
      const isYmd = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
      const startDate = String(body.startDate || '').trim();
      const endDate = String(body.endDate || '').trim();
      if (startDate && !isYmd(startDate)) return bad('開學日格式錯誤', 400);
      if (endDate && !isYmd(endDate)) return bad('課程結束日格式錯誤', 400);
      if (startDate && endDate && startDate > endDate) return bad('開學日不可晚於課程結束日', 400);
      const rawExcluded = Array.isArray(body.excludedDates) ? body.excludedDates.map(s => String(s).trim()) : [];
      if (rawExcluded.some(s => !isYmd(s))) return bad('排除日期格式錯誤，請用 YYYY-MM-DD', 400);
      const excludedDates = [...new Set(rawExcluded)].sort();
      const geoLat = Number(body.geoLat) || 0, geoLng = Number(body.geoLng) || 0;
      const geoRadius = Math.max(0, Math.min(5000, parseInt(body.geoRadius, 10) || 0));
      if (geoRadius > 0 && (Math.abs(geoLat) > 90 || Math.abs(geoLng) > 180 || (!geoLat && !geoLng))) return bad('教室座標無效', 400);
      await upsertReminderSettings(db, c.id, { enabled, message, vice_message: viceMessage, offset_minutes: offsetMinutes, vice_delay_minutes: viceDelayMinutes, start_date: startDate, end_date: endDate, excluded_dates: JSON.stringify(excludedDates), line_group_id: lineGroupId, self_checkin: body.selfCheckin ? 1 : 0, geo_lat: geoLat, geo_lng: geoLng, geo_radius: geoRadius });
      await logActivity(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'attendance-reminder-settings-save',
        detail: `老師更新點名自動提醒設定：${enabled ? '已開啟' : '已關閉（例如寒暑假）'}，發送時間為第一節上課後 ${offsetMinutes} 分鐘，組長逾 ${viceDelayMinutes} 分鐘未點名再私訊副組長；有效期間 ${startDate || '不限'} ~ ${endDate || '不限'}，排除 ${excludedDates.length} 天`,
      });
      return ok();
    }
    if (op === 'geocode-address') {
      let hit;
      try {
        hit = await geocodeAddress(body.address);
      } catch (err) {
        return bad(String((err && err.message) || err), 400);
      }
      return json({ ok: true, lat: hit.lat, lng: hit.lng, display: hit.display, approx: hit.approx });
    }
    if (op === 'send-selfcheckin-instructions') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      try {
        await sendSelfCheckinInstructions(db, env, c.id);
      } catch (err) {
        return bad(String((err && err.message) || err), 400);
      }
      return ok();
    }
    if (op === 'selfcheckin-list') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      return ok(await listSelfCheckin(db, c.id, String(body.date || '')));
    }
    if (op === 'selfcheckin-review') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      try {
        await reviewSelfCheckin(db, c.id, String(body.date || ''), String(body.studentId || ''), body.decision === 'reject' ? 'reject' : 'accept');
      } catch (err) {
        return bad(String((err && err.message) || err), 404);
      }
      return ok(await listSelfCheckin(db, c.id, String(body.date || '')));
    }
    if (op === 'upload-attendance-schedule-screenshot') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      let base64;
      try {
        base64 = validateScreenshotDataUrl(body.dataUrl);
      } catch (err) {
        return bad(String((err && err.message) || err), 400);
      }
      const fileName = String(body.fileName || '課表截圖.png').trim();
      await upsertReminderSettings(db, c.id, { screenshot: base64, screenshot_name: fileName });
      await logActivity(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'attendance-reminder-schedule-upload',
        detail: `老師上傳課表截圖「${fileName}」`,
      });
      return ok();
    }
    if (op === 'delete-attendance-schedule-screenshot') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      await upsertReminderSettings(db, c.id, { screenshot: '', screenshot_name: '' });
      await logActivity(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'attendance-reminder-schedule-upload',
        detail: '老師刪除課表截圖',
      });
      return ok();
    }
    if (op === 'get-line-quota') {
      const [quota, teacherLineUserId, botInfo] = await Promise.all([
        getLineMessageQuota(env),
        getTeacherLineUserId(db),
        getLineBotInfo(env).catch(() => null),
      ]);
      return json({ ok: true, quota, teacherLineUserId, botInfo });
    }
    if (op === 'save-teacher-line-user-id') {
      const uid = await setTeacherLineUserId(db, body.teacherLineUserId);
      return json({ ok: true, teacherLineUserId: uid });
    }
    if (op === 'send-test-reminder') {
      const teacherLineUserId = await getTeacherLineUserId(db);
      if (!teacherLineUserId) {
        return bad('尚未綁定老師 LINE 帳號！請先以老師手機 LINE 私訊 aid 輸入「我是老師」或「clare8628」，或於下方設定欄位貼上您的 LINE User ID（U 開頭）儲存！', 400);
      }
      const type = String(body.type || 'cadre-leader');
      const isB1 = type.startsWith('b1');
      const courseId = body.courseId || (isB1 ? SELF_CHECKIN_COURSE_ID : (courses.find(x => x.id !== SELF_CHECKIN_COURSE_ID) || courses[0]).id);
      const c = course(courseId);
      const row = await getReminderSettingsRow(db, courseId);
      const label = c ? `${c.year} ${c.subject}` : '課程名稱';
      const baseUrl = (env && env.PUBLIC_BASE_URL) || 'https://groupmyclass.clare8628.workers.dev';
      let text = '', summary = '';

      if (type === 'cadre-leader') {
        const leaderMsg = (row && row.message && row.message.trim()) || '今日尚未完成組員點名，請儘速登入系統完成點名。';
        text = [
          `【${label}】點名提醒（測試訊息）`,
          `第 1 組 王大明 組長您好：`,
          leaderMsg,
          `點名系統：${baseUrl}/`,
        ].join('\n');
        summary = '發送幹部組長點名測試訊息至老師 LINE';
      } else if (type === 'cadre-vice') {
        const viceMsg = (row && row.vice_message && row.vice_message.trim()) || '今日組長尚未完成點名，請協助登入系統完成組員點名。';
        text = [
          `【${label}】點名提醒（副組長協助）（測試訊息）`,
          `第 1 組 陳小華 副組長您好：`,
          viceMsg,
          `點名系統：${baseUrl}/`,
        ].join('\n');
        summary = '發送幹部副組長點名測試訊息至老師 LINE';
      } else if (type === 'b1-first') {
        const b1Msg = (row && row.message && row.message.trim()) || '上課了，請以手機拍攝教室畫面完成自主點名。';
        text = [
          `【${label}】自主點名提醒（測試訊息）`,
          `王同學 您好：`,
          b1Msg,
          `點名連結（需登入）：${baseUrl}/checkin.html?c=${encodeURIComponent(courseId)}`,
        ].join('\n');
        summary = '發送 B1 自主點名第 1 次測試訊息至老師 LINE';
      } else if (type === 'b1-second') {
        const b1Msg2 = (row && row.vice_message && row.vice_message.trim()) || '【第二次提醒】上課了，請儘速以手機拍攝教室畫面完成自主點名。';
        text = [
          `【${label}】自主點名提醒（第二次）（測試訊息）`,
          `王同學 您好：`,
          b1Msg2,
          `點名連結（需登入）：${baseUrl}/checkin.html?c=${encodeURIComponent(courseId)}`,
        ].join('\n');
        summary = '發送 B1 自主點名第 2 次測試訊息至老師 LINE';
      } else {
        return bad('未知的測試類型', 400);
      }

      try {
        await sendLinePush(env, teacherLineUserId, text);
      } catch (err) {
        return bad(`LINE 推送失敗 (${(err && err.message) || err})`, 502);
      }
      await logLinePush(db, { courseId, kind: `test-${type}`, channel: 'direct', groupId: '老師測試私訊', summary, message: text });
      return json({ ok: true, message: '✅ 測試訊息已成功發送至老師 LINE 私訊！' });
    }
    if (op === 'send-attendance-reminder-test') {
      const teacherLineUserId = await getTeacherLineUserId(db);
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const row = await getReminderSettingsRow(db, c.id);
      const baseUrl = (env && env.PUBLIC_BASE_URL) || 'https://groupmyclass.clare8628.workers.dev';
      const label = `${c.year} ${c.subject}`;

      if (teacherLineUserId) {
        const text = c.id === SELF_CHECKIN_COURSE_ID
          ? `【${label}】自主點名提醒（測試訊息）\n王同學 您好：\n${(row && row.message) || '上課了，請以手機拍攝教室畫面完成自主點名。'}\n點名連結（需登入）：${baseUrl}/checkin.html?c=${encodeURIComponent(c.id)}`
          : `【${label}】點名提醒（測試訊息）\n第 1 組 王大明 您好：\n${(row && row.message) || DEFAULT_REMINDER_MESSAGE}\n點名系統：${baseUrl}/`;
        try {
          await sendLinePush(env, teacherLineUserId, text);
        } catch (err) {
          return bad(`LINE 發送失敗：${(err && err.message) || err}`, 502);
        }
        await logLinePush(db, { courseId: c.id, kind: 'attendance-test-teacher', channel: 'direct', groupId: '老師測試私訊', summary: '老師手動發送測試訊息至老師 LINE', message: text });
        return ok({ message: '測試訊息已成功私訊發送至老師 LINE！' });
      }
      return bad('尚未綁定老師 LINE 帳號！請先以老師手機 LINE 私訊 aid 輸入「我是老師」或「clare8628」完成綁定！', 400);
    }
    if (op === 'list-attendance-bindings') {
      const cid = body.courseId;
      const botInfo = await getLineBotInfo(env).catch(() => null);
      if (!cid || cid === 'all') {
        return ok(await listAttendanceBindings(db, 'all', botInfo));
      }
      const c = course(cid);
      if (!c) return bad('課程不存在', 404);
      return ok(await listAttendanceBindings(db, c.id, botInfo));
    }
    if (op === 'verify-line-friends') {
      const cid = body.courseId || 'all';
      if (cid !== 'all' && !course(cid)) return bad('課程不存在', 404);
      try {
        const result = await verifyLineFriends(db, env, cid);
        await logActivity(db, {
          courseId: cid,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'verify-line-friends',
          detail: `老師檢測 LINE 好友狀態：檢測 ${result.verifiedCount} 人，正常好友 ${result.friendCount} 人，封鎖/未加 ${result.blockedCount} 人`,
        });
        return ok(result);
      } catch (err) {
        return bad(String((err && err.message) || err), 502);
      }
    }
    if (op === 'send-attendance-binding-instructions') {
      const cid = body.courseId;
      if (!cid || cid === 'all') {
        try {
          const result = await sendLineBindingInstructions(db, env, 'all');
          await logActivity(db, {
            courseId: 'all',
            operatorRole: 'teacher',
            operatorId: 'teacher',
            operatorName: '老師',
            actionType: 'attendance-reminder-binding-notice',
            detail: `老師發送全體學生 LINE 綁定教學訊息：${result.detail}`,
          });
          return ok(result);
        } catch (err) {
          return bad(String((err && err.message) || err), 502);
        }
      }
      const c = course(cid);
      if (!c) return bad('課程不存在', 404);
      try {
        const result = await sendLineBindingInstructions(db, env, c.id);
        await logActivity(db, {
          courseId: c.id,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-reminder-binding-notice',
          detail: `老師發送 LINE 綁定教學訊息：${result.detail}`,
        });
        return ok(result);
      } catch (err) {
        return bad(String((err && err.message) || err), 502);
      }
    }
    if (op === 'send-care-survey-reminder') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      try {
        const result = await sendCareSurveyReminder(db, env, c.id);
        await logActivity(db, {
          courseId: c.id,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'survey-care-reminder',
          detail: `老師以 LINE 1 對 1 私訊發送生活關懷問卷填寫提醒：${result.detail}`,
        });
        return ok(result);
      } catch (err) {
        return bad(String((err && err.message) || err), 502);
      }
    }
    if (op === 'send-absence-survey-reminder') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const surveyId = String(body.surveyId || '');
      try {
        const result = await sendAbsenceSurveyReminder(db, env, c.id, surveyId);
        await logActivity(db, {
          courseId: c.id,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'survey-absence-reminder',
          detail: `老師以 LINE 1 對 1 私訊發送缺曠原因調查提醒：${result.detail}`,
        });
        return ok(result);
      } catch (err) {
        return bad(String((err && err.message) || err), 502);
      }
    }
    if (op === 'save-cadre-group-id') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const lineGroupId = String(body.lineGroupId || '').trim();
      await upsertReminderSettings(db, c.id, { line_group_id: lineGroupId });
      await logActivity(db, {
        courseId: c.id, operatorRole: 'teacher', operatorId: 'teacher', operatorName: '老師',
        actionType: 'reminder-group-id', detail: `老師於提醒管理設定 LINE 群組 ID(幹部)：${lineGroupId || '（清空）'}`,
      });
      return ok();
    }
    if (op === 'save-all-group-id') {
      const groupId = await setAllStudentsLineGroupId(db, body.groupId);
      await logActivity(db, {
        courseId: 'all', operatorRole: 'teacher', operatorId: 'teacher', operatorName: '老師',
        actionType: 'reminder-group-id', detail: `老師設定 LINE 群組 ID(全體)：${groupId || '（清空）'}`,
      });
      return ok({ allGroupId: groupId });
    }
    if (op === 'list-push-log') {
      return ok({ logs: await listLinePushLogs(db, 200) });
    }
    if (op === 'delete-push-log') {
      const logId = parseInt(body.id, 10);
      if (!logId) return bad('缺少紀錄 id', 400);
      await deleteLinePushLog(db, logId);
      return ok({ logs: await listLinePushLogs(db, 200) });
    }
    if (op === 'clear-push-log') {
      await clearLinePushLogs(db);
      return ok({ logs: [] });
    }
    if (op === 'save-survey-reminder-settings') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const kind = body.kind === 'absence' ? 'absence' : 'care';
      const surveyId = kind === 'absence' ? String(body.surveyId || '') : '';
      if (kind === 'absence' && !surveyId) return bad('缺少缺曠調查問卷 id', 400);
      const sendTime = String(body.sendTime || '09:00').trim();
      if (!isValidHm(sendTime)) return bad('發送時間格式錯誤，請用 HH:MM', 400);
      const patch = { enabled: body.enabled ? 1 : 0, send_time: sendTime };
      if (body.channel !== undefined) patch.channel = body.channel === 'cadre' ? 'cadre' : 'all';
      if (body.message !== undefined) patch.message = String(body.message || '').trim();
      await upsertSurveyReminderSettings(db, c.id, kind, surveyId, patch);
      await logActivity(db, {
        courseId: c.id, operatorRole: 'teacher', operatorId: 'teacher', operatorName: '老師',
        actionType: kind === 'care' ? 'survey-care-reminder-config' : 'survey-absence-reminder-config',
        detail: `老師設定${kind === 'care' ? '生活關懷問卷' : '缺曠原因調查'}自動提醒：${body.enabled ? '啟用' : '停用'}，每日 ${sendTime}，1 對 1 私訊推播`,
      });
      return ok();
    }
    if (op === 'bulk-set-survey-reminder-channel') {
      const kind = body.kind === 'absence' ? 'absence' : 'care';
      const channel = body.channel === 'cadre' ? 'cadre' : 'all';
      let n = 0;
      if (kind === 'care') {
        for (const c of courses) {
          if (!(c.careSurveys || []).length) continue;
          await upsertSurveyReminderSettings(db, c.id, 'care', '', { channel });
          n++;
        }
      } else {
        for (const c of courses) {
          for (const sv of (c.absenceSurveys || [])) {
            await upsertSurveyReminderSettings(db, c.id, 'absence', sv.id, { channel });
            n++;
          }
        }
      }
      await logActivity(db, {
        courseId: 'all', operatorRole: 'teacher', operatorId: 'teacher', operatorName: '老師',
        actionType: kind === 'care' ? 'survey-care-reminder-config' : 'survey-absence-reminder-config',
        detail: `老師於發送管道總覽一鍵將${kind === 'care' ? '生活關懷問卷' : '缺曠原因調查'}提醒管道全部切換為${channel === 'cadre' ? '幹部' : '全體'}群組（共 ${n} 項）`,
      });
      return ok();
    }
    if (op === 'set-attendance-unlock') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const s = (c.attendanceSessions || []).find(x => x.id === body.sessionId);
      if (!s) return bad('點名時段不存在', 404);
      await ensureSessionInDb(db, c.id, s);
      const groupId = body.groupId ? String(body.groupId) : '';
      const g = groupId ? c.groups.find(x => x.id === groupId) : null;
      const scopeLabel = groupId ? `「${g ? g.name : groupId}」` : '全部組別';
      if (body.allow) {
        const deadline = body.deadline !== undefined ? String(body.deadline) : '';
        await db.prepare('INSERT OR REPLACE INTO attendance_unlocks (course_id, session_id, group_id, deadline, created_at) VALUES (?,?,?,?,?)')
          .bind(c.id, s.id, groupId, deadline, Date.now()).run();
        await logActivity(db, {
          courseId: c.id,
          groupId,
          groupName: g ? g.name : '',
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-unlock',
          detail: `老師開放${scopeLabel}補登「${s.date}${s.timeSlot ? ` ${s.timeSlot}` : ''}」點名紀錄${deadline ? `（截止 ${deadline.replace('T', ' ')}）` : '（不限期）'}`,
        });
      } else {
        await db.prepare('DELETE FROM attendance_unlocks WHERE course_id=? AND session_id=? AND group_id=?').bind(c.id, s.id, groupId).run();
        await logActivity(db, {
          courseId: c.id,
          groupId,
          groupName: g ? g.name : '',
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-unlock',
          detail: `老師關閉${scopeLabel}對「${s.date}${s.timeSlot ? ` ${s.timeSlot}` : ''}」的點名補登權限`,
        });
      }
      return ok();
    }
    if (op === 'set-attendance-delegate') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const s = (c.attendanceSessions || []).find(x => x.id === body.sessionId);
      if (!s) return bad('點名時段不存在', 404);
      await ensureSessionInDb(db, c.id, s);
      const groupId = String(body.groupId || '');
      const g = c.groups.find(x => x.id === groupId);
      if (!g) return bad('組別不存在', 404);
      const delegate = await resolveStudent(db, env, c, body.delegateId);
      if (!delegate) return bad('找不到該學生', 404);
      const delegateGroup = c.groups.find(x => x.id === delegate.groupId);

      if (body.allow) {
        if (!delegate.isLeader && !delegate.isVice) return bad('僅能指定目前擔任組長或副組長的學生代理跨組點名', 400);
        if (delegate.groupId === groupId) return bad('該學生已屬於本組，無需代理', 400);
        await db.prepare('INSERT OR REPLACE INTO attendance_delegates (course_id, session_id, group_id, delegate_id, delegate_name, created_at) VALUES (?,?,?,?,?,?)')
          .bind(c.id, s.id, groupId, delegate.id, delegate.name, Date.now()).run();
        await logActivity(db, {
          courseId: c.id,
          groupId,
          groupName: g.name,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-delegate',
          targetId: delegate.id,
          targetName: delegate.name,
          detail: `老師授權 ${delegate.name} (${delegate.id})（原屬「${delegateGroup ? delegateGroup.name : '無組別'}」）跨組代理「${g.name}」於「${s.date}${s.timeSlot ? ` ${s.timeSlot}` : ''}」之點名`,
        });
      } else {
        await db.prepare('DELETE FROM attendance_delegates WHERE course_id=? AND session_id=? AND group_id=? AND delegate_id=?')
          .bind(c.id, s.id, groupId, delegate.id).run();
        await logActivity(db, {
          courseId: c.id,
          groupId,
          groupName: g.name,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-delegate',
          targetId: delegate.id,
          targetName: delegate.name,
          detail: `老師取消 ${delegate.name} (${delegate.id}) 跨組代理「${g.name}」於「${s.date}」之點名授權`,
        });
      }
      return ok();
    }
    if (op === 'clear-logs') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      // 日誌依管理頁分類清除：attendance* → 點名、survey* → 問卷、其餘 → 分組；未帶 category 則全部清除
      const where = LOG_CATEGORY_WHERE[body.category];
      await db.prepare('DELETE FROM activity_logs WHERE course_id = ?' + (where ? ` AND ${where}` : '')).bind(c.id).run();
      return ok();
    }
    if (op === 'revoke-absence') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const s = (c.attendanceSessions || []).find(x => x.id === body.sessionId);
      if (!s) return bad('點名時段不存在', 404);
      const st = await resolveStudent(db, env, c, body.studentId);
      if (!st) return bad('找不到該學生', 404);
      const rec = (c.attendanceRecords || []).find(r => r.sessionId === s.id && r.studentId === st.id);
      if (!rec || rec.status !== 'absent') return bad('該學生於此時段沒有缺曠紀錄', 400);
      const g = c.groups.find(x => x.id === rec.groupId);
      const isDaily = isDailySession(s);
      const label = `${s.date}${s.timeSlot ? ` ${s.timeSlot}` : ''}${s.name && !isDaily ? `「${s.name}」` : (isDaily ? '「一般日常點名」' : '')}`;
      // 撤銷＝改為出席，保留原點名者與建立時間，確保各組點名完成進度不受影響
      await db.batch([
        db.prepare('UPDATE attendance_records SET status=?, updated_at=? WHERE course_id=? AND session_id=? AND student_id=?')
          .bind('present', Date.now(), c.id, s.id, st.id),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: rec.groupId || '',
          groupName: g ? g.name : '',
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-revoke',
          targetId: st.id,
          targetName: st.name,
          detail: `老師撤銷 ${st.name} (${st.id}) 於${label}的缺曠紀錄（原點名者：${rec.markedByName || '未記錄'}），改為出席`,
        }),
      ]);
      return ok();
    }
    if (op === 'set-attendance-record') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const sessionId = String(body.sessionId || '');
      let s = (c.attendanceSessions || []).find(x => x.id === sessionId);
      // 老師可為任一過去日期補建一般日常點名時段
      const m = !s && sessionId.match(/^daily-(\d{4}-\d{2}-\d{2})$/);
      if (m && m[1] <= todayDateStr()) {
        s = { id: sessionId, date: m[1], timeSlot: '', name: '一般日常點名', isDaily: true, createdAt: Date.now() };
      }
      if (!s) return bad('點名時段不存在', 404);
      const st = await resolveStudent(db, env, c, body.studentId);
      if (!st) return bad('找不到該學生', 404);
      const status = body.status === 'absent' ? 'absent' : body.status === 'present' ? 'present' : '';
      if (!status) return bad('出缺席狀態錯誤', 400);
      const rec = (c.attendanceRecords || []).find(r => r.sessionId === s.id && r.studentId === st.id);
      if (rec && rec.status === status) return ok();
      await ensureSessionInDb(db, c.id, s);
      const groupId = rec ? rec.groupId : (st.groupId || '');
      const g = c.groups.find(x => x.id === groupId);
      const isDaily = isDailySession(s);
      const label = `${s.date}${s.timeSlot ? ` ${s.timeSlot}` : ''}${isDaily ? '「一般日常點名」' : (s.name ? `「${s.name}」` : '')}`;
      const zh = x => x === 'absent' ? '缺席' : '出席';
      const now = Date.now();
      // 修改既有紀錄保留原點名者（不影響各組點名完成進度與幹部表現統計）；新增紀錄以老師為點名者
      await db.batch([
        rec
          ? db.prepare('UPDATE attendance_records SET status=?, updated_at=? WHERE course_id=? AND session_id=? AND student_id=?')
            .bind(status, now, c.id, s.id, st.id)
          : db.prepare(`INSERT INTO attendance_records (course_id, session_id, student_id, group_id, status, marked_by_id, marked_by_name, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?)`).bind(c.id, s.id, st.id, groupId, status, 'teacher', '老師', now, now),
        makeLogStmt(db, {
          courseId: c.id,
          groupId,
          groupName: g ? g.name : '',
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'attendance-teacher-edit',
          targetId: st.id,
          targetName: st.name,
          detail: rec
            ? `老師修改 ${st.name} (${st.id}) 於${label}的點名紀錄，由「${zh(rec.status)}」改為「${zh(status)}」（原點名者：${rec.markedByName || '未記錄'}）`
            : `老師補登 ${st.name} (${st.id}) 於${label}的點名紀錄為「${zh(status)}」`,
        }),
      ]);
      return ok();
    }
    if (op === 'save-survey-period') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const start = body.surveyStart ? String(body.surveyStart).trim() : '';
      const end = body.surveyEnd ? String(body.surveyEnd).trim() : '';
      const hideUpcoming = body.hideUpcomingSurveys ? 1 : 0;
      const cb = careBatchOf(c, body.surveyId);
      if (!cb) return bad('生活關懷問卷不存在', 404);
      await db.prepare('UPDATE care_surveys SET survey_start=?, survey_end=?, hide_upcoming=? WHERE course_id=? AND id=?')
        .bind(start, end, hideUpcoming, c.id, cb.id).run();
      await logActivity(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'survey-period-set',
        targetId: '',
        targetName: '',
        detail: `老師設定${careTitleOf(cb)}開放時段：${start || '不限開始'} ~ ${end || '不限結束'}（${hideUpcoming ? '前台隱藏規劃中問卷' : '前台顯示規劃中問卷'}）`,
      });
      return ok();
    }
    if (op === 'update-survey-submission') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const studentId = String(body.studentId || '').trim();
      const st = c.students.find(s => s.id === studentId);
      if (!st) return bad('找不到該學生', 404);
      const category = String(body.category || '').trim();
      const content = String(body.content || '').trim();
      if (!category) return bad('請選擇輔導面向', 400);
      if (!content) return bad('請填寫自述內容', 400);

      const cb = careBatchOf(c, body.surveyId);
      if (!cb) return bad('生活關懷問卷不存在', 404);
      const existing = await db.prepare('SELECT * FROM survey_submissions WHERE course_id=? AND survey_id=? AND student_id=?').bind(c.id, cb.id, studentId).first();
      const now = Date.now();
      const prevCat = existing ? (existing.category || '') : '';
      const prevContent = existing ? (existing.content || '') : '';
      const diffParts = [];
      if (prevCat !== category) diffParts.push(`面向由「${prevCat}」修改為「${category}」`);
      if (prevContent !== content) diffParts.push('自述內容已由老師修改');
      const diffSummary = diffParts.join('；') || '老師修正問卷內容';

      await db.prepare(`
        INSERT INTO survey_submissions (course_id, survey_id, student_id, category, content, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(course_id, survey_id, student_id) DO UPDATE SET
          category = excluded.category,
          content = excluded.content,
          updated_at = excluded.updated_at
      `).bind(c.id, cb.id, studentId, category, content, existing ? existing.created_at : now, now).run();

      await db.prepare(`
        INSERT INTO survey_logs (course_id, survey_id, student_id, student_name, operator_role, operator_id, operator_name, action_type, prev_category, new_category, prev_content, new_content, diff_summary, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(c.id, cb.id, studentId, st.name, 'teacher', 'teacher', '老師', 'update', prevCat, category, prevContent, content, `老師修改：${diffSummary}`, now).run();

      await logActivity(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'survey-edit',
        targetId: studentId,
        targetName: st.name,
        detail: `老師修改學生 ${st.name} (${studentId}) 的${careTitleOf(cb)}：${diffSummary}`,
      });
      return ok();
    }
    if (op === 'delete-survey-submission') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const studentId = String(body.studentId || '').trim();
      const st = c.students.find(s => s.id === studentId);
      const stName = st ? st.name : studentId;
      const cb = careBatchOf(c, body.surveyId);
      if (!cb) return bad('生活關懷問卷不存在', 404);
      const existing = await db.prepare('SELECT * FROM survey_submissions WHERE course_id=? AND survey_id=? AND student_id=?').bind(c.id, cb.id, studentId).first();
      if (!existing) return bad('該筆問卷資料不存在', 404);

      const now = Date.now();
      await db.prepare('DELETE FROM survey_submissions WHERE course_id=? AND survey_id=? AND student_id=?').bind(c.id, cb.id, studentId).run();
      // 一併清理該學生於此份問卷的歷程日誌，確保測試或重新填寫乾淨
      await db.prepare('DELETE FROM survey_logs WHERE course_id=? AND survey_id=? AND student_id=?').bind(c.id, cb.id, studentId).run();

      await logActivity(db, {
        courseId: c.id,
        operatorRole: 'teacher',
        operatorId: 'teacher',
        operatorName: '老師',
        actionType: 'survey-delete',
        targetId: studentId,
        targetName: stName,
        detail: `老師刪除學生 ${stName} (${studentId}) 的${careTitleOf(cb)}紀錄`,
      });
      return ok();
    }
    if (op === 'get-survey-logs') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const studentId = body.studentId ? String(body.studentId).trim() : '';
      const cb = careBatchOf(c, body.surveyId);
      if (!cb) return bad('生活關懷問卷不存在', 404);
      let logs;
      if (studentId) {
        logs = await db.prepare('SELECT * FROM survey_logs WHERE course_id=? AND survey_id=? AND student_id=? ORDER BY created_at DESC').bind(c.id, cb.id, studentId).all();
      } else {
        logs = await db.prepare('SELECT * FROM survey_logs WHERE course_id=? AND survey_id=? ORDER BY created_at DESC LIMIT 500').bind(c.id, cb.id).all();
      }
      return json({ ok: true, logs: logs.results || [] });
    }
    if (op === 'clear-survey-logs') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const studentId = body.studentId ? String(body.studentId).trim() : '';
      const cb = careBatchOf(c, body.surveyId);
      if (!cb) return bad('生活關懷問卷不存在', 404);
      if (studentId) {
        const st = c.students.find(s => s.id === studentId);
        const stName = st ? st.name : studentId;
        await db.prepare('DELETE FROM survey_logs WHERE course_id=? AND survey_id=? AND student_id=?').bind(c.id, cb.id, studentId).run();
        await logActivity(db, {
          courseId: c.id,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'survey-logs-clear',
          targetId: studentId,
          targetName: stName,
          detail: `老師清除學生 ${stName} (${studentId}) 的${careTitleOf(cb)}修改歷程日誌`,
        });
      } else {
        await db.prepare('DELETE FROM survey_logs WHERE course_id=? AND survey_id=?').bind(c.id, cb.id).run();
        await logActivity(db, {
          courseId: c.id,
          operatorRole: 'teacher',
          operatorId: 'teacher',
          operatorName: '老師',
          actionType: 'survey-logs-clear-all',
          targetId: '',
          targetName: '',
          detail: `老師清空全班${careTitleOf(cb)}修改歷程日誌`,
        });
      }
      return ok();
    }
    /* ---- 缺曠原因調查：批次問卷卡片管理 ---- */
    const surveyLog = (c, actionType, detail, targetId = '', targetName = '') => logActivity(db, {
      courseId: c.id, operatorRole: 'teacher', operatorId: 'teacher', operatorName: '老師',
      actionType, targetId, targetName, detail,
    });
    const careOrderKeys = c => [...c.careSurveys.map(x => 'care:' + x.id), ...c.absenceSurveys.map(x => 'abs:' + x.id)];
    const cleanStudentIds = (c, ids) => {
      const valid = new Set(c.students.map(s => s.id));
      return [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter(id => valid.has(id));
    };
    if (op === 'save-absence-config') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const base = Math.floor(Number(body.absenceBase));
      const step = Math.floor(Number(body.absenceStep));
      if (!(base > 0) || !(step > 0)) return bad('起算節數與累增節數須為正整數', 400);
      await db.prepare('UPDATE courses SET abs_base=?, abs_step=? WHERE id=?').bind(base, step, c.id).run();
      await surveyLog(c, 'survey-absence-config', `老師設定缺曠輔導門檻：起算 ${base} 節、每增加 ${step} 節再一張輔導記錄`);
      return ok();
    }
    if (op === 'create-care-survey') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const subtitle = String(body.subtitle || '').trim().slice(0, 60);
      if (!subtitle) return bad('請輸入問卷副標題，例如 1152', 400);
      if (c.careSurveys.some(x => x.subtitle === subtitle)) return bad('已有相同副標題的生活關懷問卷', 400);
      const id = 'care_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
      const seq = c.careSurveys.reduce((m, x) => Math.max(m, x.seq), 0) + 1;
      await db.prepare('INSERT INTO care_surveys (id, course_id, subtitle, visible, seq, created_at) VALUES (?,?,?,1,?,?)')
        .bind(id, c.id, subtitle, seq, Date.now()).run();
      // 新卡片預設排在最後
      const order = c.surveyOrder.filter(k => careOrderKeys(c).includes(k));
      careOrderKeys(c).forEach(k => { if (!order.includes(k)) order.push(k); });
      order.push('care:' + id);
      await db.prepare('UPDATE courses SET survey_order=? WHERE id=?').bind(JSON.stringify(order), c.id).run();
      await surveyLog(c, 'survey-care-create', `老師新增生活關懷問卷「生活關懷問卷調查-${subtitle}」`);
      return ok({ surveyId: id });
    }
    if (op === 'update-care-survey' || op === 'save-care-subtitle') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const cb = careBatchOf(c, body.surveyId);
      if (!cb) return bad('生活關懷問卷不存在', 404);
      const subtitle = String(body.subtitle === undefined ? cb.subtitle : body.subtitle).trim().slice(0, 60);
      const visible = body.visible === undefined ? cb.visible : !!body.visible;
      await db.prepare('UPDATE care_surveys SET subtitle=?, visible=? WHERE course_id=? AND id=?').bind(subtitle, visible ? 1 : 0, c.id, cb.id).run();
      await surveyLog(c, 'survey-care-update', `老師更新生活關懷問卷副標題：${subtitle || '（無）'}（前台${visible ? '顯示' : '隱藏'}）`);
      return ok();
    }
    if (op === 'delete-care-survey') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const cb = c.careSurveys.find(x => x.id === body.surveyId);
      if (!cb) return bad('生活關懷問卷不存在', 404);
      if (c.careSurveys.length <= 1) return bad('至少需保留一份生活關懷問卷', 400);
      await db.batch([
        db.prepare('DELETE FROM care_surveys WHERE course_id=? AND id=?').bind(c.id, cb.id),
        db.prepare('DELETE FROM survey_submissions WHERE course_id=? AND survey_id=?').bind(c.id, cb.id),
        db.prepare('DELETE FROM survey_logs WHERE course_id=? AND survey_id=?').bind(c.id, cb.id),
        db.prepare('UPDATE courses SET survey_order=? WHERE id=?').bind(JSON.stringify(c.surveyOrder.filter(k => k !== 'care:' + cb.id)), c.id),
      ]);
      await surveyLog(c, 'survey-care-delete', `老師刪除${careTitleOf(cb)}及其全部填寫紀錄與日誌`);
      return ok();
    }
    if (op === 'create-absence-survey') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      let threshold = Math.floor(Number(body.threshold));
      if (!(threshold > 0)) threshold = c.absenceBase + c.absenceStep * c.absenceSurveys.length;
      const subtitle = String(body.subtitle || '').trim().slice(0, 60) || `達${threshold}節`;
      const studentIds = cleanStudentIds(c, body.studentIds);
      const id = 'abs_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
      const seq = c.absenceSurveys.reduce((m, x) => Math.max(m, x.seq), 0) + 1;
      await db.prepare('INSERT INTO absence_surveys (id, course_id, threshold, subtitle, visible, seq, student_ids, created_at) VALUES (?,?,?,?,1,?,?,?)')
        .bind(id, c.id, threshold, subtitle, seq, JSON.stringify(studentIds), Date.now()).run();
      // 新卡片預設排在最後
      const order = c.surveyOrder.filter(k => careOrderKeys(c).includes(k));
      careOrderKeys(c).forEach(k => { if (!order.includes(k)) order.push(k); });
      order.push('abs:' + id);
      await db.prepare('UPDATE courses SET survey_order=? WHERE id=?').bind(JSON.stringify(order), c.id).run();
      await surveyLog(c, 'survey-absence-create', `老師新增缺曠原因調查「${subtitle}」（需填寫學生 ${studentIds.length} 位）`);
      return ok({ surveyId: id });
    }
    if (op === 'update-absence-survey') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const sv = c.absenceSurveys.find(x => x.id === body.surveyId);
      if (!sv) return bad('問卷不存在', 404);
      const subtitle = body.subtitle !== undefined ? (String(body.subtitle).trim().slice(0, 60) || sv.subtitle) : sv.subtitle;
      const threshold = body.threshold !== undefined && Math.floor(Number(body.threshold)) > 0 ? Math.floor(Number(body.threshold)) : sv.threshold;
      const studentIds = body.studentIds !== undefined ? cleanStudentIds(c, body.studentIds) : sv.studentIds;
      const visible = body.visible !== undefined ? (body.visible ? 1 : 0) : (sv.visible ? 1 : 0);
      await db.prepare('UPDATE absence_surveys SET subtitle=?, threshold=?, student_ids=?, visible=? WHERE course_id=? AND id=?')
        .bind(subtitle, threshold, JSON.stringify(studentIds), visible, c.id, sv.id).run();
      await surveyLog(c, 'survey-absence-update', `老師更新缺曠原因調查「${subtitle}」（需填寫學生 ${studentIds.length} 位、前台${visible ? '顯示' : '隱藏'}）`);
      return ok();
    }
    if (op === 'delete-absence-survey') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const sv = c.absenceSurveys.find(x => x.id === body.surveyId);
      if (!sv) return bad('問卷不存在', 404);
      await db.batch([
        db.prepare('DELETE FROM absence_surveys WHERE course_id=? AND id=?').bind(c.id, sv.id),
        db.prepare('DELETE FROM absence_responses WHERE course_id=? AND survey_id=?').bind(c.id, sv.id),
        db.prepare('UPDATE courses SET survey_order=? WHERE id=?').bind(JSON.stringify(c.surveyOrder.filter(k => k !== 'abs:' + sv.id)), c.id),
      ]);
      await surveyLog(c, 'survey-absence-delete', `老師刪除缺曠原因調查「${sv.subtitle}」及其全部填寫紀錄`);
      return ok();
    }
    if (op === 'delete-absence-response') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const studentId = String(body.studentId || '');
      await db.prepare('DELETE FROM absence_responses WHERE course_id=? AND survey_id=? AND student_id=?')
        .bind(c.id, String(body.surveyId || ''), studentId).run();
      const st = c.students.find(s => s.id === studentId);
      await surveyLog(c, 'survey-absence-response-delete', `老師刪除學生 ${st ? st.name : studentId} (${studentId}) 的缺曠原因填寫`, studentId, st ? st.name : '');
      return ok();
    }
    if (op === 'save-survey-layout') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const valid = new Set(careOrderKeys(c));
      const order = [...new Set((Array.isArray(body.order) ? body.order : []).map(String))].filter(k => valid.has(k));
      valid.forEach(k => { if (!order.includes(k)) order.push(k); });
      await db.prepare('UPDATE courses SET survey_order=? WHERE id=?').bind(JSON.stringify(order), c.id).run();
      let note = '';
      const cb = body.careSurveyId ? c.careSurveys.find(x => x.id === body.careSurveyId) : null;
      if (cb && body.careVisible !== undefined) {
        await db.prepare('UPDATE care_surveys SET visible=? WHERE course_id=? AND id=?').bind(body.careVisible ? 1 : 0, c.id, cb.id).run();
        note = `（${careTitleOf(cb)}前台${body.careVisible ? '顯示' : '隱藏'}）`;
      }
      await surveyLog(c, 'survey-layout', `老師調整問卷卡片排序與顯示${note}`);
      return ok();
    }
    if (op === 'simulate-student') {
      const c = course(body.courseId);
      if (!c) return bad('課程不存在', 404);
      const studentId = String(body.studentId || '').trim();
      const st = c.students.find(s => s.id === studentId);
      if (!st) return bad('找不到該學生', 404);
      const token = await makeToken(db, env, {
        role: 'student',
        id: st.id,
        courseId: c.id,
        simulatedBy: 'teacher'
      });
      return ok({
        session: { role: 'student', id: st.id, courseId: c.id, simulatedBy: 'teacher' }
      }, { 'set-cookie': sessionCookie(token) });
    }
    return bad('未知操作：' + op, 400);
  }

  /* ---- 學生（全體學生均可填寫生活關懷問卷，組長/副組長具額外權限） ---- */
  if (!session || session.role !== 'student') return bad('請先登入', 401);
  const c = course(session.courseId);
  if (!c) return bad('課程不存在', 404);
  const self = c.students.find(s => s.id === session.id);
  if (!self) return bad('學生不存在', 404);

  const myGroup = self.groupId ? c.groups.find(g => g.id === self.groupId) : null;
  const canEdit = canGroupLeaderEdit(c, myGroup);

  if (action === 'submit-absence-reason') {
    const sv = c.absenceSurveys.find(x => x.id === body.surveyId);
    if (!sv || !sv.visible) return bad('問卷不存在或未開放（Phiếu khảo sát không tồn tại hoặc chưa mở）', 404);
    if (!sv.studentIds.includes(self.id)) return bad('您不在本次缺曠原因調查的填寫名單中（Bạn không nằm trong danh sách điền phiếu này）', 403);
    const reason = String(body.reason || '').trim().slice(0, 2000);
    if (!reason) return bad('請填寫缺曠原因說明（Vui lòng nhập lý do vắng mặt）', 400);
    const now = Date.now();
    const existing = c.absenceResponses.find(r => r.surveyId === sv.id && r.studentId === self.id);
    if (existing && existing.reason === reason) return ok({ message: '內容未變更（Không có thay đổi）' });
    await db.prepare(`
      INSERT INTO absence_responses (course_id, survey_id, student_id, reason, created_at, updated_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(course_id, survey_id, student_id) DO UPDATE SET reason = excluded.reason, updated_at = excluded.updated_at
    `).bind(c.id, sv.id, self.id, reason, existing ? existing.createdAt : now, now).run();
    await logActivity(db, {
      courseId: c.id,
      groupId: self.groupId || '',
      groupName: myGroup ? myGroup.name : '',
      operatorRole: self.isLeader ? 'leader' : self.isVice ? 'vice' : 'student',
      operatorId: self.id,
      operatorName: self.name,
      actionType: 'survey-absence-submit',
      targetId: self.id,
      targetName: self.name,
      detail: `學生 ${self.name} (${self.id}) ${existing ? '修改' : '填寫'}缺曠原因調查「${sv.subtitle}」`,
    });
    return ok();
  }

  if (action === 'submit-survey') {
    const cb = careBatchOf(c, body.surveyId);
    if (!cb || !cb.visible) return bad('問卷不存在或未開放（Phiếu khảo sát không tồn tại hoặc chưa mở）', 404);
    const start = cb.surveyStart || '';
    const end = cb.surveyEnd || '';
    const now = Date.now();
    if (start && now < parseDate(start)) {
      return bad('問卷尚未開放填寫（Chưa đến thời gian mở khảo sát：' + start.replace('T', ' ') + '）', 400);
    }
    if (end && now > parseDate(end)) {
      return bad('問卷填寫已截止（Đã quá hạn điền phiếu khảo sát：' + end.replace('T', ' ') + '）', 400);
    }
    const category = String(body.category || '').trim();
    const content = String(body.content || '').trim();
    if (!category) return bad('請選擇輔導面向（Vui lòng chọn hướng tư vấn）', 400);
    if (!content) return bad('請填寫自述目前狀況或反映問題（Vui lòng mô tả tình hình hoặc phản ánh vấn đề）', 400);

    const existing = await db.prepare('SELECT * FROM survey_submissions WHERE course_id=? AND survey_id=? AND student_id=?').bind(c.id, cb.id, self.id).first();
    const prevCat = existing ? (existing.category || '') : '';
    const prevContent = existing ? (existing.content || '') : '';

    if (existing && prevCat === category && prevContent === content) {
      return ok({ message: '內容未變更（Không có thay đổi）' });
    }

    const diffParts = [];
    if (existing) {
      if (prevCat !== category) diffParts.push(`輔導面向由「${prevCat}」修改為「${category}」`);
      if (prevContent !== content) diffParts.push('自述內容已更新');
    }
    const diffSummary = existing ? (diffParts.join('；') || '學生更新問卷內容') : `首次填寫問卷 (面向: ${category})`;
    const actType = existing ? 'update' : 'create';

    await db.prepare(`
      INSERT INTO survey_submissions (course_id, survey_id, student_id, category, content, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(course_id, survey_id, student_id) DO UPDATE SET
        category = excluded.category,
        content = excluded.content,
        updated_at = excluded.updated_at
    `).bind(c.id, cb.id, self.id, category, content, existing ? existing.created_at : now, now).run();

    await db.prepare(`
      INSERT INTO survey_logs (course_id, survey_id, student_id, student_name, operator_role, operator_id, operator_name, action_type, prev_category, new_category, prev_content, new_content, diff_summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(c.id, cb.id, self.id, self.name, 'student', self.id, self.name, actType, prevCat, category, prevContent, content, diffSummary, now).run();

    await logActivity(db, {
      courseId: c.id,
      groupId: self.groupId || '',
      groupName: myGroup ? myGroup.name : '',
      operatorRole: self.isLeader ? 'leader' : self.isVice ? 'vice' : 'student',
      operatorId: self.id,
      operatorName: self.name,
      actionType: 'survey-submit',
      targetId: self.id,
      targetName: self.name,
      detail: `學生 ${self.name} (${self.id}) ${existing ? '修改' : '填寫'}${careTitleOf(cb)}：${diffSummary}`,
    });

    return ok();
  }

  if (action === 'change-student-password') {
    if (!self.isLeader && !self.isVice) return bad('僅組長或副組長可修改個人密碼（Chỉ nhóm trưởng hoặc nhóm phó mới có thể đổi mật khẩu）', 403);
    const current = String(body.current || '').trim();
    const next = String(body.next || '').trim();
    if (!current) return bad('請輸入目前密碼（Vui lòng nhập mật khẩu hiện tại）', 400);
    if (next.length < 4) return bad('新密碼長度至少需 4 碼（Mật khẩu mới phải có ít nhất 4 ký tự）', 400);

    // 驗證目前密碼：若尚未修改過，預設密碼為學號
    let currentValid = false;
    if (self.password_hash) {
      currentValid = (await sha256(current)) === self.password_hash;
    } else {
      currentValid = current === self.id;
    }
    if (!currentValid) return bad('目前密碼不正確（Mật khẩu hiện tại không đúng. Lần đầu đổi hãy dùng mã SV）', 401);

    const newHash = await sha256(next);
    await db.prepare('UPDATE students SET password_hash=? WHERE course_id=? AND id=?')
      .bind(newHash, c.id, self.id).run();

    const roleLabel = self.isLeader ? '組長' : '副組長';
    const gName = myGroup ? `「${myGroup.name}」` : '';
    await logActivity(db, {
      courseId: c.id,
      groupId: self.groupId || '',
      groupName: myGroup ? myGroup.name : '',
      operatorRole: self.isLeader ? 'leader' : 'vice',
      operatorId: self.id,
      operatorName: self.name,
      actionType: 'password-change',
      targetId: self.id,
      targetName: self.name,
      detail: `${roleLabel} ${self.name} (${self.id}) 修改個人登入密碼`,
    });
    return ok();
  }

  if (action === 'claim-leader') {
    if (deadlinePassed(c)) return bad('已超過分組截止時間，無法再登記為組長（Đã hết hạn chia nhóm, không thể đăng ký làm nhóm trưởng）', 403);
    let gid = self.groupId;
    let gName = '';
    const stmts = [];
    if (!gid) {
      const empty = c.groups.find(g => !membersOf(c, g.id).length);
      if (empty) {
        gid = empty.id;
        gName = empty.name;
      } else {
        gid = 'g' + Date.now().toString(36);
        gName = '第 ' + (c.groups.length + 1) + ' 組';
        const seq = await nextSeq(db, 'groups', c.id);
        stmts.push(db.prepare('INSERT INTO groups (id, course_id, name, seq) VALUES (?,?,?,?)')
          .bind(gid, c.id, gName, seq));
      }
    } else {
      const g = c.groups.find(x => x.id === gid);
      gName = g ? g.name : '';
    }
    if (membersOf(c, gid).some(m => m.isLeader && m.id !== self.id)) return bad('本組已有組長（Nhóm này đã có nhóm trưởng）', 409);
    stmts.push(db.prepare('UPDATE students SET group_id=?, is_leader=1, is_vice=0, auto_assigned=0 WHERE course_id=? AND id=?')
      .bind(gid, c.id, self.id));
    stmts.push(makeLogStmt(db, {
      courseId: c.id,
      groupId: gid,
      groupName: gName,
      operatorRole: 'leader',
      operatorId: self.id,
      operatorName: self.name,
      actionType: 'claim-leader',
      targetId: self.id,
      targetName: self.name,
      detail: `學生 ${self.name} (${self.id}) 登記為「${gName}」組長`,
    }));
    await db.batch(stmts);
    return ok();
  }
  if (action === 'unclaim-leader') {
    if (!canEdit) return bad('已超過分組截止時間，無法取消組長身分（Đã hết hạn chia nhóm, không thể hủy quyền nhóm trưởng）', 403);
    const g = c.groups.find(x => x.id === self.groupId);
    const gName = g ? g.name : '';
    const vice = membersOf(c, self.groupId).find(m => m.isVice && m.id !== self.id);
    if (vice) {
      // 副組長自動晉級組長，原組長退為一般組員
      await db.batch([
        db.prepare('UPDATE students SET is_leader=0 WHERE course_id=? AND id=?').bind(c.id, self.id),
        db.prepare('UPDATE students SET is_leader=1, is_vice=0 WHERE course_id=? AND id=?').bind(c.id, vice.id),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: self.groupId,
          groupName: gName,
          operatorRole: 'leader',
          operatorId: self.id,
          operatorName: self.name,
          actionType: 'unclaim-leader',
          targetId: vice.id,
          targetName: vice.name,
          detail: `組長 ${self.name} (${self.id}) 放棄組長身分，副組長 ${vice.name} (${vice.id}) 自動晉級為「${gName}」組長`,
        }),
      ]);
    } else {
      await db.batch([
        db.prepare('UPDATE students SET is_leader=0 WHERE course_id=? AND id=?').bind(c.id, self.id),
        makeLogStmt(db, {
          courseId: c.id,
          groupId: self.groupId,
          groupName: gName,
          operatorRole: 'leader',
          operatorId: self.id,
          operatorName: self.name,
          actionType: 'unclaim-leader',
          targetId: self.id,
          targetName: self.name,
          detail: `組長 ${self.name} (${self.id}) 放棄「${gName}」組長身分`,
        }),
      ]);
    }
    return ok();
  }
  if (action === 'submit-peer-eval') {
    if (!self.isLeader) return bad('僅組長可進行評分（Chỉ nhóm trưởng mới có thể đánh giá）', 403);
    if (!myGroup) return bad('尚未加入組別（Chưa vào nhóm）', 400);
    if (!myGroup.peerEvalOpen) return bad('老師尚未開放本組組長評分權限（Giáo viên chưa mở quyền đánh giá cho nhóm này）', 403);
    if (evalDeadlinePassed(myGroup)) return bad('組長評分截止時間已過，無法再提交評分（Đã quá hạn đánh giá, không thể nộp điểm）', 403);

    const evaluations = Array.isArray(body.evaluations) ? body.evaluations : [];
    const maxB = Number(c.maxBonus) > 0 ? Number(c.maxBonus) : 10;
    const stmts = [];
    for (const ev of evaluations) {
      const target = await resolveStudent(db, env, c, ev.studentId);
      if (!target || target.groupId !== self.groupId || target.id === self.id) continue;
      const bonus = Math.max(0, Math.min(maxB, parseInt(ev.penalty) || 0));
      const comment = String(ev.comment || '').trim().slice(0, 100);
      stmts.push(db.prepare('UPDATE students SET peer_penalty=?, peer_comment=? WHERE course_id=? AND id=?')
        .bind(bonus, comment, c.id, target.id));
    }
    // 標記該組組長已完成送出評分
    stmts.push(db.prepare('UPDATE groups SET peer_eval_submitted=1 WHERE course_id=? AND id=?')
      .bind(c.id, self.groupId));
    stmts.push(makeLogStmt(db, {
      courseId: c.id,
      groupId: self.groupId,
      groupName: myGroup.name,
      operatorRole: 'leader',
      operatorId: self.id,
      operatorName: self.name,
      actionType: 'peer-eval',
      detail: `組長 ${self.name} (${self.id}) 完成送出「${myGroup.name}」期末組長評分`,
    }));
    if (stmts.length) await db.batch(stmts);
    return ok();
  }
  if (action === 'mark-attendance') {
    if (!self.isLeader && !self.isVice) return bad('僅組長或副組長可執行點名（Chỉ nhóm trưởng hoặc nhóm phó mới có thể điểm danh）', 403);
    const today = todayDateStr();
    let session = (c.attendanceSessions || []).find(x => x.id === body.sessionId);
    if (!session && (body.sessionId === `daily-${today}` || body.sessionId === 'daily')) {
      session = { id: `daily-${today}`, courseId: c.id, date: today, timeSlot: '', name: '一般日常點名', isDaily: true, createdAt: Date.now() };
    }
    if (!session) return bad('點名時段不存在（Buổi điểm danh không tồn tại）', 404);

    const targetGroupId = body.groupId ? String(body.groupId) : self.groupId;
    if (!targetGroupId) return bad('尚未加入組別（Chưa vào nhóm）', 400);

    let isDelegate = false;
    if (targetGroupId !== self.groupId) {
      isDelegate = (c.attendanceDelegates || []).some(d => d.sessionId === session.id && d.groupId === targetGroupId && d.delegateId === self.id);
      if (!isDelegate) return bad('您未被授權代理該組點名（Bạn chưa được ủy quyền điểm danh nhóm này）', 403);
    }
    if (!isDelegate && !isAttendanceEditable(session, c.attendanceUnlocks || [], targetGroupId)) {
      return bad('已超過當日，點名紀錄已鎖定，需老師開放補登權限（Đã qua ngày, bản điểm danh đã khóa, cần nhờ giáo viên mở quyền）', 403);
    }

    // 確保點名時段已持久化至資料庫（特別是當日自動生成的日常點名時段）
    await ensureSessionInDb(db, c.id, session);

    const g = c.groups.find(x => x.id === targetGroupId);
    const gName = g ? g.name : '';
    const selfGroup = c.groups.find(x => x.id === self.groupId);
    const existingByStudent = {};
    (c.attendanceRecords || [])
      .filter(r => r.sessionId === session.id && r.groupId === targetGroupId)
      .forEach(r => { existingByStudent[r.studentId] = { status: r.status, createdAt: r.createdAt }; });

    const now = Date.now();
    const roleLabel = self.isLeader ? '組長' : '副組長';
    const delegateNote = isDelegate ? `（跨組代理，原屬「${selfGroup ? selfGroup.name : ''}」）` : '';
    const isDaily = isDailySession(session);
    const sessionLabel = isDaily
      ? `${session.date}「一般日常點名」`
      : `${session.date}${session.timeSlot ? ` ${session.timeSlot}` : ''}${session.name ? `「${session.name}」` : ''}`;
    const stmts = [];
    for (const rec of (Array.isArray(body.records) ? body.records : [])) {
      const t = await resolveStudent(db, env, c, rec.studentId);
      if (!t || t.groupId !== targetGroupId) continue;
      const status = rec.status === 'absent' ? 'absent' : 'present';
      const prior = existingByStudent[t.id];
      const createdAt = prior ? prior.createdAt : now;
      stmts.push(db.prepare(`
        INSERT OR REPLACE INTO attendance_records
          (course_id, session_id, student_id, group_id, status, marked_by_id, marked_by_name, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).bind(c.id, session.id, t.id, targetGroupId, status, self.id, self.name, createdAt, now));

      if (!prior) {
        stmts.push(makeLogStmt(db, {
          courseId: c.id,
          groupId: targetGroupId,
          groupName: gName,
          operatorRole: self.isLeader ? 'leader' : 'vice',
          operatorId: self.id,
          operatorName: self.name,
          actionType: 'attendance-mark',
          targetId: t.id,
          targetName: t.name,
          detail: `${roleLabel} ${self.name} (${self.id})${delegateNote} 於「${gName}」${sessionLabel}點名，將 ${t.name} (${t.id}) 標記為「${status === 'absent' ? '缺席' : '出席'}」`,
          createdAt: now,
        }));
      } else if (prior.status !== status) {
        stmts.push(makeLogStmt(db, {
          courseId: c.id,
          groupId: targetGroupId,
          groupName: gName,
          operatorRole: self.isLeader ? 'leader' : 'vice',
          operatorId: self.id,
          operatorName: self.name,
          actionType: 'attendance-correct',
          targetId: t.id,
          targetName: t.name,
          detail: `${roleLabel} ${self.name} (${self.id})${delegateNote} 修正「${gName}」${sessionLabel}點名紀錄，將 ${t.name} (${t.id}) 由「${prior.status === 'absent' ? '缺席' : '出席'}」改為「${status === 'absent' ? '缺席' : '出席'}」`,
          createdAt: now,
        }));
      }
    }
    if (stmts.length) await db.batch(stmts);
    return ok();
  }

  if (!self.isLeader && !self.isVice) return bad('僅組長或副組長可操作（Chỉ nhóm trưởng hoặc nhóm phó mới có thể thao tác）', 403);
  if (!canEdit) return bad('已超過分組截止時間，不得更換組員（Đã hết hạn chia nhóm, không thể đổi thành viên）', 403);

  const roleTitle = self.isLeader ? '組長' : '副組長';
  const roleOp = self.isLeader ? 'leader' : 'vice';

  if (action === 'pick') {
    const curMembers = membersOf(c, self.groupId);
    const max = cap(c);
    if (curMembers.length >= max) {
      return bad(`本組現有成員數（${curMembers.length} 人）已達或高於上限（${max} 人），只能刪減組員釋出至未分配名單，無法再新增組員。（Nhóm đã đủ hoặc vượt quá số lượng tối đa ${max} người, chỉ có thể loại bớt, không thể thêm thành viên）。`, 409);
    }
    const t = await resolveStudent(db, env, c, body.studentId);
    if (!t) return bad('學生不存在（Sinh viên không tồn tại）', 404);
    if (t.groupId) return bad('該生已被分組（Sinh viên này đã vào nhóm khác）', 409);
    const g = myGroup || c.groups.find(x => x.id === self.groupId);
    const gName = g ? g.name : '';
    const detail = `${roleTitle} ${self.name} (${self.id}) 將組員 ${t.name} (${t.id}) 加入「${gName}」`;
    await db.batch([
      db.prepare('UPDATE students SET group_id=?, auto_assigned=0 WHERE course_id=? AND id=?')
        .bind(self.groupId, c.id, t.id),
      makeLogStmt(db, {
        courseId: c.id,
        groupId: self.groupId,
        groupName: gName,
        operatorRole: roleOp,
        operatorId: self.id,
        operatorName: self.name,
        actionType: 'pick',
        targetId: t.id,
        targetName: t.name,
        detail,
      }),
    ]);
    return ok();
  }
  if (action === 'drop') {
    const curMembers = membersOf(c, self.groupId);
    const min = minCap(c);
    if (curMembers.length <= min) {
      return bad(`本組現有成員數（${curMembers.length} 人）已低於或等於下限（${min} 人），只能新增組員，無法再刪減成員。（Nhóm đang ở mức tối thiểu ${min} người, chỉ có thể thêm, không thể loại bớt thành viên）。`, 400);
    }
    const t = await resolveStudent(db, env, c, body.studentId);
    if (!t || t.groupId !== self.groupId || t.id === self.id) return bad('無法移出該學生（Không thể loại sinh viên này）', 400);
    // 組長與副組長均不能移除組長
    if (t.isLeader) return bad('無法移出組長（Không thể loại nhóm trưởng）', 400);
    const g = myGroup || c.groups.find(x => x.id === self.groupId);
    const gName = g ? g.name : '';
    const detail = `${roleTitle} ${self.name} (${self.id}) 將組員 ${t.name} (${t.id}) 釋出至未分組名單（原組別：「${gName}」）`;
    await db.batch([
      db.prepare('UPDATE students SET group_id=NULL, is_vice=0, auto_assigned=0 WHERE course_id=? AND id=?')
        .bind(c.id, t.id),
      makeLogStmt(db, {
        courseId: c.id,
        groupId: self.groupId,
        groupName: gName,
        operatorRole: roleOp,
        operatorId: self.id,
        operatorName: self.name,
        actionType: 'drop',
        targetId: t.id,
        targetName: t.name,
        detail,
      }),
    ]);
    return ok();
  }
  if (action === 'toggle-vice') {
    const t = await resolveStudent(db, env, c, body.studentId);
    if (!t || t.groupId !== self.groupId || t.id === self.id) return bad('無法指定該學生', 400);
    const on = t.isVice ? 0 : 1;
    const g = myGroup || c.groups.find(x => x.id === self.groupId);
    const gName = g ? g.name : '';
    const detail = `組長 ${self.name} (${self.id}) ${on ? '指定' : '取消'} ${t.name} (${t.id}) 為「${gName}」副組長`;
    await db.batch([
      db.prepare('UPDATE students SET is_vice=0 WHERE course_id=? AND group_id=?').bind(c.id, self.groupId),
      db.prepare('UPDATE students SET is_vice=? WHERE course_id=? AND id=?').bind(on, c.id, t.id),
      makeLogStmt(db, {
        courseId: c.id,
        groupId: self.groupId,
        groupName: gName,
        operatorRole: 'leader',
        operatorId: self.id,
        operatorName: self.name,
        actionType: 'toggle-vice',
        targetId: t.id,
        targetName: t.name,
        detail,
      }),
    ]);
    return ok();
  }
  return bad('未知操作：' + action, 400);
}
