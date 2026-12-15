/**
 * 原创参数化参考原语：dual-state-compare（双态并排对比板）
 * 支持旧状态降暗让位与新状态高亮落定（焦点有序移交），零外部依赖、零网络调用。
 */

import { easeOutCubic, escapeText } from "./metric-ledger-roll.mjs";

export function computeDualCompareState({
  frame = 0,
  fps = 30,
  rightRevealFrame = Math.round(fps * 1.1),
}) {
  const enterWindow = Math.max(1, Math.round(fps * 0.4));
  const leftEnter = easeOutCubic(frame / enterWindow);
  const rightEnter = easeOutCubic((frame - rightRevealFrame) / enterWindow);
  const leftDimmedOpacity = frame >= rightRevealFrame
    ? 1 - 0.32 * rightEnter
    : leftEnter;
  return {
    leftOpacity: Number(leftDimmedOpacity.toFixed(4)),
    leftTranslateY: Number(((1 - leftEnter) * 20).toFixed(2)),
    rightOpacity: Number(rightEnter.toFixed(4)),
    rightTranslateY: Number(((1 - rightEnter) * 24).toFixed(2)),
  };
}

export function renderDualCompareMarkup(inputs, skinTokens, frameState) {
  const topicTitle = escapeText(inputs?.topicTitle ?? "");
  const leftLabel = escapeText(inputs?.leftLabel ?? "");
  const leftPoint = escapeText(inputs?.leftPoint ?? "");
  const rightLabel = escapeText(inputs?.rightLabel ?? "");
  const rightPoint = escapeText(inputs?.rightPoint ?? "");
  const surface = escapeText(skinTokens?.surface ?? "#FFFFFF");
  const elevated = escapeText(skinTokens?.surfaceElevated ?? "#F8FAFC");
  const textPrimary = escapeText(skinTokens?.textPrimary ?? "#0F172A");
  const textSecondary = escapeText(skinTokens?.textSecondary ?? "#475569");
  const safeColor = escapeText(skinTokens?.statusSafe ?? "#059669");
  const dangerColor = escapeText(skinTokens?.statusDanger ?? "#DC2626");
  const fontBody = escapeText(skinTokens?.fontBody ?? "system-ui, sans-serif");
  const radius = Number(skinTokens?.borderRadius?.md ?? 18);

  return [
    `<section class="dcs-dual-state-compare" style="font-family:${fontBody};color:${textPrimary};box-sizing:border-box;padding:32px;">`,
    `  <header style="font-size:42px;font-weight:800;text-align:center;margin-bottom:28px;">${topicTitle}</header>`,
    `  <div style="display:grid;grid-template-columns:1fr 1fr;gap:28px;align-items:stretch;">`,
    `    <article class="dcs-compare-left" style="opacity:${frameState.leftOpacity};transform:translateY(${frameState.leftTranslateY}px);background:${elevated};border-top:6px solid ${dangerColor};border-radius:${radius}px;padding:32px;">`,
    `      <div style="color:${dangerColor};font-size:28px;font-weight:700;margin-bottom:14px;">${leftLabel}</div>`,
    `      <div style="color:${textSecondary};font-size:34px;line-height:1.45;font-weight:600;">${leftPoint}</div>`,
    `    </article>`,
    `    <article class="dcs-compare-right" style="opacity:${frameState.rightOpacity};transform:translateY(${frameState.rightTranslateY}px);background:${surface};border-top:6px solid ${safeColor};border-radius:${radius}px;padding:32px;">`,
    `      <div style="color:${safeColor};font-size:28px;font-weight:700;margin-bottom:14px;">${rightLabel}</div>`,
    `      <div style="color:${textPrimary};font-size:34px;line-height:1.45;font-weight:700;">${rightPoint}</div>`,
    `    </article>`,
    `  </div>`,
    `</section>`,
  ].join("\n");
}
