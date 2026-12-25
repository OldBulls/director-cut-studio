/**
 * tests/flow-fixture.mjs — optional_gen_media（Google Flow）门禁正例夹具（可变异做负例）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

export function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 在 dir（manifest 目录，basename 会被 approval.project 校验）下建一套合法 Flow 夹具。
 * 返回对象可直接改字段，然后调用 fixture.write() 重新落盘。
 */
export function makeFlowFixture({
  dir,
  flowHome = null,
  jobId = 'e030',
  attempt = 1,
  outputIndex = 1,
  approvalId = 'fa_20261224_77aa11',
  assetId = 'flow_20261224_rainy-crosswalk_omni_720p_8s_01',
} = {}) {
  const home = flowHome || path.join(path.dirname(dir), '_flow');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'flow'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'keyframes'), { recursive: true });
  fs.mkdirSync(path.join(home, 'approvals'), { recursive: true });

  const file = `${assetId}.mp4`;
  const assetPath = path.join(dir, 'flow', file);
  const payload = Buffer.from('fake-flow-video-bytes-for-gate-fixture');
  fs.writeFileSync(assetPath, payload);
  const sha = sha256Buf(payload);

  const kfPath = path.join(dir, 'keyframes', 'SEG03.png');
  fs.writeFileSync(kfPath, TINY_PNG);

  const fixture = {
    dir,
    flowHome: home,
    manifestPath: path.join(dir, 'storyboard-manifest.json'),
    flowSourcesPath: path.join(dir, 'flow', 'sources.json'),
    approvalPath: path.join(home, 'approvals', `${approvalId}.json`),
    assetPath,
    assetId,
    approvalId,
    file,
    sha,
    manifest: {
      schemaVersion: 1,
      project_id: 'flow-gate-fixture',
      structure_id: 'myth-vs-truth-split',
      aspect_ratio: '16:9',
      audio_master: {
        duration_sec: 8,
        script_segments: [{ id: 'S03', start_s: 0, end_s: 8, text: '雨夜路口，行人撑伞走过斑马线。' }],
      },
      segments: [
        {
          id: 'SEG03',
          script_segment_id: 'S03',
          start_s: 0,
          end_s: 8,
          visual_route: 'optional_gen_media',
          beat_id: 'common-trap-expose',
          visible_action: '雨夜路口行人撑伞走过斑马线，镜头缓慢推近',
          source_file: `flow/${file}`,
          audio: 'muted',
          flow: { jobId, attempt, outputIndex, assetId, approvalId, muted: true },
          keyframe: { path: 'keyframes/SEG03.png', sha256: sha256Buf(TINY_PNG), human_reviewed: false },
        },
      ],
    },
    approval: {
      approvalId,
      project: path.basename(dir),
      planId: 'fp_20261224_ab12cd',
      planDigest: 'sha256:' + 'a'.repeat(64),
      snapshotId: 'b'.repeat(64),
      startingBalance: { total: 10050, dailyRemaining: 50, monthlyRemaining: 10000 },
      approvedBy: 'user',
      approvedAt: '2026-12-24T20:02:00+08:00',
      expiresAt: '2026-12-25T20:02:00+08:00',
      maxCredits: 24,
      allowMonthly: false,
      jobIds: [jobId],
      state: 'active',
      runId: null,
      startedAt: null,
      consumedAt: null,
      consumedRunId: null,
      spentCredits: 0,
    },
    sources: {
      schemaVersion: 1,
      updatedAt: '2026-12-24T20:05:11+08:00',
      assets: [
        {
          id: assetId,
          file,
          sha256: sha,
          bytes: payload.length,
          source: 'google-flow',
          jobId,
          attempt,
          outputIndex,
          approvalId,
          audio: 'muted',
          usable: true,
          qc: { verdict: 'pass', reviewedAt: '2026-12-24T20:06:00+08:00', reviewedBy: 'user' },
        },
      ],
    },
    write() {
      fs.mkdirSync(path.join(home, 'approvals'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'flow'), { recursive: true });
      fs.writeFileSync(fixture.manifestPath, JSON.stringify(fixture.manifest, null, 2), 'utf8');
      fs.writeFileSync(fixture.flowSourcesPath, JSON.stringify(fixture.sources, null, 2), 'utf8');
      fs.writeFileSync(fixture.approvalPath, JSON.stringify(fixture.approval, null, 2), 'utf8');
      fs.writeFileSync(assetPath, payload);
      fs.writeFileSync(kfPath, TINY_PNG);
    },
  };
  fixture.write();
  return fixture;
}
