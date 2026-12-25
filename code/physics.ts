import Matter from "matter-js";
import { Easing, random, spring } from "remotion";

/* ============================================================================
 * Sharpivo Deterministic Cinema Physics Toolkit
 * ----------------------------------------------------------------------------
 * Pure frame-driven physics + pre-baked Matter.js simulation utilities for
 * headless 60 fps Remotion rendering. Synthesized from:
 *   - iart-ai/motion-skills (easing curves, distance scaling, stagger caps)
 *   - Remocn/remocn (incommensurate impact shake, continuous iris curve)
 *   - Matter.js (pre-baked rigid-body worlds + collision-to-SFX export)
 * ============================================================================ */

/** Exact audio cue format accepted by `scripts/audio_director.py`. */
export type SharpivoSfxName =
  | "thump_soft"
  | "ruler_tick"
  | "key_clack"
  | "air_whoosh"
  | "whip_snap"
  | "sub_boom"
  | "glass_ping"
  | "bell_high"
  | "sparkle_run"
  | "riser_swell"
  | "stamp_slam"
  | "glitch_zap"
  | "radar_ping"
  | "paper_slide"
  | "shutter_click"
  | "counter_tick"
  | "ui_pop"
  | "alert_chirp";

export interface AudioDirectorCue {
  frame: number;
  fps: number;
  sfx: SharpivoSfxName;
  volume: number;
  label?: string;
}

/* ============================================================================
 * 1. Named Easing Curves & Spring Presets (from motion-skills)
 * ============================================================================ */
export const MOTION_EASE = {
  /** Balanced entrance: fast launch, gentle settle */
  enter: Easing.bezier(0.33, 1, 0.68, 1),
  /** Dramatic premium entrance */
  enterExpo: Easing.bezier(0.16, 1, 0.3, 1),
  /** Decisive snappy UI arrival */
  enterQuint: Easing.bezier(0.22, 1, 0.36, 1),
  /** Accelerating exit */
  exit: Easing.bezier(0.7, 0, 0.84, 0),
  /** Balanced on-screen reposition */
  move: Easing.bezier(0.65, 0, 0.35, 1),
  /** Dramatic whip/reposition with long hold */
  moveExpo: Easing.bezier(0.87, 0, 0.13, 1),
  /** Reference-reel timing curve */
  timingCurve: Easing.bezier(0.75, 0, 0.25, 1),
  /** Branded pop with controlled overshoot */
  pop: Easing.bezier(0.34, 1.56, 0.64, 1),
  /** Anticipation dip before launch */
  anticipate: Easing.bezier(0.36, 0, 0.66, -0.56),
  /** Anticipate + overshoot */
  anticipatePop: Easing.bezier(0.68, -0.6, 0.32, 1.6),
  /** Continuous iris open acceleration */
  irisOpen: Easing.bezier(0.45, 0, 0.75, 0.6),
} as const;

export const SPRING_PRESETS = {
  /** Crisp default UI snap (minimal overshoot) */
  snappy: { damping: 30, stiffness: 300, mass: 1 },
  /** Lively pop for badges, dots, and micro-hits */
  bouncy: { damping: 14, stiffness: 380, mass: 0.9 },
  /** Heavy card / modal arrival */
  heavy: { damping: 24, stiffness: 180, mass: 1.45 },
  /** High-velocity impact squash recovery */
  squashRecovery: { damping: 9, stiffness: 260, mass: 1 },
  /** Critically damped precision lock (zero bounce) */
  locked: { damping: 50, stiffness: 500, mass: 1 },
} as const;

/**
 * Square-root distance-to-duration scaling (keeps perceived velocity natural).
 * Example: base 300ms @ 200px -> 800px move ≈ 600ms.
 */
export function scaleDurationFrames(
  distancePx: number,
  fps: number,
  baseMs = 300,
  baseDistancePx = 200,
): number {
  const ratio = Math.max(0.1, Math.abs(distancePx) / Math.max(1, baseDistancePx));
  const scaledMs = baseMs * Math.sqrt(ratio);
  return Math.max(1, Math.round((scaledMs / 1000) * fps));
}

/**
 * Caps group reveal stagger so total entrance never drags past `maxTotalMs`.
 */
export function computeStaggerFrames(
  count: number,
  fps: number,
  preferredOffsetMs = 55,
  maxTotalMs = 700,
): number {
  if (count <= 1) return 0;
  const maxOffsetMs = maxTotalMs / (count - 1);
  const offsetMs = Math.min(preferredOffsetMs, maxOffsetMs);
  return Math.max(1, Math.round((offsetMs / 1000) * fps));
}

/* ============================================================================
 * 2. Volume-Preserving Squash & Stretch
 * ============================================================================ */
export interface Scale2D {
  scaleX: number;
  scaleY: number;
}

/**
 * Converts a scalar stretch ratio along Y (>1 = tall/thin, <1 = flat/wide)
 * into 3D volume-preserving `{ scaleX, scaleY }` (`scaleX² * scaleY === 1`,
 * matching how a real sphere/cylinder deforms without looking paper-thin).
 */
export function volumePreserveY(stretchY: number, minY = 0.55, maxY = 1.6): Scale2D {
  const sy = Math.max(minY, Math.min(maxY, stretchY));
  return { scaleX: 1 / Math.sqrt(sy), scaleY: sy };
}

/**
 * Derives subtle squash-and-stretch from instantaneous vertical velocity
 * (elongates in mid-air) and an impact impulse (flattens on contact).
 */
export function squashFromVelocity(
  vyPxPerSec: number,
  impactPulse = 0,
  options?: {
    maxStretch?: number;
    maxSquash?: number;
    velocityScale?: number;
  },
): Scale2D {
  const maxStretch = options?.maxStretch ?? 0.24;
  const maxSquash = options?.maxSquash ?? 0.3;
  const velocityScale = options?.velocityScale ?? 2600;

  const speedStretch =
    1 + Math.min(maxStretch, (Math.abs(vyPxPerSec) / velocityScale) * maxStretch);
  const contactSquash = 1 - Math.max(0, Math.min(1, impactPulse)) * maxSquash;
  return volumePreserveY(speedStretch * contactSquash);
}

/* ============================================================================
 * 3. Analytic Gravity Drop + Damped Bounces + Contact Shadow + SFX Events
 * ============================================================================ */
export interface GravityBounceOptions {
  /** Drop height in pixels above floor (`y = 0` at floor). */
  dropHeightPx: number;
  /** Gravitational acceleration in px/s² (default feels punchy at 1080×1920). */
  gravity?: number;
  /** Restitution (bounciness) 0..0.92. Higher = more rebounds. */
  restitution?: number;
  /** Maximum number of rebounds to simulate. */
  maxBounces?: number;
  /** Starting frame relative to the scene. */
  startFrame?: number;
  /** Frame rate (Sharpivo default: 60). */
  fps?: number;
  /** Squash impulse strength on floor hit (0 = rigid, 1 = rubbery). */
  squashAmount?: number;
  /** Squash recovery duration in seconds. */
  squashDurationSec?: number;
}

export interface BounceImpactEvent {
  timeSec: number;
  frame: number;
  impactSpeedPxPerSec: number;
  normalizedStrength: number;
  bounceIndex: number;
}

export interface GravityBounceSample {
  /** Height above floor in pixels (>= 0). Render at `floorY - heightPx`. */
  heightPx: number;
  /** Signed vertical velocity (negative = falling down, positive = rising). */
  vyPxPerSec: number;
  /** Volume-preserving squash & stretch scale. */
  scale: Scale2D;
  /** 0..1 shadow scale/opacity factor (1 on floor, dims when airborne). */
  shadowFactor: number;
  /** True once energy has fully dissipated on the floor. */
  settled: boolean;
  /** True on frames immediately following a bounce impact. */
  isImpacting: boolean;
}

/** Computes exact analytic bounce impact times & speeds for SFX + visuals. */
export function getGravityBounceEvents(
  opts: GravityBounceOptions,
): BounceImpactEvent[] {
  const {
    dropHeightPx,
    gravity = 5200,
    restitution = 0.62,
    maxBounces = 5,
    startFrame = 0,
    fps = 60,
  } = opts;

  if (dropHeightPx <= 0 || gravity <= 0) return [];

  const e = Math.max(0, Math.min(0.92, restitution));
  const events: BounceImpactEvent[] = [];
  const t0 = Math.sqrt((2 * dropHeightPx) / gravity);
  const v0 = gravity * t0;

  let t = t0;
  let vImpact = v0;
  for (let i = 0; i < maxBounces; i++) {
    events.push({
      timeSec: t,
      frame: startFrame + Math.round(t * fps),
      impactSpeedPxPerSec: vImpact,
      normalizedStrength: v0 > 0 ? Math.min(1, vImpact / v0) : 0,
      bounceIndex: i,
    });
    vImpact *= e;
    if (vImpact < 90) break;
    t += (2 * vImpact) / gravity;
  }
  return events;
}

/** Evaluates exact position, velocity, squash/stretch, and shadow at `frame`. */
export function sampleGravityBounce(
  frame: number,
  opts: GravityBounceOptions,
): GravityBounceSample {
  const {
    dropHeightPx,
    gravity = 5200,
    restitution = 0.62,
    maxBounces = 5,
    startFrame = 0,
    fps = 60,
    squashAmount = 0.34,
    squashDurationSec = 0.14,
  } = opts;

  const localSec = (frame - startFrame) / fps;
  if (localSec <= 0) {
    return {
      heightPx: dropHeightPx,
      vyPxPerSec: 0,
      scale: { scaleX: 1, scaleY: 1 },
      shadowFactor: Math.max(0.15, 1 - dropHeightPx / Math.max(1, dropHeightPx * 1.4)),
      settled: false,
      isImpacting: false,
    };
  }

  const e = Math.max(0, Math.min(0.92, restitution));
  const tFirst = Math.sqrt((2 * Math.max(1, dropHeightPx)) / gravity);
  const vFirst = gravity * tFirst;

  let heightPx = 0;
  let vyPxPerSec = 0;
  let settled = false;
  let impactPulse = 0;
  let isImpacting = false;

  if (localSec < tFirst) {
    heightPx = Math.max(0, dropHeightPx - 0.5 * gravity * localSec * localSec);
    vyPxPerSec = -gravity * localSec;
  } else {
    let segStart = tFirst;
    let vImpact = vFirst;
    let found = false;

    for (let i = 0; i < maxBounces; i++) {
      const dtImpact = localSec - segStart;
      const strength = Math.min(1, vImpact / vFirst);
      if (dtImpact >= 0 && dtImpact < squashDurationSec) {
        // Fast squash down on contact, smooth damped release
        const u = dtImpact / squashDurationSec;
        const pulse = Math.sin(Math.min(1, u) * Math.PI) * Math.exp(-u * 2.1);
        impactPulse = Math.max(impactPulse, pulse * strength);
        if (dtImpact < 0.05) isImpacting = true;
      }

      const vLaunch = vImpact * e;
      if (vLaunch < 90) {
        heightPx = 0;
        vyPxPerSec = 0;
        settled = true;
        found = true;
        break;
      }

      const segDur = (2 * vLaunch) / gravity;
      if (localSec <= segStart + segDur) {
        const dt = localSec - segStart;
        heightPx = Math.max(0, vLaunch * dt - 0.5 * gravity * dt * dt);
        vyPxPerSec = vLaunch - gravity * dt;
        found = true;
        break;
      }

      segStart += segDur;
      vImpact = vLaunch;
    }

    if (!found) {
      heightPx = 0;
      vyPxPerSec = 0;
      settled = true;
    }
  }

  const maxSquash = Math.max(0, Math.min(0.45, squashAmount));
  const scale = squashFromVelocity(vyPxPerSec, impactPulse, {
    maxStretch: maxSquash * 0.65,
    maxSquash,
    velocityScale: vFirst * 1.15,
  });

  const normalizedH = Math.min(1, heightPx / Math.max(1, dropHeightPx));
  const shadowFactor = 1 - normalizedH * 0.72;

  return { heightPx, vyPxPerSec, scale, shadowFactor, settled, isImpacting };
}

/** Converts analytic gravity bounce impacts directly into `audio_director.py` cues. */
export function bounceEventsToAudioCues(
  events: BounceImpactEvent[],
  fps = 60,
  sfx: SharpivoSfxName = "thump_soft",
  maxVolume = 0.58,
): AudioDirectorCue[] {
  return events.map((ev) => ({
    frame: ev.frame,
    fps,
    sfx,
    volume: Number(Math.max(0.08, maxVolume * ev.normalizedStrength).toFixed(3)),
    label: `bounce_${ev.bounceIndex}`,
  }));
}

/* ============================================================================
 * 4. Impact Shake & Heavy Slam Recoil (from Remocn impact-shake)
 * ============================================================================ */
export interface ImpactShakeSample {
  x: number;
  y: number;
  rotateDeg: number;
  decay: number;
  flashOpacity: number;
  colorSplitPx: number;
}

/**
 * Incommensurate-frequency damped camera shake so recoil never looks looped.
 * Normalized to 30fps time internally so physics feel identical at 30 or 60 fps.
 */
export function sampleImpactShake(
  frame: number,
  impactFrame: number,
  options?: {
    fps?: number;
    intensity?: number;
    decayFramesAt30?: number;
    seed?: string;
    amplitudePx?: number;
  },
): ImpactShakeSample {
  const fps = options?.fps ?? 60;
  const k = options?.intensity ?? 1;
  const decayFramesAt30 = options?.decayFramesAt30 ?? 3.2;
  const amp = (options?.amplitudePx ?? 24) * k;
  const seed = options?.seed ?? "sharpivo-shake";

  const sinceAt30 = ((frame - impactFrame) * 30) / fps;
  if (sinceAt30 < 0 || k <= 0) {
    return { x: 0, y: 0, rotateDeg: 0, decay: 0, flashOpacity: 0, colorSplitPx: 0 };
  }

  const phase = random(seed) * Math.PI * 2;
  const decay = Math.exp(-sinceAt30 / decayFramesAt30);
  const x = decay * Math.sin(sinceAt30 * 2.9 + phase) * amp * 0.85;
  const y = decay * Math.cos(sinceAt30 * 3.7 + phase) * amp;
  const rotateDeg = decay * Math.sin(sinceAt30 * 2.3 + phase * 2) * 1.4 * k;
  const flashOpacity = sinceAt30 <= 2.5 ? Math.sin((sinceAt30 / 2.5) * Math.PI) * 0.22 * k : 0;
  const colorSplitPx = sinceAt30 <= 2.2 ? (1 - sinceAt30 / 2.2) * 8 * k : 0;

  return { x, y, rotateDeg, decay, flashOpacity, colorSplitPx };
}

/**
 * Pure quadratic heavy drop + damped spring squash recovery (for `WEIGHT`-style slams).
 */
export function sampleHeavyDrop(
  frame: number,
  startFrame: number,
  impactFrame: number,
  dropDistancePx: number,
  fps = 60,
): { offsetY: number; scale: Scale2D; landed: boolean; progress: number } {
  const span = Math.max(1, impactFrame - startFrame);
  const u = Math.max(0, Math.min(1, (frame - startFrame) / span));

  if (frame < impactFrame) {
    // Pure gravitational acceleration — zero ease-out before impact
    const eased = u * u;
    const offsetY = -dropDistancePx * (1 - eased);
    const stretch = 1 + 0.16 * eased;
    return {
      offsetY,
      scale: volumePreserveY(stretch),
      landed: false,
      progress: u,
    };
  }

  const recovery = spring({
    frame: frame - impactFrame,
    fps,
    config: SPRING_PRESETS.squashRecovery,
  });
  const squash = 1 - recovery;
  return {
    offsetY: 0,
    scale: {
      scaleX: 1 + 0.16 * squash,
      scaleY: 1 - 0.2 * squash,
    },
    landed: true,
    progress: 1,
  };
}

/* ============================================================================
 * 5. Continuous Iris Curve (from Remocn iris-wipe — zero keyframe stalls)
 * ============================================================================ */
export const IRIS_COVER_PERCENT = 150;

/**
 * Smooth closing iris radius (% of frame diagonal / sqrt(2)). Rushes in,
 * briefly lingers as an accent dot, then snaps shut with zero stall.
 */
export function irisClosingRadius(u: number, holdRadiusPct = 12): number {
  const c = Math.max(0, Math.min(1, u));
  return holdRadiusPct * (1 - c ** 3) + (IRIS_COVER_PERCENT - holdRadiusPct) * (1 - c) ** 5;
}

/**
 * Anticipation + slingshot scale curve: shrinks slightly before bursting past 1.
 */
export function anticipationSlingshot(
  progress: number,
  dipRatio = 0.18,
  dipAmount = 0.14,
): number {
  const p = Math.max(0, Math.min(1, progress));
  if (p < dipRatio) {
    const u = p / Math.max(0.001, dipRatio);
    return 1 - Math.sin(u * Math.PI * 0.5) * dipAmount;
  }
  const u = (p - dipRatio) / Math.max(0.001, 1 - dipRatio);
  const eased = Easing.out(Easing.exp)(u);
  return 1 - dipAmount + (1 + dipAmount) * eased;
}

/* ============================================================================
 * 6. Pre-Baked Deterministic Matter.js World Runner
 * ============================================================================ */
export interface MatterBodySnapshot {
  id: number;
  label: string;
  x: number;
  y: number;
  angle: number;
  vx: number;
  vy: number;
  speed: number;
}

export interface MatterCollisionEvent {
  frame: number;
  fps: number;
  bodyA: string;
  bodyB: string;
  impactSpeed: number;
  x: number;
  y: number;
}

export interface BakedMatterSimulation {
  totalFrames: number;
  fps: number;
  /** O(1) lookup by frame index (`frames[frame]`). */
  frames: MatterBodySnapshot[][];
  /** Deduplicated collision events captured during the bake. */
  collisions: MatterCollisionEvent[];
}

export interface BakeMatterOptions {
  totalFrames: number;
  fps?: number;
  gravityY?: number;
  substeps?: number;
  /** Minimum relative impact speed to emit a collision event. */
  minCollisionSpeed?: number;
  /** Per-pair cooldown in frames to suppress micro-jitter SFX spam. */
  collisionCooldownFrames?: number;
}

/**
 * Runs a headless Matter.js rigid-body world ONCE for `0..totalFrames` and
 * caches every body transform + collision event for deterministic scrubbing.
 *
 * Wrap calls in `useMemo()` inside Remotion components.
 */
export function bakeMatterWorld(
  setup: (engine: Matter.Engine, world: Matter.World) => void,
  options: BakeMatterOptions,
): BakedMatterSimulation {
  const {
    totalFrames,
    fps = 60,
    gravityY = 1.65,
    substeps = 2,
    minCollisionSpeed = 2.4,
    collisionCooldownFrames = 5,
  } = options;

  const engine = Matter.Engine.create({
    gravity: { x: 0, y: gravityY, scale: 0.001 },
    positionIterations: 8,
    velocityIterations: 6,
  });

  setup(engine, engine.world);

  const frames: MatterBodySnapshot[][] = [];
  const collisions: MatterCollisionEvent[] = [];
  const lastPairFrame = new Map<string, number>();

  let currentFrame = 0;
  Matter.Events.on(engine, "collisionStart", (event) => {
    for (const pair of event.pairs) {
      const { bodyA, bodyB } = pair;
      const dvx = bodyA.velocity.x - bodyB.velocity.x;
      const dvy = bodyA.velocity.y - bodyB.velocity.y;
      const speed = Math.hypot(dvx, dvy);
      if (speed < minCollisionSpeed) continue;

      const key =
        bodyA.id < bodyB.id ? `${bodyA.id}:${bodyB.id}` : `${bodyB.id}:${bodyA.id}`;
      const prev = lastPairFrame.get(key) ?? -Infinity;
      if (currentFrame - prev < collisionCooldownFrames) continue;
      lastPairFrame.set(key, currentFrame);

      const support = pair.collision.supports[0];
      collisions.push({
        frame: currentFrame,
        fps,
        bodyA: bodyA.label || `body_${bodyA.id}`,
        bodyB: bodyB.label || `body_${bodyB.id}`,
        impactSpeed: Number(speed.toFixed(3)),
        x: support ? support.x : (bodyA.position.x + bodyB.position.x) * 0.5,
        y: support ? support.y : (bodyA.position.y + bodyB.position.y) * 0.5,
      });
    }
  });

  const deltaMs = 1000 / (fps * Math.max(1, substeps));

  for (let f = 0; f < totalFrames; f++) {
    currentFrame = f;
    for (let s = 0; s < Math.max(1, substeps); s++) {
      Matter.Engine.update(engine, deltaMs);
    }

    const bodies = Matter.Composite.allBodies(engine.world);
    frames.push(
      bodies
        .filter((b) => !b.isStatic)
        .map((b) => ({
          id: b.id,
          label: b.label || `body_${b.id}`,
          x: b.position.x,
          y: b.position.y,
          angle: b.angle,
          vx: b.velocity.x,
          vy: b.velocity.y,
          speed: Math.hypot(b.velocity.x, b.velocity.y),
        })),
    );
  }

  Matter.World.clear(engine.world, false);
  Matter.Engine.clear(engine);

  return { totalFrames, fps, frames, collisions };
}

/**
 * Converts baked Matter.js collision events straight into `audio_director.py` cues,
 * scaling volume naturally by relative impact velocity.
 */
export function collisionsToAudioCues(
  collisions: MatterCollisionEvent[],
  options?: {
    sfx?: SharpivoSfxName;
    heavySfx?: SharpivoSfxName;
    heavySpeedThreshold?: number;
    maxVolume?: number;
    referenceSpeed?: number;
    maxCues?: number;
  },
): AudioDirectorCue[] {
  const sfx = options?.sfx ?? "thump_soft";
  const heavySfx = options?.heavySfx ?? "stamp_slam";
  const heavySpeedThreshold = options?.heavySpeedThreshold ?? 14;
  const maxVolume = options?.maxVolume ?? 0.62;
  const referenceSpeed = options?.referenceSpeed ?? 18;
  const maxCues = options?.maxCues ?? 48;

  return collisions.slice(0, maxCues).map((c) => {
    const norm = Math.min(1, Math.max(0.15, c.impactSpeed / referenceSpeed));
    return {
      frame: c.frame,
      fps: c.fps,
      sfx: c.impactSpeed >= heavySpeedThreshold ? heavySfx : sfx,
      volume: Number((maxVolume * norm).toFixed(3)),
      label: `${c.bodyA}×${c.bodyB}`,
    };
  });
}

/* ============================================================================
 * 7. Deterministic Dot-Matrix Morph & Shockwave Helpers (for <canvas>)
 * ============================================================================ */
export interface DotGridPoint {
  gx: number;
  gy: number;
  x: number;
  y: number;
  distFromCenter: number;
}

/** Generates a normalized dot grid centered around `(0, 0)`. */
export function buildDotGrid(cols: number, rows: number, spacingPx: number): DotGridPoint[] {
  const pts: DotGridPoint[] = [];
  const halfW = ((cols - 1) * spacingPx) * 0.5;
  const halfH = ((rows - 1) * spacingPx) * 0.5;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * spacingPx - halfW;
      const y = r * spacingPx - halfH;
      pts.push({
        gx: c,
        gy: r,
        x,
        y,
        distFromCenter: Math.hypot(x, y),
      });
    }
  }
  return pts;
}

/** Returns 0..1 radial shockwave amplitude at `dist` for expanding ring waves. */
export function radialShockwave(
  dist: number,
  waveRadius: number,
  waveWidth = 75,
): number {
  const d = Math.abs(dist - waveRadius);
  if (d >= waveWidth) return 0;
  return Math.cos((d / waveWidth) * (Math.PI * 0.5)) ** 2;
}
