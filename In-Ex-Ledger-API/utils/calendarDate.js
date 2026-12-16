"use strict";

// pg returns SQL DATE as local midnight. UTC conversion can change the day.
function calendarDate(value) {
  if (!(value instanceof Date)) return String(value || "").slice(0, 10);
  if (!Number.isFinite(value.getTime())) return "";
  return [value.getFullYear(), value.getMonth() + 1, value.getDate()]
    .map((part, i) => String(part).padStart(i ? 2 : 4, "0")).join("-");
}
module.exports = { calendarDate };
