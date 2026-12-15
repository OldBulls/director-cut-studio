/**
 * 原创参数化参考原语：metric-ledger-roll（账单滚数差额卡）
 * 纯字符串标记与帧状态计算模块，零外部依赖、零网络调用，可直接对接 hyperframes 或 remotion。
 */

const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeText(raw) {
  return String(raw ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function easeOutCubic(progress) {
  const t = Math.max(0, Math.min(1, Number(progress) || 0));
  return 1 - (1 - t) ** 3;
}

export function computeLedgerRollState({
  frame = 0,
  fps = 30,
  primaryValue = 0,
  enterFrames = Math.round(fps * 0.45),
  badgeDelayFrames = Math.round(fps * 0.48),
}) {
  const safeEnter = Math.max(1, enterFrames);
  const rollProgress = easeOutCubic(frame / safeEnter);
  const currentValue = Math.round(Number(primaryValue) * rollProgress);
  const cardOpacity = Math.min(1, 0.25 + 0.75 * easeOutCubic(frame / Math.max(1, Math.round(fps * 0.25))));
  const badgeProgress = easeOutCubic((frame - badgeDelayFrames) / Math.max(1, Math.round(fps * 0.22)));
  return {
    currentValue,
    formattedValue: currentValue.toLocaleString("en-US"),
    slotMinChars: Math.max(4, String(Math.round(Math.abs(Number(primaryValue)))).length + 1),
    cardOpacity: Number(cardOpacity.toFixed(4)),
    badgeOpacity: Number(badgeProgress.toFixed(4)),
    badgeScale: Number((0.94 + 0.06 * badgeProgress).toFixed(4)),
  };
}

export function renderMetricLedgerMarkup(inputs, skinTokens, frameState) {
  const headline = escapeText(inputs?.headline ?? "");
  const unit = escapeText(inputs?.unit ?? "");
  const deltaBadge = escapeText(inputs?.deltaBadge ?? "");
  const footnote = escapeText(inputs?.footnote ?? "");
  const bg = escapeText(skinTokens?.surface ?? "#1C1E26");
  const textPrimary = escapeText(skinTokens?.textPrimary ?? "#FAFAFA");
  const textSecondary = escapeText(skinTokens?.textSecondary ?? "#A1A1AA");
  const accent = escapeText(skinTokens?.accentPrimary ?? "#F59E0B");
  const danger = escapeText(skinTokens?.statusDanger ?? "#EF4444");
  const fontDisplay = escapeText(skinTokens?.fontDisplay ?? "system-ui, sans-serif");
  const fontMono = escapeText(skinTokens?.fontMono ?? "ui-monospace, monospace");
  const radius = Number(skinTokens?.borderRadius?.lg ?? 24);

  const badgeBlock = deltaBadge
    ? `<div class="dcs-ledger-badge" style="opacity:${frameState.badgeOpacity};transform:scale(${frameState.badgeScale});background:${danger};color:#FFFFFF;padding:10px 22px;border-radius:999px;font-size:28px;font-weight:700;display:inline-block;margin-top:20px;">${deltaBadge}</div>`
    : "";
  const footBlock = footnote
    ? `<div class="dcs-ledger-foot" style="color:${textSecondary};font-size:26px;margin-top:18px;">${footnote}</div>`
    : "";

  return [
    `<section class="dcs-metric-ledger-roll" style="opacity:${frameState.cardOpacity};background:${bg};color:${textPrimary};font-family:${fontDisplay};border-radius:${radius}px;padding:44px 52px;box-sizing:border-box;text-align:center;">`,
    `  <div class="dcs-ledger-headline" style="color:${textSecondary};font-size:34px;font-weight:600;margin-bottom:16px;">${headline}</div>`,
    `  <div class="dcs-ledger-number-row" style="display:flex;align-items:baseline;justify-content:center;gap:12px;">`,
    `    <span class="dcs-ledger-digits" style="font-family:${fontMono};font-size:96px;font-weight:800;color:${accent};min-width:${frameState.slotMinChars}ch;display:inline-block;font-variant-numeric:tabular-nums;">${escapeText(frameState.formattedValue)}</span>`,
    `    <span class="dcs-ledger-unit" style="font-size:40px;font-weight:700;color:${textPrimary};">${unit}</span>`,
    `  </div>`,
    `  ${badgeBlock}`,
    `  ${footBlock}`,
    `</section>`,
  ].join("\n");
}
