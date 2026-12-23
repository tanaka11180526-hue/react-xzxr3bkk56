import React from "react";
import { OverdueGroup, PlanRow } from "./PlanList";
import { UNKNOWN_COLOR } from "../lib/constants";
import { isTaskDone, reviewContent, todayOrder } from "../lib/tasks";

// タイマー画面の「今日やること」（2026-12-24 から）。今日の予定と、今日が期限の復習を1つの一覧にする（並びは tasks.js の todayOrder）。
// 遅れは一覧に並べず、一番下に「遅れ ◯件」とだけ出して、押すと開く
export default function TodayList({ app, plans, overdue }) {
  const list = plans.map((it, i) => ({ it, i })).sort((a, b) => todayOrder(a.it) - todayOrder(b.it) || a.i - b.i).map((x) => x.it);
  return (
    <>
      {list.length > 0 && (
        <ul className="plan-rows today-rows">
          {list.map((it) => <PlanRow key={it.row + ":" + (it.review ? it.reviewIndex : "")} app={app} item={it} badge={<Badge app={app} it={it} />} label={reviewContent(it)} />)}
        </ul>
      )}
      {list.length > 0 && list.every(isTaskDone) && <p className="today-done">今日の分は終わり</p>}
      {overdue.length > 0 && <OverdueGroup app={app} items={overdue} closed />}
    </>
  );
}

// 科目と、復習なら「復習①」などの印
function Badge({ app, it }) {
  const sub = app.matchSubject(it.subject);
  return (
    <>
      <em className="today-subj" style={{ "--c": sub ? sub.color : UNKNOWN_COLOR }}>{it.subject}</em>
      {it.review && <em className="today-review">{it.category}</em>}
    </>
  );
}
