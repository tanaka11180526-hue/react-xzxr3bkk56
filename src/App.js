import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { load, save, remove as removeKey, makeId, usePersisted } from "./lib/storage";
import { DAY_MS, addDays, dayStart, nextMidnight, splitByDay, toKey, todayKey } from "./lib/time";
import { syncTaskNames, prevDayReviewLast, combinePrevDayReviews, isExamPlan, isPrevDayReview, isTaskDone, prevDayReviewTask, applyRoll, rollItem, rollKey } from "./lib/tasks";
import * as sync from "./lib/sync";
import { BREAK_LIMIT_MS, DEFAULT_SUBJECTS, PAUSE_LIMIT_MS, RECORDS_FROM } from "./lib/constants";
import TimerTab from "./components/TimerTab";
import LongStudyCheck from "./components/LongStudyCheck";
import DoneDateSheet from "./components/DoneDateSheet";
import CalendarTab from "./components/CalendarTab";
import StatsTab from "./components/StatsTab";
import Settings from "./components/Settings";
import LogEditor from "./components/LogEditor";
import DailyReport from "./components/DailyReport";
import Splash from "./components/Splash";

const MIN_LOG_MS = 5000;
// 勉強の記録は1分未満なら残さない（押し間違い・すぐ止めた分。2026-10-15 本人の希望。休憩は今まで通り5秒）
const MIN_STUDY_LOG_MS = 60 * 1000;
const IDLE = { mode: "idle" };
const EMPTY_OUTBOX = { up: {}, del: {} };

// 旧バージョンの記録には id がないので、開始時刻から決まる id を付ける
function withIds(list, prefix) {
  return (Array.isArray(list) ? list : [])
    .filter((l) => l && l.end > l.start)
    .map((l) => (l.id ? l : { ...l, id: prefix + "_" + l.start + (l.subjectId ? "_" + l.subjectId : "") }));
}

// 旧バージョンのタイマー状態（個別のキー）を引き継ぐ
function loadTimer() {
  const t = load("cpa_timer", null);
  if (t && t.mode) return t;
  const num = (k) => {
    const v = load(k, null);
    return v ? Number(v) : null;
  };
  const active = load("cpa_active_subject", ""), start = num("cpa_timer_start");
  if (active && start) return { mode: "study", subjectId: active, start };
  const paused = load("cpa_paused_subject", ""), pStart = num("cpa_paused_timer_start"), pAt = num("cpa_paused_at");
  if (paused && pStart && pAt) return { mode: "paused", subjectId: paused, start: pStart, pausedAt: pAt };
  const breakStart = num("cpa_break_start");
  if (breakStart) return { mode: "break", start: breakStart };
  return IDLE;
}
// 休憩が自動で終わる時刻（3時間後か、その日の終わりの早いほう）
export function breakEnd(start) {
  return Math.min(start + BREAK_LIMIT_MS, nextMidnight(start));
}

// 一度だけ行うデータ整理。シートの科目に合わせたときに消した旧科目の記録を付け替え、
// 止め忘れて長くなった休憩を切り詰め、科目名が変わった記録をシートに送り直す
const MIGRATION_KEY = "cpa_migrated_v3";
const NOTES_SEEDED_KEY = "cpa_notes_seeded_v1";
// 勉強の計測がこれ以上続いていたら、止め忘れていないか聞く
const LONG_STUDY_MS = 2 * 3600 * 1000;

// 一度だけ行う休憩の掃除（計測の切り忘れ・重なって入った休憩）。どれも本人と確認した分
const BREAK_CLEANUPS = [
  {
    key: "cpa_break_cleanup_v1", // 2026-10-07
    del: [
      "b_1780124465717", // 5/30 16:01〜19:01
      "b_1784810932917", // 7/23 21:48〜0:00
      "b_1786178436167", // 8/8 17:40〜20:40
      "b_1780652700000", // 6/5 18:45〜19:16（18:40〜19:16 と重なり）
      "b_1780653000000", // 6/5 18:50〜19:14（同上）
      "b_1781320800000", // 6/13 12:20〜12:39（12:15〜12:39 と重なり）
    ],
    trim: { b_1781410588917: 1781413200000 }, // 6/14 13:16〜15:39 → 14:00 まで
  },
  {
    key: "cpa_break_cleanup_v2", // 2026-10-07
    del: [
      "b_1787392463478", // 8/22 18:54〜21:54
      "b_1788951296245", // 9/9 19:54〜22:54
    ],
    trim: {},
  },
];
// 一度だけ行う、前日の復習の記録の名前そろえ（2026-10-15 本人の依頼）。
// 論点の名前で計った記録を「前日の復習(10/14分)」の形にし、10/15 10:31〜11:16 のやること空の記録をこの日の前日の復習にする
const PREV_REVIEW_TASK_FIX = { key: "cpa_prev_review_task_v1", set: { s_mv8wrb7y_p8q6g: "前日の復習(10/14分)" } };
// 一度だけ行う、記録を始めた日（RECORDS_FROM＝9/21、租税の論文対策講義1の日）より前の勉強と休憩の記録の削除（2026-10-16 本人の依頼）。
// iPhone からもシートの「アプリ記録」からも消す
const RECORDS_CLEANUP_KEY = "cpa_records_from_0921_v1";
// 一度だけ行う、別のアプリで計っていた分の取り込み（2026-10-16 本人の依頼。スクショの日ごとの合計から）。
// その日の合計が別のアプリの時間になるように、本人の記録（手で入れた分も含む）では足りない分だけを入れる。
// 科目はわからないので 租税 3/4・管理 1/8・財計 1/8 に分け、その日の本人の記録の後ろ（なければ 9:00）から順に並べる（時刻は目安）。手動の印を付けてシートにも送る。
// v1（s_imp_）は本人が手で移していた日と二重になったので、v2 で v1 の分を全部消して入れ直す
const IMPORT_OTHER_APP = {
  key: "cpa_import_other_app_v2",
  days: [ // [日付, 別のアプリの合計（分）]
    ["2026-09-26", 105], ["2026-09-27", 345], ["2026-09-28", 545], ["2026-09-29", 266], ["2026-09-30", 133],
    ["2026-10-01", 55], ["2026-10-02", 338], ["2026-10-03", 248], ["2026-10-05", 399], ["2026-10-06", 444],
  ],
  subjects: [["租税", "tax"], ["管理", "management"], ["財計", "subject_1780109002406"]], // [名前, 見つからないときの ID]
};
const LEGACY_SUBJECTS = { subject_1780109014480: "財理", subject_1780109002406: "財計" }; // 旧「財務理論」「財務計算」

const OLD_KEYS = ["cpa_active_subject", "cpa_timer_start", "cpa_paused_subject", "cpa_paused_timer_start", "cpa_paused_at", "cpa_break_start"];

function studyBase(t) {
  return t.task ? { subjectId: t.subjectId, task: t.task } : { subjectId: t.subjectId };
}

// ステータスバーの下まで表示しているのに、表示領域が画面より短いときの差（px）
export function measureBottomGap() {
  const standalone = window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
  if (!standalone || window.innerWidth > window.innerHeight) return 0;
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;top:0;left:0;width:1px;height:env(safe-area-inset-top);visibility:hidden";
  document.body.appendChild(probe);
  const insetTop = probe.getBoundingClientRect().height;
  probe.remove();
  const gap = Math.round(window.screen.height - window.innerHeight);
  return insetTop > 0 && gap > 0 && gap <= 80 ? gap : 0;
}

function buildDays(list, getKey) {
  const days = {};
  list.forEach((l) => {
    const key = toKey(new Date(l.start));
    const d = days[key] || (days[key] = { total: 0, by: {} });
    const secs = Math.floor((l.end - l.start) / 1000);
    d.total += secs;
    const k = getKey(l);
    if (k) d.by[k] = (d.by[k] || 0) + secs;
  });
  return days;
}

// 予定の「終わった」を付ける／外す（復習は済、ほかは達成の〇）
function withDone(it, value) {
  return it.review ? { ...it, done: value } : { ...it, achieved: value ? "〇" : "" };
}
const reviewNo = (it) => (it.review ? it.reviewIndex : null); // 復習①＝0 〜 ④＝3。予定そのものは null
const ROLL_REVIEW = 3; // 復習④。✓ を押すと、済は付かずに日付が1か月後に進む
const sameRow = (a, b) => a.row === b.row && a.src === b.src;
const sameTask = (a, b) => a.src === b.src && a.subject === b.subject && reviewNo(a) === reviewNo(b); // 行がずれても同じ予定か

// 予定の一覧に、✓ の変更を1つ重ねる。シートに書き終わっていれば（edit.items）、その行をシートの返事で置き換える
function applyEdit(items, edit) {
  if (edit.items) {
    const at = items.findIndex((it) => sameRow(it, edit.item));
    if (at < 0) return items;
    const rest = items.filter((it) => !sameRow(it, edit.item));
    return [...rest.slice(0, at), ...edit.items, ...rest.slice(at)];
  }
  return items.map((it) => (sameRow(it, edit.item) && reviewNo(it) === reviewNo(edit.item)
    ? { ...withDone(it, edit.value), date: edit.date } : it));
}
// 復習④をやった記録にも、書き終わった ✓ を重ねる（edit.roll）
const applyRollEdit = (rolls, edit) => (edit.roll ? applyRoll(rolls, edit.roll, edit.value) : rolls);
// 復習④の控え（cpa_done_undo の1件）を「復習④の記録」の1行の形にする。day のない控え（版11のころ）は、押した日をやった日とみなす
const rollOf = (u) => ({ day: u.day || u.pressed, subject: String(u.item.subject || "").trim(), content: u.item.src, date: u.item.date });
const UNDO_KEEP_DAYS = 60; // ✓ を外したときに日付を元に戻すための控えを残す日数

const EXAM_REFRESH_MS = 30 * 60 * 1000;
const EXAM_RETRY_MS = [2000, 5000]; // 答練の読み込みに失敗したとき、読み直すまでの待ち時間

const TABS = [
  { id: "timer", icon: "⏱", label: "タイマー" },
  { id: "calendar", icon: "📅", label: "カレンダー" },
  { id: "stats", icon: "📈", label: "記録" },
];

export default function App() {
  const [tab, setTab] = useState("timer");
  const [subjects, setSubjects] = usePersisted("cpa_subjects", DEFAULT_SUBJECTS);
  const [logs, setLogs] = usePersisted("cpa_timer_logs", () => withIds(load("cpa_timer_logs", []), "s"));
  const [breaks, setBreaks] = usePersisted("cpa_break_logs", () => withIds(load("cpa_break_logs", []), "b"));
  const [timer, setTimer] = usePersisted("cpa_timer", loadTimer);
  const timerRef = useRef(timer);
  timerRef.current = timer;
  const [breakColor, setBreakColor] = usePersisted("cpa_break_color", "#FBBF24");
  const [examDate, setExamDate] = usePersisted("cpa_exam_date", "");
  const [syncCfg, setSyncCfg] = usePersisted("cpa_sync", { url: "", token: "" });
  const [outbox, setOutbox] = usePersisted("cpa_sync_outbox", EMPTY_OUTBOX);
  const [schedule, setSchedule] = usePersisted("cpa_schedule", { items: [], at: 0 });
  const [syncState, setSyncState] = useState({ status: "idle" });
  const [scheduleState, setScheduleState] = useState({ status: "idle" });
  const [exams, setExams] = useState(null); // 答練の結果（大きくなるので localStorage には入れない）
  const [viewDate, setViewDate] = useState(todayKey());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editor, setEditor] = useState(null);
  const [report, setReport] = useState(null);
  const [now, setNow] = useState(Date.now());
  const [notes, setNotes] = usePersisted("cpa_daily_notes", {});
  // 2026-10-13 にイラストを入れる機能（画像は IndexedDB の cpa_illust に保存）をやめた。残っている画像を一度消す
  useEffect(() => { try { if (window.indexedDB) indexedDB.deleteDatabase("cpa_illust"); } catch (e) { /* 消せなくても困らない */ } }, []);
  const [notesOutbox, setNotesOutbox] = usePersisted("cpa_notes_outbox", {});
  const [toast, setToast] = useState(null);
  const [longCheck, setLongCheck] = useState(null);

  const getSub = useCallback((id) => subjects.find((s) => s.id === id) || { id, label: "（削除した科目）", short: "？", color: "#6B7280" }, [subjects]);
  const configured = sync.isConfigured(syncCfg);

  useEffect(() => OLD_KEYS.forEach(removeKey), []);

  // ホーム画面から開いたとき、表示領域が画面の一番下より手前で終わる端末がある。
  // その場合は画面下の余白（ホームバーの分）がもう表示領域の外にあるので、タブの下の余白を詰める
  useEffect(() => {
    const apply = () => {
      const gap = measureBottomGap();
      const root = document.documentElement.style;
      root.setProperty("--bottom-gap", gap + "px");
      if (gap > 0) root.setProperty("--tab-bottom-pad", "8px");
      else root.removeProperty("--tab-bottom-pad");
    };
    apply();
    window.addEventListener("resize", apply);
    return () => window.removeEventListener("resize", apply);
  }, []);

  // ── 時計 ──
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), timer.mode === "idle" ? 30000 : 1000);
    return () => clearInterval(id);
  }, [timer.mode]);

  // ── 同期キュー（送信待ちの記録 id。v は送信中に再変更されたかの判定用）──
  const queue = useCallback((ups, dels = []) => {
    setOutbox((o) => {
      const up = { ...o.up }, del = { ...o.del };
      ups.forEach(([id, kind]) => { up[id] = { t: kind, v: ((up[id] && up[id].v) || 0) + 1 }; delete del[id]; });
      dels.forEach((id) => { delete up[id]; del[id] = { v: ((del[id] && del[id].v) || 0) + 1 }; });
      return { up, del };
    });
  }, [setOutbox]);

  // ── 記録の追加・編集・削除 ──
  // 勉強と休憩は重ねない（勉強を優先）。手で勉強を足す／直すときは重なる休憩を削り、休憩を残すときは勉強の時間を抜く（2026-10-19 から）
  const trimBreaks = useCallback((start, end) => {
    const ups = [], dels = [];
    const next = breaks.flatMap((b) => {
      if (b.end <= start || b.start >= end) return [b];
      const pieces = [[b.start, start], [end, b.end]].filter(([s, e]) => e - s >= MIN_LOG_MS);
      if (!pieces.length) { dels.push(b.id); return []; }
      return pieces.map(([s, e], i) => {
        const n = { ...b, id: i === 0 ? b.id : makeId("b"), start: s, end: e };
        ups.push(n.id);
        return n;
      });
    });
    if (!ups.length && !dels.length) return;
    setBreaks(next);
    queue(ups.map((id) => [id, "break"]), dels);
  }, [breaks, setBreaks, queue]);
  const withoutStudy = useCallback((start, end) => {
    let parts = [[start, end]];
    logs.forEach((l) => {
      parts = parts.flatMap(([s, e]) => (l.end <= s || l.start >= e ? [[s, e]] : [[s, Math.min(e, l.start)], [Math.max(s, l.end), e]].filter(([a, b]) => b > a)));
    });
    return parts;
  }, [logs]);

  const addEntries = useCallback((kind, base, start, end) => {
    if (end - start < (kind === "study" ? MIN_STUDY_LOG_MS : MIN_LOG_MS)) return;
    const spans = kind === "break" ? withoutStudy(start, end).filter(([s, e]) => e - s >= MIN_LOG_MS) : [[start, end]];
    const entries = spans.flatMap(([a, b]) => splitByDay(a, b)).map(([s, e]) => ({ id: makeId(kind === "study" ? "s" : "b"), ...base, start: s, end: e }));
    if (!entries.length) return;
    (kind === "study" ? setLogs : setBreaks)((p) => [...p, ...entries]);
    queue(entries.map((e) => [e.id, kind]));
    if (kind === "study" && base.manual) trimBreaks(start, end);
  }, [setLogs, setBreaks, queue, withoutStudy, trimBreaks]);

  function updateEntry(kind, id, fields) {
    const { start, end, ...rest } = fields;
    const entries = splitByDay(start, end).map(([s, e], i) => ({ id: i === 0 ? id : makeId(kind === "study" ? "s" : "b"), ...rest, start: s, end: e }));
    (kind === "study" ? setLogs : setBreaks)((p) => p.flatMap((l) => (l.id === id ? entries.map((n) => ({ ...l, ...n })) : [l])));
    queue(entries.map((e) => [e.id, kind]));
    if (kind === "study") trimBreaks(start, end);
  }
  function deleteEntry(kind, id) {
    (kind === "study" ? setLogs : setBreaks)((p) => p.filter((l) => l.id !== id));
    queue([], [id]);
  }
  function queueAll() {
    queue([...logs.map((l) => [l.id, "study"]), ...breaks.map((l) => [l.id, "break"])]);
  }

  // ── タイマー操作（task はシートの「やること」。予定から計測を始めたときだけ入る）──
  function finalize(t, at) {
    if (t.mode === "study") addEntries("study", studyBase(t), t.start, at);
    else if (t.mode === "paused") {
      addEntries("study", studyBase(t), t.start, t.pausedAt);
      addEntries("break", {}, t.pausedAt, at);
    } else if (t.mode === "break") addEntries("break", {}, t.start, at);
  }
  const timerActions = {
    toggleSubject(subjectId, task = "") {
      const same = timer.subjectId === subjectId && (timer.task || "") === task;
      if (timer.mode === "study" && same) return timerActions.pause();
      if (timer.mode === "paused" && same) return timerActions.resume();
      const at = Date.now();
      finalize(timer, at);
      // 勉強中に別の科目へ切り替えたときは、ノートの大きい数字を途切れさせない（runStart＝休憩をはさまず続けている勉強の始まり。2026-11-25 から）。
      // 記録は科目ごとに分けて残す。一時停止中や休憩中からの切り替えは0から
      const runStart = timer.mode === "study" ? timer.runStart || timer.start : null;
      setTimer({ mode: "study", subjectId, ...(task ? { task } : {}), start: at, ...(runStart ? { runStart } : {}) });
    },
    pause() {
      if (timer.mode === "study") setTimer({ ...timer, mode: "paused", pausedAt: Date.now() });
    },
    resume() {
      if (timer.mode === "paused") setTimer({ ...studyBase(timer), mode: "study", start: timer.start, ...(timer.runStart ? { runStart: timer.runStart } : {}) });
    },
    startBreak() {
      const at = Date.now();
      finalize(timer, at);
      setTimer({ mode: "break", start: at });
    },
    // 終了：勉強中なら一時停止と同じ（30秒以内に再開すればそのまま続き、過ぎたら休憩の計測に切り替わる）。
    // 一時停止中ならすぐ休憩に、休憩中なら休憩を記録して止める
    // 止め忘れたとき：end の時刻で勉強を終わったことにする
    stopAt(end) {
      if (timer.mode !== "study") return;
      addEntries("study", studyBase(timer), timer.start, Math.min(end, Date.now()));
      setTimer(IDLE);
    },
    stop() {
      if (timer.mode === "study") return timerActions.pause();
      if (timer.mode === "paused") {
        handledPause.current = timer.pausedAt;
        addEntries("study", studyBase(timer), timer.start, timer.pausedAt);
        setTimer({ mode: "break", start: timer.pausedAt });
        return;
      }
      finalize(timer, Date.now());
      setTimer(IDLE);
    },
  };

  // 起動時：前日から計測しっぱなしなら日付が変わった時点で止める
  const mounted = useRef(false);
  useEffect(() => {
    if (mounted.current) return;
    mounted.current = true;
    const t0 = dayStart(todayKey());
    if (timer.mode === "study" && timer.start < t0) {
      addEntries("study", studyBase(timer), timer.start, t0);
      setTimer(IDLE);
    }
    if (!load(MIGRATION_KEY, false)) {
      const ids = new Set(subjects.map((s) => s.id));
      const fixedLogs = logs.map((l) => {
        const label = LEGACY_SUBJECTS[l.subjectId];
        const target = label && !ids.has(l.subjectId) && subjects.find((s) => s.label === label);
        return target ? { ...l, subjectId: target.id } : l;
      });
      const fixedBreaks = breaks.map((b) => (b.end > breakEnd(b.start) ? { ...b, end: breakEnd(b.start) } : b));
      setLogs(fixedLogs);
      setBreaks(fixedBreaks);
      queue([...fixedLogs.map((l) => [l.id, "study"]), ...fixedBreaks.map((b) => [b.id, "break"])]);
      save(MIGRATION_KEY, true);
    }
    if (!load(PREV_REVIEW_TASK_FIX.key, false)) {
      const changed = [];
      const fixed = logs.map((l) => {
        let task = PREV_REVIEW_TASK_FIX.set[l.id];
        if (!task && l.task && isPrevDayReview({ content: l.task })) task = prevDayReviewTask(l.task);
        if (!task || task === l.task) return l;
        changed.push(l.id);
        return { ...l, task };
      });
      if (changed.length) { setLogs(fixed); queue(changed.map((id) => [id, "study"])); }
      save(PREV_REVIEW_TASK_FIX.key, true);
    }
    if (!load(RECORDS_CLEANUP_KEY, false)) {
      const from = dayStart(RECORDS_FROM);
      const old = (l) => l.start < from;
      const dropIds = [...logs.filter(old), ...breaks.filter(old)].map((l) => l.id);
      if (dropIds.length) {
        setLogs((p) => p.filter((l) => !old(l)));
        setBreaks((p) => p.filter((b) => !old(b)));
        queue([], dropIds);
      }
      save(RECORDS_CLEANUP_KEY, true);
    }
    if (!load(IMPORT_OTHER_APP.key, false)) {
      const subIds = IMPORT_OTHER_APP.subjects.map(([name, fallback]) => {
        const sub = subjects.find((x) => x.label === name || x.short === name);
        return sub ? sub.id : fallback;
      });
      const isImport = (l) => String(l.id).startsWith("s_imp");
      const own = logs.filter((l) => !isImport(l));
      const added = [];
      IMPORT_OTHER_APP.days.forEach(([key, mins]) => {
        const d0 = dayStart(key), d1 = d0 + DAY_MS;
        const mine = own.filter((l) => l.start >= d0 && l.start < d1);
        const rest = mins - Math.round(mine.reduce((sum, l) => sum + (l.end - l.start), 0) / 60000);
        if (rest <= 0) return;
        const lastEnd = Math.max(d0 + 9 * 3600000, ...mine.map((l) => Math.ceil(l.end / 60000) * 60000));
        let t = Math.max(d0, Math.min(lastEnd, d1 - 60000 - rest * 60000));
        const tax = Math.round(rest * 3 / 4), man = Math.round(rest / 8);
        [tax, man, rest - tax - man].forEach((m, i) => {
          if (m > 0) added.push({ id: "s_imp2_" + key.replace(/-/g, "") + "_" + i, subjectId: subIds[i], manual: true, start: t, end: t + m * 60000 });
          t += m * 60000;
        });
      });
      const dropIds = logs.filter(isImport).map((l) => l.id);
      setLogs((p) => [...p.filter((l) => !isImport(l)), ...added]);
      queue(added.map((l) => [l.id, "study"]), dropIds);
      save(IMPORT_OTHER_APP.key, true);
    }
    BREAK_CLEANUPS.forEach(({ key, del, trim }) => {
      if (load(key, false)) return;
      const drop = new Set(del);
      const trimmed = breaks.filter((b) => trim[b.id] && b.end > trim[b.id]).map((b) => b.id);
      setBreaks((p) => p.filter((b) => !drop.has(b.id)).map((b) => (
        trimmed.includes(b.id) ? { ...b, end: trim[b.id] } : b
      )));
      queue(trimmed.map((id) => [id, "break"]), del);
      save(key, true);
    });
  }, []);

  // 一時停止が一定時間続いたら休憩に切り替える。休憩は3時間たつか日付が変わったら終了
  const handledPause = useRef(null);
  const handledBreak = useRef(null);
  useEffect(() => {
    if (timer.mode === "paused" && now - timer.pausedAt >= PAUSE_LIMIT_MS && handledPause.current !== timer.pausedAt) {
      handledPause.current = timer.pausedAt;
      addEntries("study", studyBase(timer), timer.start, timer.pausedAt);
      setTimer({ mode: "break", start: timer.pausedAt });
    } else if (timer.mode === "break" && now >= breakEnd(timer.start) && handledBreak.current !== timer.start) {
      handledBreak.current = timer.start;
      addEntries("break", {}, timer.start, breakEnd(timer.start));
      setTimer(IDLE);
    }
  }, [now, timer, addEntries, setTimer]);

  // ── スプレッドシート同期 ──
  const refs = useRef({});
  refs.current = { logs, breaks, subjects, outbox };
  const flushing = useRef(false);
  const flush = useCallback(async () => {
    if (!configured || flushing.current) return;
    const snap = refs.current.outbox;
    const upIds = Object.keys(snap.up), delIds = Object.keys(snap.del);
    if (!upIds.length && !delIds.length) return;
    flushing.current = true;
    setSyncState({ status: "syncing" });
    try {
      const rows = [], gone = [];
      upIds.forEach((id) => {
        const kind = snap.up[id].t;
        const l = refs.current[kind === "study" ? "logs" : "breaks"].find((x) => x.id === id);
        if (l) rows.push(sync.toRow(l, kind, refs.current.subjects));
        else gone.push(id);
      });
      await sync.pushLogs(syncCfg, rows, [...delIds, ...gone]);
      setOutbox((o) => {
        const up = { ...o.up }, del = { ...o.del };
        upIds.forEach((id) => { if (up[id] && up[id].v === snap.up[id].v) delete up[id]; });
        delIds.forEach((id) => { if (del[id] && del[id].v === snap.del[id].v) delete del[id]; });
        return { up, del };
      });
      setSyncState({ status: "ok", at: Date.now() });
    } catch (e) {
      setSyncState({ status: "error", message: e.message });
    } finally {
      flushing.current = false;
    }
  }, [configured, syncCfg, setOutbox]);

  const pending = Object.keys(outbox.up).length + Object.keys(outbox.del).length;
  useEffect(() => {
    if (!configured || !pending) return;
    const t = setTimeout(flush, syncState.status === "error" ? 60000 : 2000);
    return () => clearTimeout(t);
  }, [configured, pending, outbox, flush, syncState.status]);

  // 勉強の計測が長く続いたままアプリを開いたら、止め忘れていないか聞く（2時間ごとに1回）
  const askedLong = useRef("");
  const checkLong = useCallback(() => {
    const t = timerRef.current;
    if (t.mode !== "study") return;
    const step = Math.floor((Date.now() - t.start) / LONG_STUDY_MS);
    const key = t.start + ":" + step;
    if (step < 1 || askedLong.current === key) return;
    askedLong.current = key;
    setLongCheck({ start: t.start });
  }, []);

  // ✓ を押した予定（シートに書いている途中か、書き終わった直後）。押す前に読み始めた予定の読み込みが返ってくると、
  // ✓ の前の状態で上書きして ✓ が外れて見えるので、読み込んだ結果にこれを重ねる（2026-11-13 から）
  const doneEdits = useRef([]); // { item, value, date, items, settledAt }（settledAt は書き終わった時刻。書いている途中は 0）
  const refreshSchedule = useCallback(async () => {
    if (!configured) return;
    setScheduleState({ status: "loading" });
    const startedAt = Date.now();
    try {
      const { items, subjects: sheetSubjects, version, rolls } = await sync.fetchSchedule(syncCfg);
      // 読み始める前に書き終わった ✓ は、もう読んだ結果に入っている
      doneEdits.current = doneEdits.current.filter((e) => !e.settledAt || e.settledAt > startedAt);
      setSchedule({ items: doneEdits.current.reduce(applyEdit, items), rolls: doneEdits.current.reduce(applyRollEdit, rolls), sheetSubjects, version, at: Date.now() });
      setScheduleState({ status: "ok" });
    } catch (e) {
      setScheduleState({ status: "error", message: e.message });
    }
  }, [configured, syncCfg, setSchedule]);

  useEffect(() => { refreshSchedule(); }, [refreshSchedule]);
  useEffect(() => {
    const onWake = () => {
      if (document.visibilityState !== "visible") return;
      setNow(Date.now());
      refreshSchedule();
      flush();
      checkLong();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onWake);
    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("online", onWake);
    };
  }, [refreshSchedule, flush, checkLong]);
  useEffect(() => { checkLong(); }, [checkLong]);

  // ── 集計（計測中の分も含める）──
  const studyDays = useMemo(() => buildDays(logs, (l) => l.subjectId), [logs]);
  const breakDays = useMemo(() => buildDays(breaks, () => null), [breaks]);
  const liveSubject = timer.mode === "study" || timer.mode === "paused" ? timer.subjectId : null;
  const liveStart = liveSubject ? timer.start : 0;
  const liveEnd = timer.mode === "study" ? now : timer.mode === "paused" ? timer.pausedAt : 0;
  const days = useMemo(() => {
    if (!liveSubject || liveEnd <= liveStart) return studyDays;
    const out = { ...studyDays };
    splitByDay(liveStart, liveEnd).forEach(([s, e]) => {
      const key = toKey(new Date(s)), secs = Math.floor((e - s) / 1000);
      const d = out[key] || { total: 0, by: {} };
      out[key] = { total: d.total + secs, by: { ...d.by, [liveSubject]: (d.by[liveSubject] || 0) + secs } };
    });
    return out;
  }, [studyDays, liveSubject, liveStart, liveEnd]);
  // 評価の「集中」用：記録に、計測中の分も足したもの
  const scoreLogs = useMemo(() => (liveSubject && liveEnd > liveStart ? [...logs, { start: liveStart, end: liveEnd }] : logs), [logs, liveSubject, liveStart, liveEnd]);

  const scheduleByDate = useMemo(() => {
    const map = {};
    // 同じ日の「前日の復習」の行は1つの予定にまとめる（tasks.js の combinePrevDayReviews）
    combinePrevDayReviews(schedule.items || []).forEach((it) => (map[it.date] = map[it.date] || []).push(it));
    // 「前日の復習」はその日の一番下。ほかはシートの並びのまま
    Object.values(map).forEach((list) => list.sort((a, b) => prevDayReviewLast(a, b) || (a.start || "99").localeCompare(b.start || "99")));
    return map;
  }, [schedule]);
  const matchSubject = useCallback((name) => {
    const n = String(name || "").trim();
    if (!n) return null;
    return subjects.find((s) => s.label === n || s.short === n || s.id === n) || null;
  }, [subjects]);

  // シートで予定の「やること」が書き換えられたら、その予定から計った記録も合わせる（アプリ記録シートにも送り直す）
  useEffect(() => {
    if (!schedule.items || !schedule.items.length) return;
    const { next, changed } = syncTaskNames(logs, schedule.items, matchSubject);
    if (!changed.length) return;
    setLogs(next);
    queue(changed.map((id) => [id, "study"]));
  }, [schedule.items, logs, matchSubject, setLogs, queue]);

  // 開きっぱなしでもシートの変更が届くように、表示中は5分ごとに予定を読み直す
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") refreshSchedule();
    }, 5 * 60000);
    return () => clearInterval(id);
  }, [refreshSchedule]);

  // 答練は、予定を読み終わったときか記録タブを開いたときに読む（一度読んだら EXAM_REFRESH_MS は読み直さない）。
  // 失敗したら少し待って読み直す（それでもだめなら、答練のボタンを押すと読み直す）
  const examsOn = configured && (schedule.version || 0) >= sync.EXAM_VERSION;
  const [examsStatus, setExamsStatus] = useState("idle"); // idle / loading / ok / error
  const examsAt = useRef(0);
  const loadExams = useCallback(async () => {
    examsAt.current = Date.now();
    setExamsStatus("loading");
    for (let i = 0; i < EXAM_RETRY_MS.length + 1; i++) {
      try {
        setExams(await sync.fetchExams(syncCfg));
        setExamsStatus("ok");
        return;
      } catch {
        if (i < EXAM_RETRY_MS.length) await new Promise((r) => setTimeout(r, EXAM_RETRY_MS[i]));
      }
    }
    examsAt.current = 0;
    setExamsStatus("error");
  }, [syncCfg]);
  // 予定を読み終わったら裏で答練も読んでおく（記録タブを開いたときに待たなくていいように）
  const scheduleOk = scheduleState.status === "ok";
  useEffect(() => {
    if (!examsOn || (tab !== "stats" && !scheduleOk)) return;
    if (Date.now() - examsAt.current < EXAM_REFRESH_MS) return;
    loadExams();
  }, [tab, scheduleOk, examsOn, loadExams]);

  // ── 予定を「終わった」にする（シートの達成 H列／復習の済チェックを書き換える。予定日と違う日にやったら、日付もやった日に合わせる）──

  const canMarkDone = configured && (schedule.version || 0) >= sync.FEATURE_VERSION;
  const canDateDone = canMarkDone && (schedule.version || 0) >= sync.DONE_DATE_VERSION;
  // ✓ で日付を書き換えたときの控え（✓ を外すと元の日付に戻す）。{ item：押す前の予定, date：書き換えたあとの日付, changed, pressed：押した日, day：やった日, logged：「復習④の記録」に書いたか }
  const [doneUndo, setDoneUndo] = usePersisted("cpa_done_undo", []);
  const [askDone, setAskDone] = useState(null); // いつやったかを聞いている予定
  // 予定日と違う日に ✓ を押したら、いつやったかを聞く（2026-12-24 から）。答練と復習③は日付を動かさないので聞かない
  function markDone(item, value) {
    if (value && canDateDone && item.date !== todayKey() && !isExamPlan(item) && reviewNo(item) !== 2) return setAskDone(item);
    writeDone(item, value, item.date);
  }
  async function writeDone(item, value, doneDate) {
    // まとめた「前日の復習」は、元の行のうち状態がちがうものに順に付ける／外す
    if (item.parts) {
      for (const part of item.parts) if (isTaskDone(part) !== value) await writeDone(part, value, doneDate);
      return;
    }
    if (!canMarkDone || !item.row) return;
    const undo = value ? null : doneUndo.find((u) => sameTask(u.item, item) && u.date === item.date);
    const roll = reviewNo(item) === ROLL_REVIEW;
    const edit = { item, value, date: undo ? undo.item.date : value && !roll ? doneDate : item.date, settledAt: 0 };
    const before = (schedule.items || []).filter((it) => sameRow(it, item));
    const show = (e) => setSchedule((sc) => ({ ...sc, items: applyEdit(sc.items, e), rolls: applyRollEdit(sc.rolls, e) }));
    doneEdits.current.push(edit);
    show(edit);
    try {
      const res = await sync.pushDone(syncCfg, item, value, canDateDone ? { doneDate: value ? doneDate : undefined, undo: undo ? undo.changed : undefined, due: undo ? undo.item.date : undefined } : {});
      edit.settledAt = Date.now();
      if (res.items) {
        edit.items = res.items;
        if (res.rolled && (value || undo)) edit.roll = value ? rollOf({ item, day: doneDate }) : rollOf(undo);
        show(edit);
        const now = res.items.find((it) => reviewNo(it) === reviewNo(item));
        setDoneUndo((list) => {
          const from = addDays(todayKey(), -UNDO_KEEP_DAYS);
          const rest = list.filter((u) => !(undo && sameTask(u.item, undo.item) && u.date === undo.date) && u.pressed >= from);
          return value && now && res.changed.length ? [...rest, { item, date: now.date, changed: res.changed, pressed: todayKey(), day: doneDate, logged: !!res.rolled }] : rest;
        });
        if (res.kept) setToast("あとからシートで変わった日付は、元に戻さずそのままにしました");
      } else if (value && roll) refreshSchedule(); // 版10のスクリプトは④の日付だけ進めて返事に入れないので、読み直して次の④を出す
    } catch (e) {
      doneEdits.current = doneEdits.current.filter((x) => x !== edit);
      show({ item, items: before });
      setToast("シートに書けませんでした：" + e.message);
      refreshSchedule();
    }
  }
  // 今日 ✓ を押した復習④。日付が次の月に進んで今日の予定から消えるので、今日のうちは「済」として出し、✓ を外せるようにする
  const rolledToday = useMemo(() => doneUndo.filter((u) => u.pressed === todayKey() && reviewNo(u.item) === ROLL_REVIEW).flatMap((u) => {
    const now = (schedule.items || []).find((it) => sameTask(it, u.item) && it.date === u.date && !it.done);
    return now ? [{ ...now, done: true, rolled: true, roll: rollOf(u) }] : [];
  }), [doneUndo, schedule]);
  // まだシートの「復習④の記録」に入っていない分（版11のスクリプトのときに ✓ を押した分）は、使えるようになったら送る
  const unlogged = useMemo(() => doneUndo.filter((u) => reviewNo(u.item) === ROLL_REVIEW && !u.logged), [doneUndo]);
  const sendingRolls = useRef(false);
  useEffect(() => {
    if (!configured || !unlogged.length || (schedule.version || 0) < sync.ROLL_LOG_VERSION || sendingRolls.current) return;
    sendingRolls.current = true;
    sync.pushRolls(syncCfg, unlogged.map(rollOf)).then(() => {
      setSchedule((sc) => ({ ...sc, rolls: unlogged.reduce((list, u) => applyRoll(list, rollOf(u), true), sc.rolls) }));
      setDoneUndo((list) => list.map((u) => (unlogged.includes(u) ? { ...u, logged: true } : u)));
    }).catch(() => {}) // 失敗したら、次に予定を読んだときにもう一度送る
      .finally(() => { sendingRolls.current = false; });
  }, [configured, unlogged, schedule.version, schedule.at, syncCfg, setSchedule, setDoneUndo]);
  // カレンダーのやった日に出す復習④。今日 ✓ を押した分は、カレンダーからも ✓ を外せるように予定の行のまま出す
  const rollsByDate = useMemo(() => {
    const map = {};
    unlogged.reduce((list, u) => applyRoll(list, rollOf(u), true), schedule.rolls || []).forEach((r) => {
      const now = rolledToday.find((it) => rollKey(it.roll) === rollKey(r));
      (map[r.day] = map[r.day] || []).push(now || rollItem(r));
    });
    return map;
  }, [unlogged, schedule.rolls, rolledToday]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  // ── レポートの「ひとこと」（アプリメモ タブに送る）──
  function setNote(key, text) {
    setNotes((n) => ({ ...n, [key]: text }));
    setNotesOutbox((o) => ({ ...o, [key]: (o[key] || 0) + 1 }));
  }
  const notesReady = configured && (schedule.version || 0) >= sync.FEATURE_VERSION;
  useEffect(() => {
    // はじめて使えるようになったとき、今までのひとことも全部送る
    if (!notesReady || load(NOTES_SEEDED_KEY, false)) return;
    setNotesOutbox((o) => {
      const next = { ...o };
      Object.keys(notes).forEach((k) => { if (notes[k]) next[k] = (next[k] || 0) + 1; });
      return next;
    });
    save(NOTES_SEEDED_KEY, true);
  }, [notesReady, notes, setNotesOutbox]);
  const notesSending = useRef(false);
  useEffect(() => {
    const keys = Object.keys(notesOutbox);
    if (!notesReady || !keys.length || notesSending.current) return;
    const snap = { ...notesOutbox };
    notesSending.current = true;
    const t = setTimeout(async () => {
      try {
        await sync.pushNotes(syncCfg, keys.map((k) => ({ date: k, text: notes[k] || "" })));
        setNotesOutbox((o) => {
          const next = { ...o };
          keys.forEach((k) => { if (next[k] === snap[k]) delete next[k]; });
          return next;
        });
      } catch (e) {
        // 次に開いたときにまた送る
      } finally {
        notesSending.current = false;
      }
    }, 1500);
    return () => { clearTimeout(t); notesSending.current = false; };
  }, [notesReady, notesOutbox, notes, syncCfg, setNotesOutbox]);

  function openDay(key) {
    setViewDate(key);
    setTab("timer");
  }

  const app = {
    subjects, setSubjects, getSub, logs, breaks, timer, timerActions, now, breakColor, setBreakColor,
    examDate, setExamDate, days, breakDays, scheduleByDate, schedule, scheduleState, refreshSchedule, matchSubject,
    viewDate, setViewDate, openDay, setEditor, openReport: setReport, syncCfg, setSyncCfg, syncState, pending, flush, queueAll, configured,
    addEntries, updateEntry, deleteEntry, setLogs, setBreaks, queue,
    canMarkDone, markDone, rolledToday, rollsByDate, notes, setNote, exams, scoreLogs, examsOn, examsStatus, loadExams,
  };

  const syncError = syncState.status === "error" || scheduleState.status === "error";
  const syncBadge = !configured ? null : (
    <span className={"sync-dot " + (syncError ? "error" : pending > 0 || syncState.status === "syncing" ? "busy" : "ok")} />
  );

  return (
    <div className="app">
      <Splash />
      <header className="app-header">
        <div>
          <div className="eyebrow">CPA Study Tracker</div>
          <h1>{TABS.find((t) => t.id === tab).label}</h1>
        </div>
        <button className="icon-btn settings-btn" onClick={() => setSettingsOpen(true)} aria-label="設定">
          {syncBadge}⚙️
        </button>
      </header>

      <main className="app-main">
        {tab === "timer" && <TimerTab app={app} />}
        {tab === "calendar" && <CalendarTab app={app} />}
        {tab === "stats" && <StatsTab app={app} />}
      </main>

      <nav className="tabbar">
        {TABS.map((t) => (
          <button key={t.id} className={"tab" + (tab === t.id ? " active" : "")} onClick={() => setTab(t.id)}>
            <span className="tab-icon">{t.icon}</span>
            <span className="tab-label">{t.label}</span>
          </button>
        ))}
      </nav>

      {settingsOpen && <Settings app={app} onClose={() => setSettingsOpen(false)} />}
      {editor && <LogEditor app={app} editor={editor} onClose={() => setEditor(null)} />}
      {report && <DailyReport app={app} dateKey={report} onClose={() => setReport(null)} />}
      {longCheck && timer.mode === "study" && timer.start === longCheck.start && (
        <LongStudyCheck app={app} onClose={() => setLongCheck(null)} />
      )}
      {askDone && (
        <DoneDateSheet item={askDone} onClose={() => setAskDone(null)}
          onPick={(date) => { setAskDone(null); writeDone(askDone, true, date); }} />
      )}
      {toast && <div className="toast" onClick={() => setToast(null)}>{toast}</div>}
    </div>
  );
}
