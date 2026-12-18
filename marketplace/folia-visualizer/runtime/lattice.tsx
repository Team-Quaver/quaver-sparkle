// Folia 歌词动效 —— Lattice（队列海报墙）
//
// 直接搬 Folia 本体（AGPL-3.0）：
//   · 墙 = 12×8 世界格（`wallTemplates.ts` 的 4 套模板 × 4 镜像），128px 格 / 8px 缝；
//   · 正在播放的那张在墙内**原地放大成 6×6 的卡片**，同块的其余 11 张按 `BLOCK_REFLOWS`
//     重新齿轮让位（`wall.ts: layoutExpandedBlock`）—— 不是另浮一张卡；
//   · 卡片构造照 `LatticePoster` + `LatticeLyrics`：封面铺底（cover）+ 压暗层 + 角标 +
//     左上「正在播放 · 01」/ 标题 / 歌手 + 中间当前歌词行与细线进度 + 底部播放 / 进度 / 打开播放页；
//   · 相机 `scale` 0.52 / 0.64 / 0.76，可拖拽平移；队列不够长时整格循环补满。
//
// 数据边界：Sparkle 插件只能经 np.songAt(offset) 按播放顺序取曲（0 = 当前），所以墙面是
// 「正在播放 + 接下来」，卡片角标只能是 01（原版的绝对队列序号拿不到）。
//
// 交互（照原版）：点海报 = 播放那张（当前那张 = 播放/暂停）；拖拽平移墙面（松手带惯性）；
//       切歌 / 点海报时相机用非线性弹簧滑到那张展开封面，速度跨目标连续；
//       Space 播放/暂停；Esc / Ctrl+B 回舞台；卡片控制条静止后像 Folia 一样收进阴影。
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ChevronLeft, LocateFixed, Pause, Play, Settings2 } from "lucide-react";
import type { SparkleNpViewCtx, SparkleSongSnapshot } from "@quaver/sparkle";
import { coverFor } from "./data";
import { useFoliaPrefs } from "./prefs";
import {
    cameraForRect,
    coastCameraStep,
    springCameraStep,
    COAST_STOP_SPEED,
    type CameraPosition,
    type CameraVelocity,
} from "./camera";
import {
    CELL, buildInstance, expandedRectOf, getInstanceBlock, getLatticeGeometry,
    layoutExpandedBlock, layoutLattice, nearestInstanceForSong,
    type WallInstance, type WorldGeometry, type WorldRect,
} from "./wall";
import { SLOTS_PER_BLOCK } from "./wallTemplates";

type Song = SparkleSongSnapshot;

interface WallState {
    songs: Song[];
    /** `songs` 里当前正在播放的那首的下标（数组顺序保持稳定，切歌只移动这个指针）。 */
    activeIndex: number;
    /** 当前展开成 6×6 的那张墙内海报（切歌/点击后会换到对应歌曲最近的那一张）。 */
    expanded: WallInstance | null;
}

const songsFor = (np: SparkleNpViewCtx): Song[] => {
    const total = np.queueLength();
    const out: Song[] = [];

    for (let offset = 0; offset < total; offset++) {
        const song = np.songAt(offset);

        if (song) out.push(song);
    }

    if (!out.length) {
        const current = np.current();

        if (current) out.push(current);
    }

    return out;
};

const initialWall = (np: SparkleNpViewCtx): WallState => {
    const songs = songsFor(np);
    const geometry = getLatticeGeometry(songs.length);
    const expanded = songs.length ? buildInstance(geometry, songs.length, 0, 0, 0) : null;

    return { songs, activeIndex: 0, expanded };
};

const sameSong = (a: Song | undefined, b: Song | undefined): boolean => !!a && !!b && a.mid === b.mid;

/**
 * 把宿主新给的「当前 + 后续」序列对齐到旧墙上那份稳定循环顺序。
 * 返回新当前曲在旧数组里的下标；对不上（队列被整体换掉/重排）返回 -1。
 */
const alignSongs = (existing: Song[], fresh: Song[]): number => {
    if (!existing.length || existing.length !== fresh.length) return -1;

    const total = existing.length;

    for (let start = 0; start < total; start++) {
        if (!sameSong(existing[start], fresh[0])) continue;
        let matches = true;

        for (let k = 0; k < total; k++) {
            if (!sameSong(existing[(start + k) % total], fresh[k])) {
                matches = false;
                break;
            }
        }

        if (matches) return start;
    }

    return -1;
};

const artistOf = (song: Song): string =>
    (song.singer ?? []).map(s => s.name).filter(Boolean).join(" / ") || song.album?.name || "未知歌手";

const fmt = (seconds: number): string => {
    const total = Math.max(0, Math.floor(seconds || 0));

    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const isTyping = (target: EventTarget | null): boolean => {
    const el = target instanceof HTMLElement ? target : null;

    return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
};

const reduceMotion = (): boolean =>
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const scaleFor = (width: number): number => (width < 640 ? 0.52 : width < 1100 ? 0.64 : 0.76);

/** 当前歌词行 + 行号；逐字优先，退回行级。 */
const lyricAt = (np: SparkleNpViewCtx): { text: string; index: number; total: number } => {
    const t = np.time() - (np.lyricDelay?.() ?? 0) / 1000;

    if (np.karaokeActive()) {
        const lines = np.karaoke();

        if (lines.length) {
            let index = -1;

            for (let i = 0; i < lines.length; i++) {
                if (lines[i].startTime <= t * 1000) index = i;
                else break;
            }

            const line = lines[index];

            return { text: line ? line.words.map(w => w.word).join("") : "", index, total: lines.length };
        }
    }

    const lines = np.lyrics();
    let index = -1;

    for (let i = 0; i < lines.length; i++) {
        if (lines[i].t <= t) index = i;
        else break;
    }

    return { text: index >= 0 ? lines[index].text : "", index, total: lines.length };
};

/** 让某张展开卡居中时的相机位置（找不到实例就退回视口中心）。 */
const homeFor = (
    width: number,
    height: number,
    scale: number,
    total: number,
    instance?: WallInstance | null,
): CameraPosition => {
    const count = Math.max(1, total);
    const geometry = getLatticeGeometry(count);
    const target = instance ?? buildInstance(geometry, count, 0, 0, 0);

    if (!target) return { x: width / 2, y: height / 2, scale };

    return cameraForRect(expandedRectOf(geometry, count, target), width, height, scale);
};

const INITIAL_CAMERA = homeFor(1280, 720, 0.76, 1);

interface Props {
    np: SparkleNpViewCtx;
    onBack: () => void;
}

interface CameraAnimation {
    kind: "spring" | "coast";
    raf: number;
    last: number;
}

export function LatticeWall({ np, onBack }: Props) {
    const prefs = useFoliaPrefs();
    const fieldRef = useRef<HTMLDivElement>(null);
    const worldRef = useRef<HTMLDivElement>(null);
    const progressRef = useRef<HTMLSpanElement>(null);
    const cameraRef = useRef<CameraPosition>(INITIAL_CAMERA);
    const velocityRef = useRef<CameraVelocity>({ x: 0, y: 0 });
    const animRef = useRef<CameraAnimation | null>(null);
    const sizeRef = useRef({ width: 0, height: 0 });
    const homeRef = useRef(cameraRef.current);
    const [wall, setWall] = useState<WallState>(() => initialWall(np));
    const wallRef = useRef(wall);
    const pendingClickRef = useRef<{ instance: WallInstance; queueIndex: number } | null>(null);
    const dragRef = useRef<{
        id: number;
        x: number;
        y: number;
        lastX: number;
        lastY: number;
        lastT: number;
        vx: number;
        vy: number;
    } | null>(null);
    const movedRef = useRef(false);
    const seekRef = useRef(false);
    const hideTimer = useRef(0);
    const hoverRef = useRef(false);
    const [size, setSize] = useState({ width: 0, height: 0 });
    const [camera, setCamera] = useState(() => cameraRef.current);
    const [paused, setPaused] = useState(() => np.paused());
    const [time, setTime] = useState(() => np.time());
    const [duration, setDuration] = useState(() => np.duration());
    const [lyric, setLyric] = useState(() => lyricAt(np));
    const [revealed, setRevealed] = useState(true);

    const commitWall = useCallback((next: WallState) => {
        wallRef.current = next;
        setWall(next);
    }, []);

    const paintCamera = useCallback((next: CameraPosition, syncState = true) => {
        cameraRef.current = next;

        if (worldRef.current) worldRef.current.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
        if (syncState) setCamera(next);
    }, []);

    const stopCameraAnim = useCallback(() => {
        if (!animRef.current) return;
        cancelAnimationFrame(animRef.current.raf);
        animRef.current = null;
    }, []);

    /** 非线性弹簧：从当前实际位置/速度出发滑到目标（欠阻尼，轻微过冲后收正）。 */
    const startSpring = useCallback((target: CameraPosition) => {
        stopCameraAnim();
        const current = cameraRef.current;
        const velocity = velocityRef.current;
        const settled =
            Math.abs(current.x - target.x) <= 0.01 &&
            Math.abs(current.y - target.y) <= 0.01 &&
            Math.abs(current.scale - target.scale) <= 0.0001 &&
            Math.abs(velocity.x) <= 1 &&
            Math.abs(velocity.y) <= 1;

        if (reduceMotion() || settled) {
            velocityRef.current = { x: 0, y: 0 };
            paintCamera(target);

            return;
        }

        const token: CameraAnimation = { kind: "spring", raf: 0, last: 0 };

        animRef.current = token;

        const tick = (now: number) => {
            if (animRef.current !== token) return;

            if (!token.last) {
                token.last = now;
                token.raf = requestAnimationFrame(tick);

                return;
            }

            const dt = Math.max(0, (now - token.last) / 1000);

            token.last = now;
            const step = springCameraStep(cameraRef.current, velocityRef.current, target, dt);

            velocityRef.current = step.velocity;
            paintCamera(step.camera);

            if (step.done) {
                animRef.current = null;
                velocityRef.current = { x: 0, y: 0 };
                paintCamera(target);

                return;
            }

            token.raf = requestAnimationFrame(tick);
        };

        token.raf = requestAnimationFrame(tick);
    }, [paintCamera, stopCameraAnim]);

    /** 拖拽松手后的自由惯性滑动（指数摩擦，速度低于阈值收住）。 */
    const startCoast = useCallback(() => {
        stopCameraAnim();
        const velocity = velocityRef.current;

        if (reduceMotion() || Math.hypot(velocity.x, velocity.y) <= COAST_STOP_SPEED) {
            velocityRef.current = { x: 0, y: 0 };
            paintCamera(cameraRef.current);

            return;
        }

        const token: CameraAnimation = { kind: "coast", raf: 0, last: 0 };

        animRef.current = token;

        const tick = (now: number) => {
            if (animRef.current !== token) return;

            if (!token.last) {
                token.last = now;
                token.raf = requestAnimationFrame(tick);

                return;
            }

            const dt = Math.max(0, (now - token.last) / 1000);

            token.last = now;
            const step = coastCameraStep(cameraRef.current, velocityRef.current, dt);

            velocityRef.current = step.velocity;
            paintCamera(step.camera);

            if (step.done) {
                animRef.current = null;

                return;
            }

            token.raf = requestAnimationFrame(tick);
        };

        token.raf = requestAnimationFrame(tick);
    }, [paintCamera, stopCameraAnim]);

    const targetCamera = useCallback((state: WallState, width: number, height: number, scale: number): CameraPosition => {
        const total = state.songs.length;

        if (!state.expanded || total <= 0) return { x: width / 2, y: height / 2, scale };

        const geometry = getLatticeGeometry(total);

        return cameraForRect(expandedRectOf(geometry, total, state.expanded), width, height, scale);
    }, []);

    // 量容器：几何/缩放/相机落点都按它算；拖拽与动画中只改 transform，不重建海报列表。
    useEffect(() => {
        const el = fieldRef.current;

        if (!el) return;

        const measure = () => {
            const rect = el.getBoundingClientRect();
            const scale = scaleFor(rect.width);
            const home = targetCamera(wallRef.current, rect.width, rect.height, scale);

            sizeRef.current = { width: rect.width, height: rect.height };
            homeRef.current = home;
            stopCameraAnim();
            velocityRef.current = { x: 0, y: 0 };
            setSize({ width: rect.width, height: rect.height });
            paintCamera(home);
        };

        measure();

        const observer = new ResizeObserver(measure);

        observer.observe(el);

        return () => observer.disconnect();
    }, [paintCamera, stopCameraAnim, targetCamera]);

    useEffect(() => () => stopCameraAnim(), [stopCameraAnim]);

    // 宿主态同步（曲 / 队列 / 进度）
    useEffect(() => {
        const sync = () => {
            setPaused(np.paused());
            setTime(np.time());
            setDuration(np.duration());
            setLyric(lyricAt(np));

            const fresh = songsFor(np);
            const prev = wallRef.current;

            if (!fresh.length) {
                if (prev.songs.length) {
                    pendingClickRef.current = null;
                    commitWall({ songs: [], activeIndex: 0, expanded: null });
                }

                return;
            }

            const aligned = alignSongs(prev.songs, fresh);

            if (aligned >= 0) {
                if (aligned === prev.activeIndex) return;

                const total = prev.songs.length;
                const geometry = getLatticeGeometry(total);
                const pending = pendingClickRef.current;

                pendingClickRef.current = null;

                let expanded: WallInstance | null = null;

                if (pending && pending.queueIndex === aligned) expanded = pending.instance;

                if (!expanded) {
                    let focusX = 0;
                    let focusY = 0;

                    if (prev.expanded) {
                        const rect = expandedRectOf(geometry, total, prev.expanded);

                        focusX = rect.x + rect.width / 2;
                        focusY = rect.y + rect.height / 2;
                    } else {
                        const width = sizeRef.current.width || 1280;
                        const height = sizeRef.current.height || 720;
                        const cam = cameraRef.current;

                        focusX = (width / 2 - cam.x) / cam.scale;
                        focusY = (height / 2 - cam.y) / cam.scale;
                    }

                    expanded = nearestInstanceForSong(geometry, total, aligned, focusX, focusY);
                }

                commitWall({ songs: prev.songs, activeIndex: aligned, expanded: expanded ?? prev.expanded });

                return;
            }

            // 队列被整体换掉 / 重排 / 长度变化：重新铺墙，回到当前曲（下标 0）那张。
            pendingClickRef.current = null;
            const geometry = getLatticeGeometry(fresh.length);
            const expanded = buildInstance(geometry, fresh.length, 0, 0, 0);

            commitWall({ songs: fresh, activeIndex: 0, expanded });
        };

        sync();

        return np.onNotify(sync);
    }, [np, commitWall]);

    // 卡片展开时逐帧走歌词与进度（宿主 notify 只有 4Hz）
    useEffect(() => {
        let raf = 0;

        const tick = () => {
            setTime(np.time());
            setDuration(prev => {
                const next = np.duration();

                return prev === next ? prev : next;
            });
            setLyric(prev => {
                const next = lyricAt(np);

                return prev.text === next.text && prev.index === next.index && prev.total === next.total ? prev : next;
            });
            raf = requestAnimationFrame(tick);
        };

        raf = requestAnimationFrame(tick);

        return () => cancelAnimationFrame(raf);
    }, [np]);

    const songs = wall.songs;
    const geometry: WorldGeometry = useMemo(() => getLatticeGeometry(songs.length), [songs.length]);
    const expanded = wall.expanded;

    const reflow = useMemo(
        () => (expanded ? layoutExpandedBlock(geometry, songs.length, expanded) : new Map<string, WorldRect>()),
        [expanded, geometry, songs.length],
    );

    // 切歌 / 点海报 / 展开卡换位置：相机用非线性弹簧滑到新卡中心；速度沿用上一段（惯性连续）。
    useEffect(() => {
        if (!expanded || size.width <= 0 || size.height <= 0) return;

        const rect = reflow.get(expanded.instanceId) ?? expanded;
        const target = cameraForRect(rect, size.width, size.height, scaleFor(size.width));

        homeRef.current = target;
        startSpring(target);
    }, [expanded, reflow, size.height, size.width, startSpring]);

    const posters = useMemo(() => {
        const total = songs.length;

        if (!total) return [];

        const width = size.width || 1280;
        const height = size.height || 720;
        const bounds = {
            left: -camera.x / camera.scale,
            top: -camera.y / camera.scale,
            right: (-camera.x + width) / camera.scale,
            bottom: (-camera.y + height) / camera.scale,
        };
        const list = layoutLattice(geometry, total, bounds, CELL * 2);

        // 目标展开卡所在整块先常驻：相机还在路上时它的让位动画就已经在跑，不会等进场才突然展开。
        if (expanded) {
            const seen = new Set(list.map(poster => poster.instanceId));
            const block = getInstanceBlock(geometry, expanded);

            for (let slotIndex = 0; slotIndex < SLOTS_PER_BLOCK; slotIndex++) {
                const instance = buildInstance(geometry, total, block.column, block.row, slotIndex);

                if (!instance || seen.has(instance.instanceId)) continue;
                seen.add(instance.instanceId);
                list.push(instance);
            }
        }

        return list;
    }, [camera, expanded, geometry, size.height, size.width, songs.length]);

    // 卡片控制条：静止 2.6 秒收进阴影，指针一动再出现（Folia 的 chrome disclosure）
    const reveal = useCallback(() => {
        setRevealed(true);
        window.clearTimeout(hideTimer.current);
        hideTimer.current = window.setTimeout(() => {
            // 指针还停在卡片上时不收（Folia 的 chrome disclosure：悬停保持可见）。
            if (!hoverRef.current) setRevealed(false);
        }, 2600);
    }, []);

    useEffect(() => {
        reveal();

        return () => window.clearTimeout(hideTimer.current);
    }, [reveal]);

    // 键盘：Esc / Ctrl+B 回舞台；Space 播放暂停
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.defaultPrevented || isTyping(event.target)) return;
            if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "b") {
                event.preventDefault();
                onBack();

                return;
            }

            if (event.ctrlKey || event.metaKey || event.altKey) return;

            if (event.key === "Escape") {
                event.preventDefault();
                onBack();

                return;
            }

            if (event.code === "Space") {
                event.preventDefault();
                np.toggle();
            }
        };

        window.addEventListener("keydown", onKey);

        return () => window.removeEventListener("keydown", onKey);
    }, [np, onBack]);

    const playPoster = (targetIndex: number, instance: WallInstance) => {
        reveal();

        const current = wallRef.current;
        const total = current.songs.length;

        if (total <= 0) return;

        if (targetIndex === current.activeIndex) {
            commitWall({ ...current, expanded: instance });

            return;
        }

        // 宿主语义是「相对当前曲的播放顺序偏移」，墙上存的是稳定的下标——点第几张算差值。
        const queueIndex = (targetIndex - current.activeIndex + total) % total;
        const pending = { instance, queueIndex: targetIndex };

        pendingClickRef.current = pending;
        np.jumpTo(queueIndex);

        if (pendingClickRef.current === pending) pendingClickRef.current = null;
    };

    const seekFromPointer = (clientX: number) => {
        const el = progressRef.current;
        const total = duration || np.duration();

        if (!el || total <= 0) return;
        const rect = el.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));

        np.seek(ratio * total, { immediate: true });
        setTime(ratio * total);
    };

    // 墙面拖拽：**不**在 pointerdown 里 setPointerCapture —— 捕获会把随后的 click 重定向到
    // 墙面，海报的点击就再也到不了（点封面跳歌失效就是这么来的）。
    const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;

        stopCameraAnim();
        velocityRef.current = { x: 0, y: 0 };
        const now = performance.now();

        dragRef.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            lastX: event.clientX,
            lastY: event.clientY,
            lastT: now,
            vx: 0,
            vy: 0,
        };
        movedRef.current = false;
        reveal();
    };

    const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
        reveal();

        const drag = dragRef.current;

        if (!drag || drag.id !== event.pointerId) return;

        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;

        if (!movedRef.current && Math.abs(dx) + Math.abs(dy) < 6) return;

        const now = performance.now();
        const dt = Math.max(1, now - drag.lastT);
        // 指数平滑瞬时速度：松手时拿到的是最近的甩动方向/速度，不被偶发一帧带偏。
        const instantX = ((event.clientX - drag.lastX) / dt) * 1000;
        const instantY = ((event.clientY - drag.lastY) / dt) * 1000;

        drag.vx = drag.vx * 0.55 + instantX * 0.45;
        drag.vy = drag.vy * 0.55 + instantY * 0.45;
        drag.x = event.clientX;
        drag.y = event.clientY;
        drag.lastX = event.clientX;
        drag.lastY = event.clientY;
        drag.lastT = now;
        movedRef.current = true;
        const start = cameraRef.current;

        paintCamera({ ...start, x: start.x + dx, y: start.y + dy }, false);
    };

    const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
        if (dragRef.current?.id !== event.pointerId) return;

        const drag = dragRef.current;

        dragRef.current = null;

        if (!movedRef.current) return;

        const cancelled = event.type === "pointercancel" || event.type === "pointerleave";

        if (!cancelled && Math.hypot(drag.vx, drag.vy) > COAST_STOP_SPEED) {
            velocityRef.current = { x: drag.vx, y: drag.vy };
            startCoast();
        } else {
            velocityRef.current = { x: 0, y: 0 };
            paintCamera(cameraRef.current);
        }
    };

    const song = songs[wall.activeIndex] ?? np.current();
    const cover = coverFor(song);
    const pct = duration > 0 ? Math.min(1, time / duration) : 0;
    const lyricPct = lyric.total > 1 && lyric.index >= 0
        ? Math.min(1, (lyric.index + 1) / lyric.total)
        : 0;

    return (
        <div className={`fvr-lat${prefs.vignette ? " fvr-lat--vignette" : ""}${expanded ? " fvr-lat--expanded" : ""}`} aria-label="Folia Lattice 队列海报墙">
            <button type="button" className="fvr-lat-back" onClick={onBack} title="返回舞台（Ctrl+B）" aria-label="返回舞台">
                <ChevronLeft size={18} />
            </button>

            <div
                className="fvr-lat-field"
                ref={fieldRef}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onPointerLeave={onPointerUp}
            >
                <div
                    className="fvr-lat-world"
                    ref={worldRef}
                    style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` }}
                >
                    {posters.map((poster: WallInstance) => {
                        const isExpanded = poster.instanceId === expanded?.instanceId;
                        const isNow = poster.queueIndex === wall.activeIndex;
                        const rect = reflow.get(poster.instanceId) ?? poster;
                        const item = songs[poster.queueIndex];
                        const art = item ? coverFor(item) : "";
                        const offset = songs.length ? (poster.queueIndex - wall.activeIndex + songs.length) % songs.length : 0;

                        return (
                            <button
                                key={poster.instanceId}
                                type="button"
                                className={`fvr-lat-poster${isExpanded ? " is-expanded" : ""}${isNow ? " is-now" : ""}`}
                                style={{
                                    left: `${rect.x}px`,
                                    top: `${rect.y}px`,
                                    width: `${rect.width}px`,
                                    height: `${rect.height}px`,
                                    backgroundImage: art ? `url("${art}")` : undefined,
                                }}
                                onClick={(event) => {
                                    if (movedRef.current) return;
                                    if ((event.target as HTMLElement).closest(".fvr-lat-chrome, .fvr-lat-back, .fvr-lat-action")) return;
                                    if (isExpanded) {
                                        np.toggle();

                                        return;
                                    }
                                    if (item) playPoster(poster.queueIndex, poster);
                                }}
                                onPointerEnter={() => {
                                    if (isExpanded) hoverRef.current = true;
                                    reveal();
                                }}
                                onPointerLeave={() => {
                                    if (isExpanded) hoverRef.current = false;
                                    reveal();
                                }}
                                title={item ? `${item.name} · ${artistOf(item)}` : ""}
                            >
                                <span className="fvr-lat-shade" aria-hidden="true" />
                                <span className="fvr-lat-badge">
                                    {isNow ? "正在播放 · " : ""}
                                    {String(offset + 1).padStart(2, "0")}
                                </span>

                                {item && (
                                    <span className="fvr-lat-copy">
                                        <strong>{item.name}</strong>
                                        <small>{artistOf(item)}</small>
                                    </span>
                                )}

                                {isExpanded && item && (
                                    <>
                                        <span className="fvr-lat-lyrics" aria-live="polite">
                                            {lyricPct > 0 && (
                                                <span className="fvr-lat-lyric-progress" aria-hidden="true">
                                                    <i style={{ width: `${lyricPct * 100}%` }} />
                                                </span>
                                            )}
                                            <p>{lyric.text || "…"}</p>
                                        </span>

                                        <span className={`fvr-lat-chrome${revealed ? " is-revealed" : ""}`}>
                                            <span className="fvr-lat-transport">
                                                <button
                                                    type="button"
                                                    className="fvr-lat-play"
                                                    onClick={(event) => { event.stopPropagation(); np.toggle(); }}
                                                    title={paused ? "播放" : "暂停"}
                                                    aria-label={paused ? "播放" : "暂停"}
                                                >
                                                    {paused ? <Play size={18} fill="currentColor" /> : <Pause size={18} fill="currentColor" />}
                                                </button>
                                                <span className="fvr-lat-time">{fmt(time)}</span>
                                                <span
                                                    className="fvr-lat-progress"
                                                    ref={progressRef}
                                                    role="slider"
                                                    tabIndex={0}
                                                    aria-label="播放进度"
                                                    aria-valuemin={0}
                                                    aria-valuemax={Math.round(duration)}
                                                    aria-valuenow={Math.round(time)}
                                                    onClick={(event) => { event.stopPropagation(); seekFromPointer(event.clientX); }}
                                                    onPointerDown={(event) => {
                                                        event.stopPropagation();
                                                        seekRef.current = true;
                                                        event.currentTarget.setPointerCapture(event.pointerId);
                                                        seekFromPointer(event.clientX);
                                                    }}
                                                    onPointerMove={(event) => {
                                                        if (seekRef.current) seekFromPointer(event.clientX);
                                                    }}
                                                    onPointerUp={(event) => { event.stopPropagation(); seekRef.current = false; }}
                                                    onPointerCancel={() => { seekRef.current = false; }}
                                                >
                                                    <i style={{ width: `${pct * 100}%` }} />
                                                </span>
                                                <span className="fvr-lat-time">{fmt(duration)}</span>
                                                <button
                                                    type="button"
                                                    className="fvr-lat-open"
                                                    onClick={(event) => { event.stopPropagation(); onBack(); }}
                                                    title="打开歌词动效（舞台）"
                                                    aria-label="打开歌词动效"
                                                >
                                                    <ArrowUpRight size={18} />
                                                </button>
                                            </span>
                                        </span>
                                    </>
                                )}
                            </button>
                        );
                    })}
                </div>

                {songs.length === 0 && (
                    <div className="fvr-lat-empty">
                        <strong>队列是空的</strong>
                        <span>从歌单 / 搜索里放一首歌，队列就会铺在这里。</span>
                    </div>
                )}
            </div>

            <div className="fvr-lat-actions">
                <button
                    type="button"
                    className="fvr-lat-action"
                    onClick={() => startSpring(homeRef.current)}
                    title="定位正在播放"
                    aria-label="定位正在播放"
                >
                    <LocateFixed size={17} />
                </button>
                <button
                    type="button"
                    className="fvr-lat-action"
                    onClick={() => {
                        np.collapse();
                        location.hash = "#/settings";
                    }}
                    title="播放页设置"
                    aria-label="播放页设置"
                >
                    <Settings2 size={17} />
                </button>
            </div>
        </div>
    );
}
