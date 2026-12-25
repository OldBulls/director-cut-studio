/**
 * director-cut-studio: video-qc 纯确定性时间轴、有理数帧时钟、双档十进制音频、黑场豁免、单行字幕与原生章节规则库
 */
import { EXIT_BAD_INPUT, EXIT_GATE_FAIL, EXIT_OK } from '../fs-safe.mjs';
import { domainDigest } from './canonical.mjs';
import { extractMeaningfulCore, stripInvisibleChars, validateReasonText } from './reason-guard.mjs';
import {
  BILINGUAL_CAPTIONS_KIND,
  computeSpokenClockDigest,
  evaluateSubtitleDocument,
  extractBaselineCues,
  parseAssContent,
  parseSubtitleDocument,
} from './bilingual-subtitles-rules.mjs';

export {
  BILINGUAL_CAPTIONS_KIND,
  computeSpokenClockDigest,
  evaluateSubtitleDocument,
  extractBaselineCues,
  parseAssContent,
  parseSubtitleDocument,
};

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

/**
 * 将有限数字或十进制字符串解析为精确 { sign, intStr, fracStr }。
 */
export function parseDecimal(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    raw = Object.is(raw, -0) ? '0' : raw.toString();
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const m = s.match(/^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const intDigits = m[2];
  const fracDigits = m[3] || '';
  const exp = m[4] ? parseInt(m[4], 10) : 0;
  let all = (intDigits + fracDigits).replace(/^0+/, '');
  if (!all) return { sign: 1, digits: 0n, scale: 0 };
  const scale = fracDigits.length - exp;
  if (scale >= 0) {
    return { sign, digits: BigInt(all), scale };
  }
  return { sign, digits: BigInt(all) * (10n ** BigInt(-scale)), scale: 0 };
}

export function compareDecimalStr(a, b) {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  if (!pa || !pb) return NaN;
  const maxScale = Math.max(pa.scale, pb.scale);
  const va = BigInt(pa.sign) * pa.digits * (10n ** BigInt(maxScale - pa.scale));
  const vb = BigInt(pb.sign) * pb.digits * (10n ** BigInt(maxScale - pb.scale));
  if (va < vb) return -1;
  if (va > vb) return 1;
  return 0;
}

export function decimalAdd(a, b) {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  if (!pa || !pb) return null;
  const maxScale = Math.max(pa.scale, pb.scale);
  const va = BigInt(pa.sign) * pa.digits * (10n ** BigInt(maxScale - pa.scale));
  const vb = BigInt(pb.sign) * pb.digits * (10n ** BigInt(maxScale - pb.scale));
  const sum = va + vb;
  if (sum === 0n) return '0';
  const neg = sum < 0n;
  const absStr = (neg ? -sum : sum).toString(10);
  if (maxScale === 0) return (neg ? '-' : '') + absStr;
  const padded = absStr.padStart(maxScale + 1, '0');
  const intPart = padded.slice(0, padded.length - maxScale);
  const fracPart = padded.slice(padded.length - maxScale).replace(/0+$/, '');
  if (!fracPart) return (neg ? '-' : '') + intPart;
  return (neg ? '-' : '') + intPart + '.' + fracPart;
}

export function parseRationalFps(raw) {
  let numBig = null;
  let denBig = null;
  if (Array.isArray(raw) && raw.length === 2) {
    if (!Number.isInteger(raw[0]) || !Number.isInteger(raw[1])) return null;
    numBig = BigInt(raw[0]);
    denBig = BigInt(raw[1]);
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const p = parseDecimal(raw);
    if (!p || p.sign < 0) return null;
    numBig = p.digits;
    denBig = 10n ** BigInt(p.scale);
  } else if (typeof raw === 'string') {
    const s = raw.trim();
    const m = s.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (m) {
      numBig = BigInt(m[1]);
      denBig = BigInt(m[2]);
    } else {
      const p = parseDecimal(s);
      if (!p || p.sign < 0) return null;
      numBig = p.digits;
      denBig = 10n ** BigInt(p.scale);
    }
  } else {
    return null;
  }
  if (denBig <= 0n || numBig <= 0n) return null;
  // 合法范围：(0, 240]
  if (numBig > 240n * denBig) return null;
  const g = gcdBigInt(numBig, denBig);
  const rNum = Number(numBig / g);
  const rDen = Number(denBig / g);
  if (!Number.isSafeInteger(rNum) || !Number.isSafeInteger(rDen)) return null;
  return [rNum, rDen];
}

export function frameToSampleFloor(frameIndex, fps, sampleRate = 48000) {
  return Number((BigInt(frameIndex) * BigInt(fps[1]) * BigInt(sampleRate)) / BigInt(fps[0]));
}

/**
 * 切点/接缝边界推导（严格三分法）：
 * 1) 系统首尾哨兵 0 (head) 与 totalFrames (tail) 固定生成，不走内部切点越界检查；
 * 2) 显式内部切点必须满足整数 0 < pos < totalFrames，否则报 SEAM_FRAME_OUT_OF_RANGE；
 * 3) 每个边界推导有效物理邻帧 [pos-1, pos, pos+1] ∩ [0, totalFrames)。
 */
export function deriveSeamBoundaries(totalFrames, fps, events = []) {
  const errors = [];
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    errors.push({ code: 'MEDIA_DURATION_INVALID', message: `总帧数必须为正整数（实际 ${totalFrames}）` });
    return { errors, boundaries: [] };
  }
  const normFps = parseRationalFps(fps);
  if (!normFps) {
    errors.push({ code: 'VIDEO_FPS_INVALID', message: `非法帧率：${JSON.stringify(fps)}` });
    return { errors, boundaries: [] };
  }

  const cuts = new Map();
  cuts.set(0, ['head']);
  cuts.set(totalFrames, ['tail']);

  if (!Array.isArray(events)) {
    errors.push({ code: 'SEAM_FRAME_OUT_OF_RANGE', message: 'events 必须为数组' });
  } else {
    for (const ev of events) {
      let source;
      let pos;
      if (Array.isArray(ev) && ev.length === 2) {
        [source, pos] = ev;
      } else if (ev && typeof ev === 'object') {
        source = ev.source;
        pos = ev.pos;
      } else {
        errors.push({ code: 'SEAM_FRAME_OUT_OF_RANGE', message: `非法切点事件格式：${JSON.stringify(ev)}` });
        continue;
      }
      if (typeof source !== 'string' || !source.trim()) {
        errors.push({ code: 'SEAM_FRAME_OUT_OF_RANGE', message: '切点事件缺少有效 source' });
        continue;
      }
      if (!Number.isInteger(pos) || pos <= 0 || pos >= totalFrames) {
        errors.push({
          code: 'SEAM_FRAME_OUT_OF_RANGE',
          message: `内部切点 pos=${pos} 越界（要求整数 0 < pos < ${totalFrames}）`,
        });
        continue;
      }
      const list = cuts.get(pos) || [];
      if (!list.includes(source)) list.push(source);
      cuts.set(pos, list);
    }
  }

  const sortedPositions = [...cuts.keys()].sort((a, b) => a - b);
  const boundaries = sortedPositions.map((pos) => {
    const frames = [pos - 1, pos, pos + 1].filter((f) => f >= 0 && f < totalFrames);
    return {
      frame: pos,
      reasons: cuts.get(pos),
      frames,
      sample_48k: frameToSampleFloor(pos, normFps, 48000),
    };
  });

  return { errors, boundaries };
}

export function verifyObservedSeamFrames(totalFrames, boundaries, observed) {
  const errors = [];
  if (!Array.isArray(observed)) {
    errors.push({ code: 'SEAM_FRAME_MISSING_OR_DUPLICATE', message: 'observed 必须为数组' });
    return errors;
  }
  const seen = new Set();
  for (const idx of observed) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= totalFrames) {
      errors.push({
        code: 'SEAM_FRAME_OUT_OF_RANGE',
        message: `观测帧号 ${idx} 越界（要求整数 0 <= i < ${totalFrames}）`,
      });
    } else if (seen.has(idx)) {
      errors.push({
        code: 'SEAM_FRAME_MISSING_OR_DUPLICATE',
        message: `观测帧号 ${idx} 重复`,
      });
    } else {
      seen.add(idx);
    }
  }
  for (const b of boundaries) {
    for (const reqFrame of b.frames) {
      if (!seen.has(reqFrame)) {
        errors.push({
          code: 'SEAM_FRAME_MISSING_OR_DUPLICATE',
          message: `切点 frame=${b.frame} 缺失必需邻帧 ${reqFrame}`,
        });
      }
    }
  }
  return errors;
}

/**
 * 按 §3.4.2 严格防滥用收窄规则提取有效黑场豁免窗口并校验实测黑帧区间。
 */
export function evaluateBlackSegments({ blackSegments = [], manifest = null, videoDurationS = 0, fps = [30, 1] } = {}) {
  const errors = [];
  const warnings = [];
  const validWindows = [];
  const segs = Array.isArray(manifest?.segments) ? manifest.segments : [];
  const manifestDur = Number(manifest?.audio_master?.duration_sec) || videoDurationS || 0;
  const maxTotalWindowS = Math.min(2.0, (videoDurationS || manifestDur || 0) * 0.10);
  let accumDur = 0;

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!seg || typeof seg !== 'object') continue;
    const segStart = Number(seg.start_s);
    const segEnd = Number(seg.end_s);
    if (!Number.isFinite(segStart) || !Number.isFinite(segEnd) || segEnd <= segStart) continue;

    if (seg.allow_black_fade === true) {
      if (i === 0) {
        const wEnd = Math.min(0.60, segEnd);
        const wDur = wEnd - 0;
        if (wDur > 0 && accumDur + wDur <= maxTotalWindowS + 1e-9) {
          validWindows.push({ start_s: 0, end_s: wEnd, source: `${seg.id || 'SEG0'}:head_fade` });
          accumDur += wDur;
        } else if (wDur > 0) {
          warnings.push({ code: 'BLACK_FADE_WINDOW_IGNORED', message: `首段 allow_black_fade 超出全片累计豁免上限 (${maxTotalWindowS.toFixed(2)}s)` });
        }
      } else if (i === segs.length - 1) {
        const refEnd = manifestDur > 0 ? Math.max(segEnd, manifestDur) : segEnd;
        const wStart = Math.max(segStart, refEnd - 0.80);
        const wDur = refEnd - wStart;
        if (wDur > 0 && accumDur + wDur <= maxTotalWindowS + 1e-9) {
          validWindows.push({ start_s: wStart, end_s: refEnd, source: `${seg.id || 'SEGLAST'}:tail_fade` });
          accumDur += wDur;
        } else if (wDur > 0) {
          warnings.push({ code: 'BLACK_FADE_WINDOW_IGNORED', message: `末段 allow_black_fade 超出全片累计豁免上限 (${maxTotalWindowS.toFixed(2)}s)` });
        }
      } else {
        warnings.push({
          code: 'BLACK_FADE_WINDOW_IGNORED',
          message: `中间段 ${seg.id || i} 仅声明 allow_black_fade: true 无效（禁止中段简写放行黑帧）`,
        });
      }
    }

    if (Array.isArray(seg.black_fade_windows)) {
      for (const win of seg.black_fade_windows) {
        if (!win || typeof win !== 'object') {
          warnings.push({ code: 'BLACK_FADE_WINDOW_IGNORED', message: `段 ${seg.id || i} 含非法 black_fade_windows 项` });
          continue;
        }
        const ws = Number(win.start_s);
        const we = Number(win.end_s);
        const dur = we - ws;
        const rRes = validateReasonText(win.reason);
        if (
          !Number.isFinite(ws) || !Number.isFinite(we) ||
          ws < segStart - 1e-9 || we > segEnd + 1e-9 ||
          we <= ws || dur > 1.00 + 1e-9 || !rRes.ok
        ) {
          warnings.push({
            code: 'BLACK_FADE_WINDOW_IGNORED',
            message: `段 ${seg.id || i} 的黑场豁免窗口 [${ws}, ${we}] 不合规（需在段内、时长 <= 1.0s 且附有效实质理由），不予采信`,
          });
          continue;
        }
        if (accumDur + dur > maxTotalWindowS + 1e-9) {
          warnings.push({
            code: 'BLACK_FADE_WINDOW_IGNORED',
            message: `段 ${seg.id || i} 的黑场豁免窗口超出全片累计上限 ${maxTotalWindowS.toFixed(2)}s，不予采信`,
          });
          continue;
        }
        validWindows.push({ start_s: ws, end_s: we, source: `${seg.id || i}:window` });
        accumDur += dur;
      }
    }
  }

  const normFps = parseRationalFps(fps) || [30, 1];
  const tol = Math.max(0.05, 1.5 * (normFps[1] / normFps[0]));
  const annotated = [];

  for (const bs of blackSegments) {
    const bStart = Number(bs.start_s);
    const bEnd = Number(bs.end_s);
    const bDur = Number(bs.duration_s ?? (bEnd - bStart));
    const exempted = validWindows.some((w) => bStart >= w.start_s - tol && bEnd <= w.end_s + tol);
    annotated.push({ start_s: bStart, end_s: bEnd, duration_s: Number(bDur.toFixed(4)), exempted });
    if (!exempted) {
      errors.push({
        code: 'VIDEO_BLACK_FRAMES_DETECTED',
        message: `检测到未获合法豁免的黑帧区间 [${bStart.toFixed(3)}s, ${bEnd.toFixed(3)}s]（持续 ${bDur.toFixed(3)}s）`,
      });
    }
  }

  return { errors, warnings, validWindows, annotated };
}

/**
 * 双档音频（studio / project）精确十进制规则核验。
 */
export function evaluateAudioRules(a) {
  const errors = [];
  const observations = [];
  if (!a || typeof a !== 'object' || Array.isArray(a)) {
    errors.push({ code: 'AUDIO_PROFILE_INVALID', message: '音频规则输入必须为对象' });
    return { errors, observations };
  }

  const profile = a.audio_profile;
  const policy = a.policy ?? profile;
  if ((profile !== 'studio' && profile !== 'project') || profile !== policy) {
    errors.push({
      code: 'AUDIO_PROFILE_INVALID',
      message: `音频档位或策略冲突：audio_profile=${profile}, policy=${policy}`,
    });
    return { errors, observations };
  }

  const silent = Boolean(a.silent);
  const voice = Boolean(a.voice);
  const bgmPresent = Boolean(a.bgm_present);
  const hasVoiceTrack = Boolean(a.has_voice_track);
  const tracks = Array.isArray(a.tracks) ? a.tracks : [];
  const voiceLufs = a.voice_lufs;

  if (silent) {
    const hasAudibleTrack = tracks.some((t) => {
      if (!t) return false;
      if (t.mix_lufs === undefined || t.mix_lufs === null) return true;
      return compareDecimalStr(t.mix_lufs, '-60.0') > 0;
    });
    if (voice || (voiceLufs !== null && voiceLufs !== undefined) || hasAudibleTrack) {
      errors.push({
        code: 'AUDIO_SILENT_CONFLICT',
        message: '声明 silent=true 但存在人声声明、voice_lufs 或有效声轨（> -60 LUFS）',
      });
    }
    return { errors, observations };
  }

  if (tracks.length === 0) {
    errors.push({ code: 'AUDIO_STREAM_MISSING', message: '非静音视频缺失音频流' });
    return { errors, observations };
  }

  const defaultTracks = tracks.filter((t) => t && t.default === true);
  if (defaultTracks.length !== 1) {
    errors.push({
      code: 'AUDIO_DEFAULT_TRACK_AMBIGUOUS',
      message: `非静音视频默认音频流数量必须为 1（实际 ${defaultTracks.length}）`,
    });
  }
  const defTrack = defaultTracks[0] || tracks[0];

  // 检查死静音
  const defMixStr = defTrack?.mix_lufs;
  const defPeakStr = defTrack?.true_peak;
  if (
    defPeakStr === '-inf' || defPeakStr === -Infinity ||
    (defMixStr !== null && defMixStr !== undefined && parseDecimal(defMixStr) && compareDecimalStr(defMixStr, '-69.5') <= 0)
  ) {
    errors.push({
      code: 'AUDIO_DEAD_SILENCE',
      message: `默认音轨疑似死静音（integrated=${defMixStr}, true_peak=${defPeakStr}）`,
    });
  }

  // 真峰值检查（对所有轨或默认轨严格执行）
  const peakLimit = profile === 'project' ? '-4.0' : '-1.0';
  for (const t of tracks) {
    if (!t || typeof t !== 'object') continue;
    if (t.true_peak === '-inf' || t.true_peak === -Infinity) continue;
    const pCmp = compareDecimalStr(t.true_peak, peakLimit);
    if (Number.isNaN(pCmp) || pCmp > 0) {
      errors.push({
        code: 'AUDIO_TRUE_PEAK_EXCEEDED',
        message: `流 ${t.index} 真峰值 ${t.true_peak} dBTP 超过 ${profile} 档上限 ${peakLimit} dBTP`,
      });
    }
  }

  // project 档含 BGM 且有口播时必须传独立人声轨
  if (profile === 'project' && voice && bgmPresent && !hasVoiceTrack && (voiceLufs === null || voiceLufs === undefined)) {
    errors.push({
      code: 'AUDIO_VOICE_TRACK_REQUIRED',
      message: 'project 档含 BGM 且为有声口播时，必须通过 --voice-track 提供独立母钟人声轨',
    });
  }

  // 人声响度检查 [-16.0, -14.5]
  if (voice) {
    const effVoice = (voiceLufs !== null && voiceLufs !== undefined)
      ? voiceLufs
      : (!bgmPresent ? defMixStr : null);
    if (effVoice !== null && effVoice !== undefined) {
      const lo = compareDecimalStr(effVoice, '-16.0');
      const hi = compareDecimalStr(effVoice, '-14.5');
      if (Number.isNaN(lo) || Number.isNaN(hi) || lo < 0 || hi > 0) {
        errors.push({
          code: 'AUDIO_VOICE_LOUDNESS_OUT_OF_RANGE',
          message: `主人声响度 ${effVoice} LUFS 不在闭区间 [-16.0, -14.5] LUFS 内`,
        });
      }
    } else if (!(profile === 'project' && bgmPresent && !hasVoiceTrack)) {
      errors.push({
        code: 'AUDIO_VOICE_LOUDNESS_OUT_OF_RANGE',
        message: '主人声响度缺失或非有限数值',
      });
    }
  } else if (voiceLufs !== null && voiceLufs !== undefined) {
    errors.push({
      code: 'AUDIO_SILENT_CONFLICT',
      message: '声明无口播（voice=false）却提供了 voice_lufs',
    });
  }

  // 终轨混音响度检查与 project 档 delta_lu 观察值
  for (const t of tracks) {
    if (!t || typeof t !== 'object') continue;
    const mixParsed = parseDecimal(t.mix_lufs);
    if (!mixParsed) {
      errors.push({
        code: 'AUDIO_MIX_LOUDNESS_OUT_OF_RANGE',
        message: `流 ${t.index} 整轨综合响度缺测或非有限数`,
      });
    } else if (profile === 'studio' && bgmPresent) {
      if (compareDecimalStr(t.mix_lufs, '-18.0') < 0 || compareDecimalStr(t.mix_lufs, '-13.0') > 0) {
        errors.push({
          code: 'AUDIO_MIX_LOUDNESS_OUT_OF_RANGE',
          message: `studio 档带 BGM 终轨响度 ${t.mix_lufs} LUFS 不在 [-18.0, -13.0] LUFS 内`,
        });
      }
    } else if (profile === 'project') {
      const delta = decimalAdd(t.mix_lufs, '14.6');
      observations.push({
        kind: 'mix_loudness_delta',
        detail: { stream: t.index, delta_lu: delta },
      });
    }

    // p_real 检查
    const pReal = t.p_real;
    if (pReal !== null && pReal !== undefined) {
      if (profile === 'studio' || !voice) {
        errors.push({
          code: 'AUDIO_VOICE_SCORE_OUT_OF_RANGE',
          message: `流 ${t.index} 在 ${profile} 档（voice=${voice}）不应传入非 null 的 p_real`,
        });
      } else {
        const lo = compareDecimalStr(pReal, '0.90');
        const hi = compareDecimalStr(pReal, '1.00');
        if (Number.isNaN(lo) || Number.isNaN(hi) || lo < 0 || hi > 0) {
          errors.push({
            code: 'AUDIO_VOICE_SCORE_OUT_OF_RANGE',
            message: `流 ${t.index} 的 p_real=${pReal} 不在 [0.90, 1.00] 闭区间内`,
          });
        }
      }
    }
  }

  // 异常静音空洞检查（若提供 silence_segments）
  if (Array.isArray(a.silence_segments) && Number.isFinite(a.duration_s) && a.duration_s > 0) {
    const maxGap = Number.isFinite(a.max_silence_gap_sec) ? a.max_silence_gap_sec : 2.50;
    let totalSilence = 0;
    for (const seg of a.silence_segments) {
      const ss = Number(seg.start_s);
      const se = Number(seg.end_s);
      const dur = Number(seg.duration_s ?? (se - ss));
      if (!Number.isFinite(dur) || dur <= 0) continue;
      totalSilence += dur;
      const isTailOnly = se >= a.duration_s - 0.15 && dur <= Math.min(maxGap, 1.50);
      if (!isTailOnly && dur > maxGap + 1e-9) {
        errors.push({
          code: 'AUDIO_ABNORMAL_SILENCE_GAP',
          message: `检测到异常静音空洞 [${ss.toFixed(2)}s, ${se.toFixed(2)}s]（持续 ${dur.toFixed(2)}s > ${maxGap}s）`,
        });
      }
    }
    if (totalSilence / a.duration_s > 0.45 + 1e-9) {
      errors.push({
        code: 'AUDIO_ABNORMAL_SILENCE_GAP',
        message: `全片静音占比 ${((totalSilence / a.duration_s) * 100).toFixed(1)}% 超过 45% 上限`,
      });
    }
  }

  return { errors, observations };
}

/**
 * 计算单行字幕视觉字元长度：CJK/全角计 1，ASCII 可见字符每 2 个计 1 向上取整。
 */
export function computeVisualSubtitleLength(text) {
  let cjkUnits = 0;
  let asciiVisible = 0;
  for (const ch of String(text || '')) {
    if (/\s/.test(ch)) continue;
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) asciiVisible += 1;
    else cjkUnits += 1;
  }
  return cjkUnits + Math.ceil(asciiVisible / 2);
}

const TRAILING_PUNCT_RE = /[。，、；：？！,.!?;:]+$/;

export function evaluateSubtitles({ cues, aspectRatio = '16:9', durationS = null, voiceDeclared = false } = {}) {
  const errors = [];
  if (!Array.isArray(cues)) {
    errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: '字幕列表必须为数组' });
    return errors;
  }
  if (cues.length === 0) {
    if (voiceDeclared) {
      errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: '有声口播项目显式声明了空字幕数组 captions: []' });
    }
    return errors;
  }

  const isPortrait = String(aspectRatio || '').trim() === '9:16' || String(aspectRatio || '').trim() === '4:5';
  const maxVisualLen = isPortrait ? 14 : 20;
  let prevEnd = -Infinity;
  let prevText = '';

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (!c || typeof c !== 'object' || typeof c.text !== 'string') {
      errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `第 ${i + 1} 条字幕格式非法` });
      continue;
    }
    const start = Number(c.start_s);
    const end = Number(c.end_s);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= end) {
      errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `第 ${i + 1} 条字幕时间范围非法 [${start}, ${end}]` });
    } else {
      if (start < prevEnd - 1e-6) {
        errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `第 ${i + 1} 条字幕与前一条逆序或重叠（${start} < ${prevEnd}）` });
      }
      if (Number.isFinite(durationS) && durationS > 0 && end > durationS + 0.1 + 1e-6) {
        errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `第 ${i + 1} 条字幕结束时间 ${end}s 超出片长 ${durationS}s` });
      }
      prevEnd = end;
    }

    const rawText = c.text;
    if (/[\r\n]/.test(rawText)) {
      errors.push({ code: 'SUBTITLE_MULTILINE_FORBIDDEN', message: `第 ${i + 1} 条字幕包含多行折行` });
    }
    const trimmed = rawText.trim();
    if (TRAILING_PUNCT_RE.test(trimmed)) {
      errors.push({ code: 'SUBTITLE_TRAILING_PUNCTUATION', message: `第 ${i + 1} 条字幕末尾残留句读标点："${trimmed}"` });
    }
    const visualLen = computeVisualSubtitleLength(trimmed);
    if (visualLen > maxVisualLen) {
      errors.push({
        code: 'SUBTITLE_LINE_TOO_LONG',
        message: `第 ${i + 1} 条字幕视觉长度 ${visualLen} 超过上限 ${maxVisualLen}："${trimmed}"`,
      });
    }
    const core = extractMeaningfulCore(trimmed);
    if (core.length === 1 && !/^\d$/.test(core.core)) {
      errors.push({ code: 'SUBTITLE_ORPHAN_OR_SPLIT_WORD', message: `第 ${i + 1} 条字幕为单字孤行："${trimmed}"` });
    }
    if (/[A-Za-z]-$/.test(prevText) && /^[A-Za-z]/.test(trimmed)) {
      errors.push({
        code: 'SUBTITLE_ORPHAN_OR_SPLIT_WORD',
        message: `第 ${i} 与第 ${i + 1} 条字幕存在英文单词跨条连字符劈裂："${prevText}" / "${trimmed}"`,
      });
    }
    prevText = trimmed;
  }

  return errors;
}

const CHAPTER_TS_PREFIX_RE = /(?:^|\s)\d{1,2}:\d{2}(?::\d{2})?(?:\s|$)/;

export function evaluateChapters({ chapters, durationS = null } = {}) {
  const errors = [];
  const list = Array.isArray(chapters) ? chapters : (Array.isArray(chapters?.chapters) ? chapters.chapters : null);
  if (!list || list.length < 2) {
    errors.push({
      code: 'CHAPTERS_NOT_STARTING_AT_ZERO',
      message: `native-chapters.json 章节数至少为 2（实际 ${list ? list.length : 0}）`,
    });
    return errors;
  }
  const firstStart = Number(list[0]?.start_s);
  if (!Number.isFinite(firstStart) || firstStart !== 0) {
    errors.push({
      code: 'CHAPTERS_NOT_STARTING_AT_ZERO',
      message: `native-chapters.json 首章必须从 0 秒开始（实际 ${list[0]?.start_s}）`,
    });
  }

  let prevStart = -1;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    const st = Number(ch?.start_s);
    const title = ch?.title;
    if (!Number.isFinite(st) || st < 0 || (i > 0 && st <= prevStart)) {
      errors.push({
        code: 'CHAPTERS_TIMELINE_INVALID',
        message: `第 ${i + 1} 章时间戳 ${st} 非严格递增`,
      });
    } else if (Number.isFinite(durationS) && durationS > 0 && st >= durationS + 1e-6) {
      errors.push({
        code: 'CHAPTERS_TIMELINE_INVALID',
        message: `第 ${i + 1} 章时间戳 ${st}s 超出片长 ${durationS}s`,
      });
    }
    prevStart = st;

    if (typeof title !== 'string' || /[\x00-\x1f\x7f]/.test(title)) {
      errors.push({ code: 'CHAPTERS_TIMELINE_INVALID', message: `第 ${i + 1} 章标题非法或含控制字符` });
      continue;
    }
    const core = extractMeaningfulCore(title);
    const visibleClean = stripInvisibleChars(title);
    const visibleLen = Array.from(visibleClean).length;
    if (core.length < 2 || visibleLen < 2 || visibleLen > 24) {
      errors.push({ code: 'CHAPTERS_TIMELINE_INVALID', message: `第 ${i + 1} 章标题去不可见字符后净长度不合法（须 2–24 字）："${title}"` });
    }
    if (CHAPTER_TS_PREFIX_RE.test(title)) {
      errors.push({ code: 'CHAPTERS_TIMELINE_INVALID', message: `第 ${i + 1} 章标题不得混入时间戳文本："${title}"` });
    }
  }

  return errors;
}

/**
 * `check-rules` 离线统一入口：对 { timeline?, audio?, subtitles?, chapters? } 执行纯确定性规则核验。
 */
export function evaluateTimelineAndAudioRules(inputObj) {
  if (!inputObj || typeof inputObj !== 'object' || Array.isArray(inputObj)) {
    return {
      ok: false,
      exitCode: EXIT_BAD_INPUT,
      code: 'BAD_INPUT',
      evidenceDigest: null,
      seamTable: [],
      errors: [{ code: 'BAD_INPUT', message: 'check-rules 输入必须为 JSON 对象' }],
      observations: [],
    };
  }
  const errors = [];
  const observations = [];
  let seamTable = [];

  if (inputObj.timeline !== undefined) {
    const tl = inputObj.timeline;
    if (!tl || typeof tl !== 'object') {
      errors.push({ code: 'MEDIA_DURATION_INVALID', message: 'timeline 必须为对象' });
    } else {
      const dRes = deriveSeamBoundaries(tl.total_frames, tl.fps, tl.events || []);
      errors.push(...dRes.errors);
      seamTable = dRes.boundaries;
      if (Array.isArray(tl.observed) && dRes.boundaries.length > 0) {
        errors.push(...verifyObservedSeamFrames(tl.total_frames, dRes.boundaries, tl.observed));
      }
    }
  }

  if (inputObj.audio !== undefined) {
    const aRes = evaluateAudioRules(inputObj.audio);
    errors.push(...aRes.errors);
    observations.push(...aRes.observations);
  }

  if (inputObj.subtitles !== undefined) {
    const sub = inputObj.subtitles;
    if (sub && typeof sub === 'object' && !Array.isArray(sub) && sub.kind === BILINGUAL_CAPTIONS_KIND) {
      const subRes = evaluateSubtitleDocument({
        parsedDoc: sub,
        aspectRatio: sub.aspect_ratio || '16:9',
        durationS: inputObj.duration_s ?? null,
        spokenBaseline: inputObj.spoken_baseline ?? null,
      });
      errors.push(...subRes.errors);
    } else {
      const cues = Array.isArray(sub) ? sub : sub?.cues;
      const aspectRatio = Array.isArray(sub) ? '16:9' : (sub?.aspect_ratio || '16:9');
      const durationS = Array.isArray(sub) ? null : (sub?.duration_s ?? null);
      const voiceDeclared = Array.isArray(sub) ? false : Boolean(sub?.voice_declared);
      errors.push(...evaluateSubtitles({ cues, aspectRatio, durationS, voiceDeclared }));
    }
  }

  if (inputObj.chapters !== undefined) {
    const ch = inputObj.chapters;
    const list = Array.isArray(ch) ? ch : ch?.chapters;
    const durationS = Array.isArray(ch) ? null : (ch?.duration_s ?? null);
    errors.push(...evaluateChapters({ chapters: list, durationS }));
  }

  const evidenceDigest = domainDigest('video-qc.rules', 1, inputObj);
  return {
    ok: errors.length === 0,
    exitCode: errors.length === 0 ? EXIT_OK : EXIT_GATE_FAIL,
    evidenceDigest,
    seamTable,
    errors,
    observations,
  };
}
