import React, { useState } from "react";
import { fmtDateJa, todayKey } from "../lib/time";
import Sheet from "./Sheet";

// 予定日と違う日に ✓ を押したとき、いつやったかを聞く（2026-12-24 から）。答えた日をやった日としてシートに書く
export default function DoneDateSheet({ item, onPick, onClose }) {
  const [picking, setPicking] = useState(false);
  const [date, setDate] = useState(todayKey());
  return (
    <Sheet title="いつやった？" subtitle={item.content} onClose={onClose}>
      <button className="btn primary block" onClick={() => onPick(todayKey())}>今日やった</button>
      <button className="btn block" onClick={() => onPick(item.date)}>予定の日にやった（{fmtDateJa(item.date)}）</button>
      {picking ? (
        <>
          <input className="exam-date-input done-date-input" type="date" value={date} max={todayKey()} onChange={(e) => setDate(e.target.value)} aria-label="やった日" />
          <button className="btn primary block" disabled={!date || date > todayKey()} onClick={() => onPick(date)}>この日にやった</button>
        </>
      ) : <button className="btn block" onClick={() => setPicking(true)}>日付を選ぶ</button>}
    </Sheet>
  );
}
