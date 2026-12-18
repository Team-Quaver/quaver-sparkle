// Lattice 相机运动 —— 非线性弹簧 + 拖拽惯性。
//
// 相机永远只有一个「实际位置」，切歌 / 点海报只是换一个目标中心（让某张展开卡落到视口正中）。
// 目标变化时不重置速度：上一段滑动/拖拽的惯性会带进新目标，弹簧用略低于临界阻尼的
// 参数收尾，先轻微过冲再回正，而不是线性地「匀速滑过去」。拖拽松手时则按指数摩擦继续
// 滑一段（真正的甩动惯性），直到速度低于阈值停住。
import type { WorldRect } from "./wall";

export interface CameraPosition {
    x: number;
    y: number;
    scale: number;
}

export interface CameraVelocity {
    x: number;
    y: number;
}

export const SPRING_OMEGA = 12.5;
export const SPRING_ZETA = 0.66;
export const COAST_FRICTION = 4.8;
export const COAST_STOP_SPEED = 18;
export const SPRING_STOP_DISTANCE = 0.35;
export const SPRING_STOP_SPEED = 5;

/** 让世界矩形中心落到视口正中时的相机位置。 */
export const cameraForRect = (
    rect: WorldRect,
    width: number,
    height: number,
    scale: number,
): CameraPosition => ({
    x: width / 2 - (rect.x + rect.width / 2) * scale,
    y: height / 2 - (rect.y + rect.height / 2) * scale,
    scale,
});

export interface SpringStep {
    camera: CameraPosition;
    velocity: CameraVelocity;
    done: boolean;
}

/**
 * 半隐式欧拉积分一步弹簧（固定上限子步，低帧率/切后台回来后也不会炸）。
 * 欠阻尼给出的过冲就是「惯性」的视觉来源；速度和位移都带到下一步，重定向目标不突兀。
 */
export const springCameraStep = (
    from: CameraPosition,
    velocity: CameraVelocity,
    target: CameraPosition,
    dt: number,
): SpringStep => {
    const stamp = Math.max(0, Math.min(dt, 0.05));

    if (stamp <= 0) return { camera: from, velocity, done: false };

    const stiffness = SPRING_OMEGA * SPRING_OMEGA;
    const damping = 2 * SPRING_ZETA * SPRING_OMEGA;
    const steps = Math.max(1, Math.ceil(stamp / (1 / 120)));
    const h = stamp / steps;
    let x = from.x;
    let y = from.y;
    let vx = velocity.x;
    let vy = velocity.y;

    for (let i = 0; i < steps; i++) {
        vx += (-stiffness * (x - target.x) - damping * vx) * h;
        vy += (-stiffness * (y - target.y) - damping * vy) * h;
        x += vx * h;
        y += vy * h;
    }

    const dx = target.x - x;
    const dy = target.y - y;
    const closeEnough =
        Math.abs(dx) <= SPRING_STOP_DISTANCE &&
        Math.abs(dy) <= SPRING_STOP_DISTANCE &&
        Math.abs(vx) <= SPRING_STOP_SPEED &&
        Math.abs(vy) <= SPRING_STOP_SPEED;

    if (closeEnough) {
        return {
            camera: { ...target },
            velocity: { x: 0, y: 0 },
            done: true,
        };
    }

    return {
        camera: { x, y, scale: target.scale },
        velocity: { x: vx, y: vy },
        done: false,
    };
};

export interface CoastStep {
    camera: CameraPosition;
    velocity: CameraVelocity;
    done: boolean;
}

/** 拖拽松手后的自由惯性：速度按指数摩擦衰减；世界无限延伸，不设边界。 */
export const coastCameraStep = (
    from: CameraPosition,
    velocity: CameraVelocity,
    dt: number,
): CoastStep => {
    const stamp = Math.max(0, Math.min(dt, 0.05));

    if (stamp <= 0) return { camera: from, velocity, done: false };

    const decay = Math.exp(-COAST_FRICTION * stamp);
    const nextVx = velocity.x * decay;
    const nextVy = velocity.y * decay;
    const camera = {
        ...from,
        x: from.x + nextVx * stamp,
        y: from.y + nextVy * stamp,
    };

    if (Math.hypot(nextVx, nextVy) <= COAST_STOP_SPEED) {
        return { camera, velocity: { x: 0, y: 0 }, done: true };
    }

    return { camera, velocity: { x: nextVx, y: nextVy }, done: false };
};
