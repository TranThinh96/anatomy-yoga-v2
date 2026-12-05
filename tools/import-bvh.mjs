// Motion capture (BVH) → poses in the format of src/data/poses.js (joint angles in degrees).
// Samples the clip, retargets each sample onto the rig (src/anatomy/bvh.js), reports how well the rig
// follows the mocap (segment direction error, rotation lost to joints with fewer degrees of freedom)
// and prints the samples as pose entries to paste into POSES (and run fit-poses on).
//   node tools/import-bvh.mjs <file.bvh> [--every 0.5] [--at 1.2,3.4] [--prefix squat] [--json out.json] [--verbose]
// --json writes { id: pose } for review-poses --json (renders the samples without balancing).
// Mocap from another body: the angles are a starting point, not a fitted pose – the feet will not sit
// exactly on the floor until fit-poses has run on them.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseBVH, retarget, segmentErrors, SEGMENTS } from '../src/anatomy/bvh.js';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const file = args.find((a, i) => !a.startsWith('--') && !['--every', '--at', '--prefix', '--json'].includes(args[i - 1]));
if (!file) {
  console.log('Usage: node tools/import-bvh.mjs <file.bvh> [--every 0.5] [--at 1.2,3.4] [--prefix name] [--json out.json] [--verbose]');
  process.exit(1);
}
const verbose = args.includes('--verbose');
const prefix = opt('--prefix') || basename(file, '.bvh').replace(/\W+/g, '_').toLowerCase();

const bvh = parseBVH(readFileSync(file, 'utf8'));
const duration = (bvh.frames.length - 1) * bvh.frameTime;
const every = parseFloat(opt('--every') || '0.5');
const times = opt('--at')
  ? opt('--at').split(',').map(Number)
  : Array.from({ length: Math.floor(duration / every) + 1 }, (_, i) => +(i * every).toFixed(3));
const result = retarget(bvh, { times });
const errors = segmentErrors(bvh, result);
// baseline: the two skeletons in their rest poses (all channels zero) differ by this much already
const rest = { ...bvh, frames: [new Float32Array(bvh.frames[0].length)] };
const restErr = segmentErrors(rest, retarget(rest, { heading: false }))[0];

console.log(`${basename(file)}: ${bvh.frames.length} frames, ${(1 / bvh.frameTime).toFixed(0)} fps, ${duration.toFixed(1)} s; ${times.length} samples`);
if (verbose) console.log(`bones: ${Object.entries(result.map).map(([r, j]) => `${r}←${j.name}`).join(', ')}`);
for (const [k, a] of Object.entries(result.fixes)) console.log(`rest correction ${k}: ${a.toFixed(0)}° (T-pose → arms down)`);

const f1 = (x) => x.toFixed(1).padStart(5);
console.log('\nsegment direction error (°): rest baseline | mean | max over samples');
for (const [a, b] of SEGMENTS) {
  const e = errors.map((x) => x[a]);
  const mean = e.reduce((s, x) => s + x, 0) / e.length;
  console.log(`  ${`${a}→${b}`.padEnd(22)} ${f1(restErr[a])} | ${f1(mean)} | ${f1(Math.max(...e))}`);
}
// elbow / knee are left out: their twist is not lost but given to the shoulder / hip (bvh.js)
console.log('rotation the rig cannot show (°, lost to its joint axes): mean | max');
for (const name of Object.keys(result.frames[0].lost).filter((n) => !/^(elbow|knee)_/.test(n))) {
  const l = result.frames.map((f) => f.lost[name]);
  const max = Math.max(...l);
  if (max < 5 && !verbose) continue;
  console.log(`  ${name.padEnd(22)} ${f1(l.reduce((s, x) => s + x, 0) / l.length)} | ${f1(max)}`);
}

/** Joint angles → a POSES entry: root for the pelvis, both sides merged when they agree within 2°. */
function toPose(angles) {
  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v)]).filter(([, v]) => v !== 0));
  const pose = {};
  for (const [name, a] of Object.entries(angles)) {
    if (name.endsWith('_R')) continue;
    if (name.endsWith('_L')) {
      const base = name.slice(0, -2);
      const r = angles[`${base}_R`];
      const same = Object.keys(a).every((k) => Math.abs(a[k] - r[k]) <= 2);
      if (same) pose[base] = round(Object.fromEntries(Object.keys(a).map((k) => [k, (a[k] + r[k]) / 2])));
      else [pose[`${base}_L`], pose[`${base}_R`]] = [round(a), round(r)];
    } else pose[name === 'pelvis' ? 'root' : name] = round(a);
  }
  return Object.fromEntries(Object.entries(pose).filter(([, v]) => Object.keys(v).length));
}

const poses = {};
console.log('\n// from', basename(file));
result.frames.forEach((fr, i) => {
  const id = `${prefix}_t${fr.t.toFixed(2).replace('.', '_')}`;
  poses[id] = toPose(fr.angles);
  const worst = Object.entries(errors[i]).sort((x, y) => y[1] - x[1])[0];
  const body = Object.entries(poses[id])
    .map(([k, v]) => `${k}: { ${Object.entries(v).map(([a, x]) => `${a}: ${x}`).join(', ')} }`)
    .join(', ');
  console.log(`${id}: { ${body} }, // worst segment ${worst[0]} ${worst[1].toFixed(0)}°`);
});
const json = opt('--json');
if (json) {
  writeFileSync(json, JSON.stringify(poses, null, 1));
  console.log(`\nwrote ${Object.keys(poses).length} poses to ${json}`);
}
