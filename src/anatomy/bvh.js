import * as THREE from 'three';
import { JOINT_DEFS, Rig, quatToSemantic, semanticToQuat } from './rig.js';

// Motion capture (BVH) → the rig's semantic joint angles.
//
// Retargeting by world rotations: each rig segment takes the world rotation of the mocap bone it maps
// to, relative to that bone's rest pose (all BVH channels zero), so the rig's own proportions and rest
// geometry are kept and only the motion is copied. Where the two rest poses differ by much – the arms:
// a mocap T-pose has them out to the side, the rig hangs them down, palms forward – a fixed rest
// correction (shortest arc from the rig's rest direction to the mocap's) is applied first. Elbow
// flexion in a T-pose brings the hand forward, as from the anatomical position, so no axial
// correction is needed; forearm pronation is not taken from the mocap (see quatToSemantic).
// Local rotations are then projected onto the rig's joint axes (quatToSemantic): a knee keeps only
// its flexion, a scapula only elevation / protraction.

/** Parses a BVH file: { root, joints (pre-order), frames: Float32Array[], frameTime }. */
export function parseBVH(text) {
  const tok = text.split(/\s+/).filter(Boolean);
  let i = 0;
  const next = () => tok[i++];
  const num = () => parseFloat(next());
  const expect = (w) => {
    const t = next();
    if (t !== w) throw new Error(`BVH: expected "${w}", got "${t}" (token ${i})`);
  };
  const joints = [];
  let nChannels = 0;
  function readJoint(parent) {
    const j = { name: next(), parent, offset: null, channels: [], channelStart: 0, children: [], end: null };
    joints.push(j);
    expect('{');
    for (;;) {
      const t = next();
      if (t === 'OFFSET') j.offset = new THREE.Vector3(num(), num(), num());
      else if (t === 'CHANNELS') {
        const n = parseInt(next(), 10);
        j.channelStart = nChannels;
        for (let k = 0; k < n; k++) j.channels.push(next());
        nChannels += n;
      } else if (t === 'JOINT') j.children.push(readJoint(j));
      else if (t === 'End') {
        expect('Site');
        expect('{');
        expect('OFFSET');
        j.end = new THREE.Vector3(num(), num(), num());
        expect('}');
      } else if (t === '}') return j;
      else throw new Error(`BVH: unexpected "${t}" in joint ${j.name}`);
    }
  }
  expect('HIERARCHY');
  expect('ROOT');
  const root = readJoint(null);
  expect('MOTION');
  expect('Frames:');
  const n = parseInt(next(), 10);
  expect('Frame');
  expect('Time:');
  const frameTime = num();
  const frames = [];
  for (let f = 0; f < n && i < tok.length; f++) {
    const v = new Float32Array(nChannels);
    for (let c = 0; c < nChannels; c++) v[c] = num();
    frames.push(v);
  }
  return { root, joints, frames, frameTime };
}

const AXIS = { X: new THREE.Vector3(1, 0, 0), Y: new THREE.Vector3(0, 1, 0), Z: new THREE.Vector3(0, 0, 1) };

/** World rotations and positions of every BVH joint in one frame (BVH units). */
export function bvhPose(bvh, frame) {
  const rot = {};
  const pos = {};
  const q = new THREE.Quaternion();
  for (const j of bvh.joints) {
    const local = new THREE.Quaternion();
    const t = new THREE.Vector3();
    j.channels.forEach((ch, k) => {
      const v = frame[j.channelStart + k];
      if (ch.endsWith('rotation')) local.multiply(q.setFromAxisAngle(AXIS[ch[0]], v * THREE.MathUtils.DEG2RAD));
      else t.setComponent('XYZ'.indexOf(ch[0]), v);
    });
    if (j.parent) {
      rot[j.name] = rot[j.parent.name].clone().multiply(local);
      pos[j.name] = j.offset.clone().applyQuaternion(rot[j.parent.name]).add(pos[j.parent.name]);
    } else {
      rot[j.name] = local;
      pos[j.name] = j.offset.clone().add(t);
    }
  }
  return { rot, pos };
}

// Bone names tried for each rig joint (case-insensitive, any "namespace:" prefix ignored); sided ones
// with a Left / Right (or L / R, l / r) prefix. Covers MotionBuilder / Cologne, CMU and Mixamo exports.
const NAMES = {
  pelvis: ['hips', 'hip', 'pelvis', 'root'],
  neck: ['neck'],
  head: ['head'],
  scapula: ['shoulder', 'collar', 'clavicle'],
  shoulder: ['arm', 'upperarm', 'shldr'],
  elbow: ['forearm', 'lowerarm'],
  wrist: ['hand'],
  hip: ['upleg', 'thigh', 'upperleg'],
  knee: ['leg', 'shin', 'lowerleg'],
  ankle: ['foot'],
};
const SIDE_PREFIX = { L: ['left', 'l', 'l_'], R: ['right', 'r', 'r_'] };

/** Maps every rig joint to a BVH joint: { rigName: bvhJoint }. Throws when one is missing. */
export function mapSkeleton(bvh) {
  const byName = new Map(bvh.joints.map((j) => [j.name.replace(/^.*:/, '').toLowerCase(), j]));
  const find = (names, side) => {
    for (const n of names) for (const p of side ? SIDE_PREFIX[side] : ['']) if (byName.has(p + n)) return byName.get(p + n);
    return null;
  };
  const map = {};
  for (const def of JOINT_DEFS) {
    const side = def.name.match(/_(L|R)$/)?.[1];
    const base = def.name.replace(/_(L|R)$/, '');
    if (base === 'lumbar' || base === 'thorax') continue;
    const j = find(NAMES[base], side);
    if (j) map[def.name] = j;
  }
  // spine: the thorax is the bone the neck hangs from, the lumbar the first bone above the hips on
  // the way to it; bones in between (Spine2 …) are folded into the thorax's local rotation
  if (map.neck && map.pelvis) {
    const path = [];
    for (let j = map.neck.parent; j && j !== map.pelvis; j = j.parent) path.unshift(j);
    if (path.length >= 2) [map.lumbar, map.thorax] = [path[0], path[path.length - 1]];
  }
  const missing = JOINT_DEFS.map((d) => d.name).filter((n) => !map[n]);
  if (missing.length) throw new Error(`BVH: no bone found for ${missing.join(', ')} (bones: ${bvh.joints.map((j) => j.name).join(', ')})`);
  return map;
}

// Segment directions compared between the rig and the mocap: [rig joint, rig child joint].
export const SEGMENTS = [
  ['lumbar', 'thorax'],
  ['thorax', 'neck'],
  ['neck', 'head'],
  ...['L', 'R'].flatMap((s) => [
    [`scapula_${s}`, `shoulder_${s}`],
    [`shoulder_${s}`, `elbow_${s}`],
    [`elbow_${s}`, `wrist_${s}`],
    [`hip_${s}`, `knee_${s}`],
    [`knee_${s}`, `ankle_${s}`],
  ]),
];
// Limb roots whose axial turn is set by the plane the hinge below them bends in: the middle and end
// joints, and the way the end segment moves (in the root's rest frame) when the hinge flexes.
const HINGE = {
  shoulder: { mid: 'elbow', end: 'wrist', bend: new THREE.Vector3(0, 0, 1) },
  hip: { mid: 'knee', end: 'ankle', bend: new THREE.Vector3(0, 0, -1), foot: new THREE.Vector3(0, 0, 1) },
};

/** Angle (rad) about axis a that turns f onto s, both projected onto the plane normal to a (0 if degenerate). */
function twistTo(a, f, s) {
  const fp = f.clone().addScaledVector(a, -f.dot(a));
  const sp = s.clone().addScaledVector(a, -s.dot(a));
  if (fp.lengthSq() < 1e-8 || sp.lengthSq() < 1e-8) return 0;
  return Math.atan2(fp.clone().cross(sp).dot(a), fp.dot(sp));
}
// Rest corrections larger than this (degrees) are applied (T-pose arms); smaller differences between
// the two skeletons are kept as the rig's own anatomy.
const REST_FIX_MIN = 30;

/**
 * Retargets a parsed BVH onto the rig.
 *   times: seconds to sample (default: every frame)
 *   heading: turn the whole motion so that the pelvis faces +Z in the first sampled frame (default on)
 *   palms: the hands in the mocap rest pose when it is a T-pose: 'down' (default, the usual T-pose) or 'forward'
 * Returns { map, frames: [{ t, angles: { joint: {…} }, quats: { joint: Quaternion }, lost: { joint: deg } }], fixes }.
 */
export function retarget(bvh, { times = null, heading = true, palms = 'down' } = {}) {
  const map = mapSkeleton(bvh);
  const parent = Object.fromEntries(JOINT_DEFS.map((d) => [d.name, d.parent]));
  const rest = Object.fromEntries(JOINT_DEFS.map((d) => [d.name, new THREE.Vector3(...d.pos)]));
  const restBVH = bvhPose(bvh, new Float32Array(bvh.frames[0].length));
  // the model's left is +X: a BVH whose Left bones sit at −X would need mirroring (not handled)
  if (restBVH.pos[map.hip_L.name].x <= restBVH.pos[map.hip_R.name].x) throw new Error('BVH: the left hip is not on +X in the rest pose');

  // rest corrections, one per arm (shoulder, elbow and wrist share it)
  const fix = {};
  const fixes = {};
  for (const s of ['L', 'R']) {
    const a = rest[`elbow_${s}`].clone().sub(rest[`shoulder_${s}`]).normalize();
    const b = restBVH.pos[map[`elbow_${s}`].name].clone().sub(restBVH.pos[map[`shoulder_${s}`].name]).normalize();
    const angle = a.angleTo(b) * THREE.MathUtils.RAD2DEG;
    if (angle < REST_FIX_MIN) continue;
    const q = new THREE.Quaternion().setFromUnitVectors(a, b);
    for (const j of ['shoulder', 'elbow']) fix[`${j}_${s}`] = q;
    // a T-pose has the palms down: the forearm pronated 90° from the rig's palms-forward rest
    fix[`wrist_${s}`] = palms === 'down' ? q.clone().multiply(semanticToQuat(`wrist_${s}`, { pron: 90 })) : q;
    fixes[`arm_${s}`] = angle;
  }

  const dt = bvh.frameTime;
  const idx = times ? times.map((t) => Math.min(bvh.frames.length - 1, Math.max(0, Math.round(t / dt)))) : bvh.frames.map((_, f) => f);
  let G = new THREE.Quaternion();
  if (heading && idx.length) {
    const f = new THREE.Vector3(0, 0, 1).applyQuaternion(bvhPose(bvh, bvh.frames[idx[0]]).rot[map.pelvis.name]);
    G = new THREE.Quaternion().setFromAxisAngle(AXIS.Y, -Math.atan2(f.x, f.z));
  }
  const frames = idx.map((fi) => {
    const { rot, pos } = bvhPose(bvh, bvh.frames[fi]);
    const target = (name) => {
      const w = G.clone().multiply(rot[map[name].name]);
      return fix[name] ? w.multiply(fix[name]) : w;
    };
    const dir = (a, b) => pos[map[b].name].clone().sub(pos[map[a].name]).applyQuaternion(G).normalize();
    // direction of a mocap bone (to its first child or end site): the foot's long axis
    const tipDir = (name) => {
      const j = map[name];
      const tip = j.children.length ? pos[j.children[0].name].clone() : j.end.clone().applyQuaternion(rot[j.name]).add(pos[j.name]);
      return tip.sub(pos[j.name]).applyQuaternion(G).normalize();
    };
    // the rig's own world rotations, built down the tree from the projected local rotations, so a
    // rotation one joint cannot show is passed on to its child (forearm twist → wrist pronation)
    const world = {};
    const angles = {};
    const quats = {};
    const lost = {};
    for (const d of JOINT_DEFS) {
      const name = d.name;
      const base = name.replace(/_(L|R)$/, '');
      const side = name.slice(-1);
      const pw = d.parent ? world[d.parent] : new THREE.Quaternion();
      let w = target(name);
      if (HINGE[base]) {
        // upper arm / thigh: turn it about its own axis so that the hinge below bends in the plane
        // the mocap limb bends in (mocap twist of the humerus / femur is unreliable, the plane is not)
        const { mid, end, bend, foot } = HINGE[base];
        const a = rest[`${mid}_${side}`].clone().sub(rest[name]).applyQuaternion(w).normalize();
        const s = dir(`${mid}_${side}`, `${end}_${side}`);
        const weight = THREE.MathUtils.clamp((a.angleTo(s) * THREE.MathUtils.RAD2DEG - 10) / 20, 0, 1);
        let theta = weight * twistTo(a, bend.clone().applyQuaternion(w), s);
        // a straight leg: turn the thigh so the foot points where the mocap foot points (the rig's
        // ankle only flexes, so a foot turned out at the ankle in the mocap is a hip rotation here)
        if (foot && weight < 1) theta += (1 - weight) * twistTo(a, foot.clone().applyQuaternion(w), tipDir(`${end}_${side}`));
        w = new THREE.Quaternion().setFromAxisAngle(a, theta).multiply(w);
      }
      const local = pw.clone().invert().multiply(w);
      if (base === 'elbow' || base === 'knee') {
        // hinge: the flexion that points the segment along the mocap one (in the parent's frame)
        const child = `${base === 'elbow' ? 'wrist' : 'ankle'}_${side}`;
        const d0 = rest[child].clone().sub(rest[name]);
        const s = dir(name, child).applyQuaternion(pw.clone().invert());
        const alpha = Math.atan2(s.z, -s.y) - Math.atan2(d0.z, -d0.y);
        const deg = THREE.MathUtils.radToDeg(Math.atan2(Math.sin(alpha), Math.cos(alpha)));
        angles[name] = { flex: base === 'elbow' ? deg : -deg };
      } else angles[name] = quatToSemantic(name, local);
      quats[name] = semanticToQuat(name, angles[name]);
      lost[name] = (2 * Math.acos(Math.min(1, Math.abs(quats[name].dot(local)))) * 180) / Math.PI;
      world[name] = pw.clone().multiply(quats[name]);
    }
    return { t: fi * dt, frame: fi, angles, quats, lost, G };
  });
  return { map, frames, fixes, G };
}

/**
 * Fit of retargeted frames: angle (degrees) between each rig segment and its mocap bone, per frame,
 * with the projected angles applied to a rig. A large error means the rig cannot show the motion
 * (lost degrees of freedom) or the bone mapping is wrong.
 */
export function segmentErrors(bvh, result) {
  const rig = new Rig();
  const { map } = result;
  const p = new THREE.Vector3();
  const c = new THREE.Vector3();
  return result.frames.map((fr) => {
    rig.applyQuats(fr.quats);
    const { pos } = bvhPose(bvh, bvh.frames[fr.frame]);
    const err = {};
    for (const [a, b] of SEGMENTS) {
      const dr = rig.joints[b].getWorldPosition(c).sub(rig.joints[a].getWorldPosition(p)).normalize();
      const dm = pos[map[b].name].clone().sub(pos[map[a].name]).applyQuaternion(fr.G).normalize();
      err[a] = dr.angleTo(dm) * THREE.MathUtils.RAD2DEG;
    }
    return err;
  });
}
