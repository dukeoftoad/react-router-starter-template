"use client";

/**
 * TV & Web Pro video player.
 *
 * - Streams via /api/stream/{token} (RFC 7233 HTTP Range → 206 chunks, seekable)
 * - Precise currentTime seeking (±10s / ±30s / click-bar) without keyframe snap-back
 * - Web Audio API GainNode + DynamicsCompressor for 100%–300% Audio Boost on quiet rips
 * - D-pad & keyboard: left/right = ±10s, up/down = volume/controls, OK = play/pause
 * - Back (461/Escape/Backspace) = close overlay or exit to details
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Focusable } from "@/components/tv/SpatialNav";
import { getResume, saveResume, clearResume } from "@/lib/resume";
import { formatClock, humanBytes } from "@/lib/format";
import { getLanCacheUrl, probeLanCache, resolveStreamSrc } from "@/lib/lanCache";
import { apiFetch } from "@/lib/userConfigClient";
import type { MediaSource } from "@/lib/types";

const HIDE_AFTER_MS = 4500;
const GAIN_STEPS = [0, 0.5, 1, 1.5, 2, 2.5, 3];
const SPEED_STEPS = [0.75, 1, 1.25, 1.5, 2];
/**
 * Server responses stall-watchdog their upstream and auto-resume, but the
 * browser itself can still sit on a dead connection for a long time before it
 * fires an error. If we are "playing" with an empty buffer and zero progress
 * for this long, force a stream reconnect (a fresh element + src, resumed at
 * the current position) instead of buffering forever.
 */
const STALL_RECONNECT_MS = 12_000;
const STALL_CHECK_MS = 2_000;
/** Auto-reconnect budget for stalls / premature ends / network errors. */
const MAX_AUTO_RETRIES = 8;

type AudioTrackLike = {
  label?: string;
  language?: string;
  enabled: boolean;
};

type AudioTrackListLike = EventTarget & {
  length: number;
  [index: number]: AudioTrackLike;
};

type VideoWithAudioTracks = HTMLVideoElement & {
  audioTracks?: AudioTrackListLike;
};

interface AudioTrackOption {
  index: number;
  label: string;
  language: string;
  enabled: boolean;
}

interface AudioChain {
  ctx: AudioContext;
  gain: GainNode;
  el: HTMLVideoElement;
}

/** Shape of /api/stream/{token}/tracks — server-parsed container metadata. */
type ServerTrackMeta = {
  index: number;
  language: string;
  languageIetf?: string;
  name?: string;
  codec?: string;
};

const MP4_CODEC_NAMES: Record<string, string> = {
  mp4a: "AAC",
  "ac-3": "AC-3",
  "ec-3": "EAC-3",
  Opus: "Opus",
  alac: "ALAC",
  fLaC: "FLAC",
  samr: "AMR",
  sawb: "AMR-WB",
};

function formatCodecName(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (MP4_CODEC_NAMES[value]) return MP4_CODEC_NAMES[value];
  if (value.startsWith("A_")) return value.slice(1).toUpperCase(); // MKV A_AAC → AAC
  return value.toUpperCase();
}

/** Human label for a server-parsed audio track (language · name · codec). */
function serverTrackLabel(t: ServerTrackMeta): string {
  const lang = languageLabel(t.languageIetf || t.language || "");
  const name = (t.name ?? "").trim();
  const codec = formatCodecName(t.codec ?? "");
  const parts: string[] = [];
  if (lang) parts.push(lang);
  if (name && !parts.some((p) => p.toLowerCase() === name.toLowerCase())) parts.push(name);
  if (codec) parts.push(codec);
  return parts.length ? parts.join(" · ") : `Audio track ${t.index + 1}`;
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: "English", eng: "English",
  hi: "Hindi", hin: "Hindi",
  te: "Telugu", tel: "Telugu",
  ta: "Tamil", tam: "Tamil",
  ml: "Malayalam", mal: "Malayalam",
  kn: "Kannada", kan: "Kannada",
  bn: "Bengali", ben: "Bengali",
  mr: "Marathi", mar: "Marathi",
  ur: "Urdu", urd: "Urdu",
  pa: "Punjabi", pan: "Punjabi",
  ar: "Arabic", ara: "Arabic",
  fr: "French", fra: "French", fre: "French",
  de: "German", deu: "German", ger: "German",
  es: "Spanish", spa: "Spanish",
  it: "Italian", ita: "Italian",
  ja: "Japanese", jpn: "Japanese",
  ko: "Korean", kor: "Korean",
  zh: "Chinese", zho: "Chinese", chi: "Chinese",
  ru: "Russian", rus: "Russian",
  pt: "Portuguese", por: "Portuguese",
};

function languageLabel(code: string): string {
  const value = code.trim();
  if (!value) return "";
  const normalized = value.toLowerCase().replace(/_/g, "-");
  const base = normalized.split("-")[0];
  const known = LANGUAGE_NAMES[normalized] ?? LANGUAGE_NAMES[base];
  if (known) return known;

  try {
    if (typeof Intl.DisplayNames === "function") {
      return new Intl.DisplayNames(["en"], { type: "language" }).of(normalized) ?? value;
    }
  } catch {
    // Older TV browsers may not implement Intl.DisplayNames.
  }
  return value;
}

function readAudioTracks(video: HTMLVideoElement): AudioTrackOption[] {
  const tracks = (video as VideoWithAudioTracks).audioTracks;
  if (!tracks || typeof tracks.length !== "number" || tracks.length <= 0) return [];

  return Array.from({ length: tracks.length }, (_, index) => {
    const track = tracks[index];
    const rawLanguage = (track.language ?? "").trim();
    const friendlyLanguage = languageLabel(rawLanguage);
    const rawLabel = (track.label ?? "").trim();
    const labelIsLanguage =
      rawLabel.toLowerCase() === rawLanguage.toLowerCase() ||
      rawLabel.toLowerCase() === friendlyLanguage.toLowerCase();
    const label =
      friendlyLanguage && rawLabel && !labelIsLanguage &&
      !rawLabel.toLowerCase().includes(friendlyLanguage.toLowerCase())
        ? `${friendlyLanguage} · ${rawLabel}`
        : rawLabel || friendlyLanguage || `Audio track ${index + 1}`;

    return {
      index,
      label,
      language: rawLanguage,
      enabled: Boolean(track.enabled),
    };
  });
}

function formatWallTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function Player({
  movieId,
  title,
  poster,
  backdrop,
  initialToken,
}: {
  movieId: number;
  title: string;
  poster?: string | null;
  backdrop?: string | null;
  initialToken: string;
}) {
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const osdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioChainRef = useRef<AudioChain | null>(null);

  const [token, setToken] = useState(initialToken);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [buffering, setBuffering] = useState(true);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sources, setSources] = useState<MediaSource[] | null>(null);
  const [sourcesNote, setSourcesNote] = useState<string | null>(null);
  const [selectingSource, setSelectingSource] = useState(false);
  const [selectSourceError, setSelectSourceError] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [audioOpen, setAudioOpen] = useState(false);
  const [audioTracks, setAudioTracks] = useState<AudioTrackOption[]>([]);
  const [serverTracks, setServerTracks] = useState<ServerTrackMeta[] | null>(null);
  // Server-assisted audio selection for browsers without the WebKit
  // audioTracks API: reload the stream with ?audio=<index>.
  const [audioOverride, setAudioOverride] = useState<number | null>(null);
  const resumeAfterSwitchRef = useRef<{ time: number; paused: boolean } | null>(null);
  const [retrySelection, setRetrySelection] = useState<MediaSource | null>(null);
  const [playbackAttempt, setPlaybackAttempt] = useState(0);
  const [streamSrc, setStreamSrc] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [gain, setGain] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("nebula-audio-gain"));
      return Number.isFinite(saved) && saved >= 0 && saved <= 3 ? saved : 1;
    } catch {
      return 1;
    }
  });
  const [osd, setOsd] = useState<string | null>(null);
  const retryPositionRef = useRef<number | null>(null);
  const autoRetriesRef = useRef(0);
  const stallSinceRef = useRef<number | null>(null);

  const showOsd = useCallback((message: string) => {
    setOsd(message);
    if (osdTimer.current) clearTimeout(osdTimer.current);
    osdTimer.current = setTimeout(() => setOsd(null), 1300);
  }, []);

  /** Force a full stream reconnect, resuming at the current position.
   * Backoff before re-keying: the stream route occasionally lands on an
   * isolate Cloudflare is about to recycle (1101/1102/503) — retrying
   * instantly just dies on the same poisoned instance, while a short,
   * growing delay lets workerd rotate it and the next attempt gets real
   * bytes (observed: 4×500 → 206 within ~40s). */
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectStream = useCallback(
    (position: number, reason: string) => {
      retryPositionRef.current = Math.max(0, position);
      autoRetriesRef.current += 1;
      setError(null);
      setEnded(false);
      setBuffering(true);
      showOsd(reason);
      const attempt = autoRetriesRef.current;
      if (reconnectTimerRef.current != null) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        setPlaybackAttempt((prev) => prev + 1);
      }, Math.min(9000, 800 + 1200 * attempt));
    },
    [showOsd]
  );

  // Never re-key the video after unmount.
  useEffect(() => () => {
    if (reconnectTimerRef.current != null) clearTimeout(reconnectTimerRef.current);
  }, []);

  const markProgress = useCallback(() => {
    stallSinceRef.current = null;
  }, []);

  /**
   * Stall watchdog: a paused-on-buffer "playing" element with no buffered
   * data ahead and no progress for STALL_RECONNECT_MS is treated as a dead
   * connection (some TV browsers never surface a network error) and the
   * stream is force-reconnected.
   */
  useEffect(() => {
    const iv = setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.ended || error || ended) {
        stallSinceRef.current = null;
        return;
      }
      let ahead = 0;
      try {
        ahead =
          v.buffered.length > 0
            ? v.buffered.end(v.buffered.length - 1) - v.currentTime
            : 0;
      } catch {
        ahead = 0;
      }
      const stalled = v.readyState <= 2 && ahead < 0.2;
      if (!stalled) {
        stallSinceRef.current = null;
        return;
      }
      if (stallSinceRef.current == null) {
        stallSinceRef.current = Date.now();
        return;
      }
      if (Date.now() - stallSinceRef.current >= STALL_RECONNECT_MS) {
        stallSinceRef.current = null;
        if (autoRetriesRef.current < MAX_AUTO_RETRIES) {
          reconnectStream(v.currentTime, "Reconnecting stream…");
        }
      }
    }, STALL_CHECK_MS);
    return () => clearInterval(iv);
  }, [error, ended, reconnectStream]);

  /* ---------- Web Audio API Volume + Boost (100%–300%) ---------- */
  const applyGain = useCallback((nextGain: number, videoEl?: HTMLVideoElement | null) => {
    const v = videoEl ?? videoRef.current;
    const clamped = Math.max(0, Math.min(3, nextGain));
    if (v) {
      // Imperative DOM: v is a media element from a ref or an event target, never
      // render state — the compiler just cannot prove that for the merged param.
      // eslint-disable-next-line react-hooks/immutability
      v.muted = clamped === 0;
      v.volume = clamped <= 1 ? clamped : 1;
    }
    try {
      localStorage.setItem("nebula-audio-gain", String(clamped));
    } catch {
      // Ignore storage failures.
    }

    if (!v) return;

    // Only build Web Audio pipeline when boosting > 100% or if already attached.
    if (clamped > 1 || audioChainRef.current?.el === v) {
      try {
        if (!audioChainRef.current || audioChainRef.current.el !== v) {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!AudioCtx) return;
          const ctx = new AudioCtx();
          const source = ctx.createMediaElementSource(v);
          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.value = -16;
          compressor.knee.value = 18;
          compressor.ratio.value = 4;
          compressor.attack.value = 0.005;
          compressor.release.value = 0.15;
          const gainNode = ctx.createGain();
          source.connect(compressor);
          compressor.connect(gainNode);
          gainNode.connect(ctx.destination);
          audioChainRef.current = { ctx, gain: gainNode, el: v };
        }
        const chain = audioChainRef.current;
        if (chain.ctx.state === "suspended") void chain.ctx.resume();
        chain.gain.gain.value = clamped;
      } catch {
        // Fallback to native element volume if Web Audio is restricted.
      }
    }
  }, []);

  useEffect(() => {
    applyGain(gain);
  }, [gain, token, playbackAttempt, applyGain]);

  /* Wall-clock ticker for the "ends at" ETA — state-driven so the render
   * never calls Date.now() directly (keeps render pure). */
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    const kick = setTimeout(() => setNowMs(Date.now()), 0);
    return () => {
      clearInterval(timer);
      clearTimeout(kick);
    };
  }, []);

  /* ---------- unified audio-track model ----------
   * WebKit (LG TV / Safari) exposes video.audioTracks → full switching.
   * Everywhere else the server-parsed metadata lists the languages and the
   * stream route serves a single-audio remux via ?audio=<index>, so the Audio
   * control both shows and SWITCHES tracks on every browser. */
  const browserApiAvailable = audioTracks.length > 0;
  const serverTrackOptions: AudioTrackOption[] = (serverTracks ?? []).map((t) => ({
    index: t.index,
    label: serverTrackLabel(t),
    language: t.languageIetf || t.language || "",
    enabled: audioOverride != null ? t.index === audioOverride : t.index === 0,
  }));
  const trackOptions: AudioTrackOption[] = browserApiAvailable
    ? audioTracks
    : serverTrackOptions;
  const canSwitchTracks = browserApiAvailable || serverTrackOptions.length > 1;
  const showAudioButton = trackOptions.length > 0;
  const activeTrackLabel =
    trackOptions.find((t) => t.enabled)?.label ?? trackOptions[0]?.label ?? "";

  /* Resolve the stream URL through the LAN cache when this device has one
   * configured and reachable; falls back to the direct server otherwise.
   * Re-probes (forced) on playback retries so a cache that went down stops
   * being used. */
  useEffect(() => {
    let cancelled = false;
    const cacheUrl = getLanCacheUrl();
    // Server-side single-audio remux for browsers without native switching.
    const audioSuffix =
      !browserApiAvailable && audioOverride != null ? `?audio=${audioOverride}` : "";
    if (!cacheUrl) {
      // Deferred one tick: no synchronous setState inside the effect.
      const timer = setTimeout(
        () => setStreamSrc(`/api/stream/${encodeURIComponent(token)}${audioSuffix}`),
        0
      );
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
    void probeLanCache(cacheUrl, playbackAttempt > 0).then((ok) => {
      if (!cancelled) setStreamSrc(resolveStreamSrc(token, cacheUrl, ok) + audioSuffix);
    });
    return () => {
      cancelled = true;
    };
  }, [token, playbackAttempt, audioOverride, browserApiAvailable]);

  /* Re-load position/paused state after an audio-track switch reloads src. */
  useEffect(() => {
    const v = videoRef.current;
    const resume = resumeAfterSwitchRef.current;
    if (!v || !resume || !streamSrc) return;
    resumeAfterSwitchRef.current = null;
    const onLoaded = () => {
      try {
        if (Number.isFinite(resume.time) && resume.time > 0) v.currentTime = resume.time;
      } catch {
        /* the range may not be seekable yet — keep playing from the start */
      }
      if (!resume.paused) void v.play().catch(() => undefined);
    };
    if (v.readyState >= 1) onLoaded();
    else v.addEventListener("loadedmetadata", onLoaded, { once: true });
    return () => v.removeEventListener("loadedmetadata", onLoaded);
  }, [streamSrc]);

  /* A new source starts clean: drop any audio override from the previous one. */
  useEffect(() => {
    const t = setTimeout(() => setAudioOverride(null), 0);
    return () => clearTimeout(t);
  }, [token]);

  useEffect(() => {
    return () => {
      if (osdTimer.current) clearTimeout(osdTimer.current);
      if (audioChainRef.current) {
        void audioChainRef.current.ctx.close().catch(() => undefined);
        audioChainRef.current = null;
      }
    };
  }, []);

  /* ---------- controls auto-hide ---------- */
  const sourcesOpenRef = useRef(false);
  useEffect(() => {
    sourcesOpenRef.current = sourcesOpen || audioOpen;
  }, [sourcesOpen, audioOpen]);

  /* ---------- embedded audio tracks ---------- */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    setAudioTracks([]);
    const refresh = () => setAudioTracks(readAudioTracks(video));
    const tracks = (video as VideoWithAudioTracks).audioTracks;

    refresh();
    video.addEventListener("loadedmetadata", refresh);
    video.addEventListener("canplay", refresh);
    tracks?.addEventListener("addtrack", refresh);
    tracks?.addEventListener("removetrack", refresh);
    tracks?.addEventListener("change", refresh);

    return () => {
      video.removeEventListener("loadedmetadata", refresh);
      video.removeEventListener("canplay", refresh);
      tracks?.removeEventListener("addtrack", refresh);
      tracks?.removeEventListener("removetrack", refresh);
      tracks?.removeEventListener("change", refresh);
    };
  }, [token, playbackAttempt]);

  /* ---------- server-parsed audio track metadata (all browsers) ----------
   * The WebKit audioTracks API only exists on LG webOS / Safari, so the
   * stream route also parses the container (MP4 moov / MKV Tracks) and
   * exposes the languages via /api/stream/{token}/tracks. With it the Audio
   * control is visible on every browser; switching stays native where the
   * platform API is available. */
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      // Reset deferred into the timer: no synchronous setState inside effects.
      if (!cancelled) setServerTracks(null);
      apiFetch(`/api/tracks?token=${encodeURIComponent(token)}`, { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { audioTracks?: ServerTrackMeta[] } | null) => {
          if (!cancelled && data && Array.isArray(data.audioTracks)) setServerTracks(data.audioTracks);
        })
        .catch(() => undefined);
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [token, playbackAttempt]);

  const poke = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      const v = videoRef.current;
      if (v && !v.paused && !sourcesOpenRef.current) {
        setControlsVisible(false);
        const active = document.activeElement as HTMLElement | null;
        if (active && active.dataset?.focusId) active.blur();
      }
    }, HIDE_AFTER_MS);
  }, []);

  useEffect(() => {
    hideTimer.current = setTimeout(() => {
      const v = videoRef.current;
      if (v && !v.paused && !sourcesOpenRef.current) setControlsVisible(false);
    }, HIDE_AFTER_MS);
    return () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, []);

  /* ---------- resume ---------- */
  const resume = getResume(movieId);
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (resume && resume.position > 30) {
      const onLoaded = () => {
        v.currentTime = resume.position;
      };
      v.addEventListener("loadedmetadata", onLoaded, { once: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------- progress persistence ---------- */
  useEffect(() => {
    const vAtMount = videoRef.current;
    const iv = setInterval(() => {
      const v = videoRef.current;
      if (!v || !v.duration || v.duration === Infinity) return;
      saveResume({
        movieId,
        title,
        poster: poster ?? resume?.poster ?? null,
        backdrop: backdrop ?? resume?.backdrop ?? null,
        position: v.currentTime,
        duration: v.duration,
        updatedAt: Date.now(),
      });
    }, 5000);
    return () => {
      const v = vAtMount;
      if (v && v.duration && isFinite(v.duration) && v.currentTime > 5) {
        saveResume({
          movieId,
          title,
          poster: poster ?? null,
          backdrop: backdrop ?? null,
          position: v.currentTime,
          duration: v.duration,
          updatedAt: Date.now(),
        });
      }
      clearInterval(iv);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [movieId, title]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      void v.play();
      showOsd("Playing");
    } else {
      v.pause();
      showOsd("Paused");
    }
    poke();
  }, [poke, showOsd]);

  const seek = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      const baseTime = Number.isFinite(v.currentTime) ? v.currentTime : current;
      let target = Math.max(0, baseTime + delta);
      if (Number.isFinite(v.duration) && v.duration > 0) {
        target = Math.min(Math.max(0, v.duration - 0.25), target);
      } else if (v.seekable.length > 0) {
        let found = false;
        for (let i = 0; i < v.seekable.length; i++) {
          const start = v.seekable.start(i);
          const end = v.seekable.end(i);
          if (target >= start - 0.5 && target <= end) {
            target = Math.max(start, Math.min(end - 0.25, target));
            found = true;
            break;
          }
        }
        if (!found) {
          target =
            delta < 0
              ? v.seekable.start(0)
              : Math.max(0, v.seekable.end(v.seekable.length - 1) - 0.25);
        }
      } else {
        setError("Seeking is not available for this stream yet.");
        poke();
        return;
      }

      try {
        // Always use precise currentTime instead of fastSeek (which snaps back to old keyframes).
        v.currentTime = target;
        setCurrent(target);
        setError(null);
        const dir = delta < 0 ? `−${Math.abs(delta)}s` : `+${delta}s`;
        showOsd(`${dir} · ${formatClock(target)}`);
      } catch {
        setError("This stream does not support seeking at the moment.");
      }
      poke();
    },
    [current, poke, showOsd]
  );

  const cycleGain = useCallback(() => {
    const idx = GAIN_STEPS.findIndex((g) => Math.abs(g - gain) < 0.05);
    const next = GAIN_STEPS[(idx + 1) % GAIN_STEPS.length];
    setGain(next);
    showOsd(next === 0 ? "Muted" : `Volume ${Math.round(next * 100)}%`);
    poke();
  }, [gain, poke, showOsd]);

  const cycleSpeed = useCallback(() => {
    const v = videoRef.current;
    const idx = SPEED_STEPS.indexOf(speed);
    const next = SPEED_STEPS[(idx + 1) % SPEED_STEPS.length];
    setSpeed(next);
    if (v) v.playbackRate = next;
    showOsd(`${next}× speed`);
    poke();
  }, [speed, poke, showOsd]);

  const exitPlayer = useCallback(() => {
    router.replace(`/movie/${movieId}`);
  }, [movieId, router]);

  /* ---------- keyboard (player-level, capture) ---------- */
  useEffect(() => {
    function onKeydown(e: KeyboardEvent) {
      const v = videoRef.current;
      if (!v) return;
      const isBack = e.keyCode === 461 || e.keyCode === 10009 || e.key === "Escape";

      if (isBack) {
        e.preventDefault();
        e.stopPropagation();
        if (audioOpen) {
          setAudioOpen(false);
          setControlsVisible(true);
        } else if (sourcesOpen) {
          setSourcesOpen(false);
          setControlsVisible(true);
        } else {
          exitPlayer();
        }
        return;
      }

      if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        const next = gain === 0 ? 1 : 0;
        setGain(next);
        showOsd(next === 0 ? "Muted" : "Volume 100%");
        poke();
        return;
      }

      if ((e.key === "a" || e.key === "A") && showAudioButton) {
        e.preventDefault();
        openAudioTracks();
        return;
      }

      if (e.key === "Enter" || e.key === " ") {
        if (sourcesOpen || audioOpen) return;
        const active = document.activeElement as HTMLElement | null;
        const onControl =
          controlsVisible && active?.dataset?.focusId != null && active !== document.body;
        if (onControl) {
          poke();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (!controlsVisible) {
          poke();
        } else {
          togglePlay();
        }
        return;
      }

      const active = document.activeElement as HTMLElement | null;
      const focusedControl = active?.dataset?.focusId != null && active !== document.body;
      if (e.key === "ArrowLeft") {
        if (!controlsVisible || !focusedControl) {
          e.preventDefault();
          e.stopPropagation();
          seek(-10);
        } else {
          poke();
        }
      } else if (e.key === "ArrowRight") {
        if (!controlsVisible || !focusedControl) {
          e.preventDefault();
          e.stopPropagation();
          seek(10);
        } else {
          poke();
        }
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        if (!controlsVisible && !sourcesOpen && !audioOpen) {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.key === "ArrowUp" ? 0.25 : -0.25;
          const next = Math.max(0, Math.min(3, Math.round((gain + delta) * 100) / 100));
          setGain(next);
          showOsd(next === 0 ? "Muted" : `Volume ${Math.round(next * 100)}%`);
        }
        poke();
      }
    }
    document.addEventListener("keydown", onKeydown, true);
    return () => document.removeEventListener("keydown", onKeydown, true);
  }, [controlsVisible, sourcesOpen, audioOpen, gain, showAudioButton, poke, router, seek, showOsd, togglePlay, openAudioTracks]);

  function retryPlayback() {
    const v = videoRef.current;
    const position = v && Number.isFinite(v.currentTime) ? v.currentTime : current;
    if (v && v.duration && Number.isFinite(v.duration) && position > 5) {
      saveResume({
        movieId,
        title,
        poster: poster ?? null,
        backdrop: backdrop ?? null,
        position,
        duration: v.duration,
        updatedAt: Date.now(),
      });
    }
    retryPositionRef.current = Math.max(0, position);
    autoRetriesRef.current = 0;
    stallSinceRef.current = null;
    setError(null);
    setEnded(false);
    setBuffering(true);
    setControlsVisible(true);
    setPlaybackAttempt((attempt) => attempt + 1);
    poke();
  }

  function openAudioTracks() {
    setControlsVisible(true);
    setAudioOpen(true);
    poke();
  }

  function selectAudioTrack(index: number) {
    setControlsVisible(true);
    const video = videoRef.current as VideoWithAudioTracks | null;
    const tracks = video?.audioTracks;
    if (browserApiAvailable && tracks && index >= 0 && index < tracks.length) {
      // Copy into a plain array first: AudioTrackList objects are live platform
      // collections the lint treats as immutable, and indexed writes on the
      // collection itself are exactly what we want to avoid.
      const list = Array.from(tracks);
      list.forEach((track, i) => {
        track.enabled = i === index;
      });
      setAudioTracks(readAudioTracks(video));
      setAudioOpen(false);
      showOsd(`Audio · ${list[index]?.label || languageLabel(list[index]?.language || "") || `Track ${index + 1}`}`);
      poke();
      return;
    }

    // No platform track API (Chrome / Edge / Firefox): the stream route serves
    // a same-length container rewrite with only the chosen audio track, so we
    // reload the stream with ?audio=<index> and resume where we were.
    const server = serverTracks ?? [];
    if (index < 0 || index >= server.length) return;
    if (index === audioOverride) {
      setAudioOpen(false);
      return;
    }
    const v = videoRef.current;
    resumeAfterSwitchRef.current = v ? { time: v.currentTime, paused: v.paused } : null;
    setAudioOverride(index);
    setAudioOpen(false);
    showOsd(`Audio · ${serverTrackLabel(server[index])}`);
    poke();
  }

  async function openSources() {
    poke();
    if (!sources) {
      // Same silent-retry contract as the detail picker: isolate 5xxs and bot
      // rate-limit silence recover on a second attempt; only after 3 rounds
      // does the user see the note.
      let data: { sources?: MediaSource[]; note?: string } = {};
      let lastOk = false;
      for (let round = 0; round < 3; round += 1) {
        if (round > 0) await new Promise((r) => setTimeout(r, 1200 + 800 * round));
        try {
          const res = await apiFetch(
            `/api/sources?movieId=${movieId}&title=${encodeURIComponent(title)}`,
            { cache: "no-store" }
          );
          lastOk = res.ok;
          data = (await res.json().catch(() => ({}))) as { sources?: MediaSource[]; note?: string };
          const found = Array.isArray(data.sources) ? data.sources.length : 0;
          const retryable = !data.note || /did not return|replied without results|temporarily|Could not|too many|rate/i.test(data.note);
          if (res.ok && found > 0) break;
          if (res.ok && found === 0 && !retryable) break;
        } catch {
          lastOk = false;
        }
      }
      setSources(lastOk ? (data.sources ?? []) : []);
      setSourcesNote(lastOk ? (data.note ?? null) : (data.note ?? "Could not load sources"));
    }
    setSourcesOpen(true);
    setControlsVisible(true);
  }

  async function switchSource(s: MediaSource) {
    const v = videoRef.current;
    const pos = v?.currentTime ?? 0;
    const wasPlaying = v ? !v.paused : true;
    setSelectSourceError(null);
    setRetrySelection(s.kind === "bot-result" ? s : null);
    let playable = s;
    if (s.kind === "bot-result") {
      setSelectingSource(true);
      try {
        // Round loop: pending continuations give slow bots minutes of wall
        // time across several short server requests (each server attempt is
        // capped well under the platform's ~60s ceiling); bare 5xx responses
        // (no JSON body) are isolate hiccups worth one retry; a readable
        // bot-side error is final.
        let body: { source?: MediaSource; error?: string; pending?: boolean; token?: string } = {};
        let lastStatus = 0;
        let selectToken = s.token;
        for (let round = 0; round < 6; round += 1) {
          const res = await apiFetch("/api/telegram/select", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: selectToken }),
          });
          lastStatus = res.status;
          body = (await res.json().catch(() => ({}))) as { source?: MediaSource; error?: string; pending?: boolean; token?: string };
          if (res.ok && body.source) break;
          if (res.ok && body.pending && body.token) {
            selectToken = body.token;
            continue;
          }
          if (body.error) break;
          if (round < 5) await new Promise((r) => setTimeout(r, 900 + 900 * round));
        }
        if (!body.source) throw new Error(body.error ?? "The Telegram bot did not return a playable file. (HTTP " + lastStatus + ")");
        playable = body.source;
      } catch (err) {
        setSelectSourceError(err instanceof Error ? err.message : "Could not retrieve the selected Telegram file.");
        return;
      } finally {
        setSelectingSource(false);
      }
    }
    setRetrySelection(null);
    setToken(playable.token);
    setSourcesOpen(false);
    setBuffering(true);
    setError(null);
    requestAnimationFrame(() => {
      const nv = videoRef.current;
      if (!nv) return;
      const onLoaded = () => {
        if (pos > 5) nv.currentTime = pos;
        if (wasPlaying) void nv.play();
      };
      nv.addEventListener("loadedmetadata", onLoaded, { once: true });
    });
  }

  const pct = duration > 0 ? Math.min(100, (current / duration) * 100) : 0;
  const bufPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
  const remainingSec = duration > 0 && Number.isFinite(duration) ? Math.max(0, duration - current) : 0;
  const endsAt = nowMs > 0 && remainingSec > 0 ? formatWallTime(new Date(nowMs + (remainingSec / speed) * 1000)) : null;

  return (
    <div className="player-root" onMouseMove={poke}>
      <video
        key={`${token}-${playbackAttempt}`}
        ref={videoRef}
        src={streamSrc ?? undefined}
        autoPlay
        playsInline
        preload="metadata"
        onClick={togglePlay}
        onPlay={() => {
          setPlaying(true);
          setEnded(false);
          applyGain(gain);
        }}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => {
          const t = e.currentTarget.currentTime;
          setCurrent(t);
          markProgress();
          if (t > 3) autoRetriesRef.current = 0;
        }}
        onProgress={(e) => {
          markProgress();
          const v = e.currentTarget;
          if (v.buffered && v.buffered.length > 0) {
            try {
              setBufferedEnd(v.buffered.end(v.buffered.length - 1));
            } catch {
              // Ignore range read race.
            }
          }
        }}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          v.playbackRate = speed;
          applyGain(gain, v);
          const retryPosition = retryPositionRef.current;
          if (retryPosition != null) {
            if (v.duration && Number.isFinite(v.duration) && retryPosition < v.duration - 1) {
              try { v.currentTime = retryPosition; } catch { /* Resume may not be seekable yet. */ }
            }
            retryPositionRef.current = null;
            void v.play().catch(() => setError("Playback could not restart. Try another source."));
          }
        }}
        onDurationChange={(e) => setDuration(e.currentTarget.duration)}
        onWaiting={() => setBuffering(true)}
        onPlaying={() => {
          setBuffering(false);
          markProgress();
        }}
        onCanPlay={() => {
          setBuffering(false);
          markProgress();
        }}
        onEnded={(e) => {
          const v = e.currentTarget;
          const remaining = v.duration - v.currentTime;
          const completionMargin = Math.max(3, Math.min(8, (v.duration || 0) * 0.01));
          const reachedRealEnd =
            Number.isFinite(v.duration) && v.duration > 0 && remaining <= completionMargin;

          setControlsVisible(true);
          setBuffering(false);
          setPlaying(false);
          if (!reachedRealEnd) {
            setEnded(false);
            if (v.currentTime > 5 && Number.isFinite(v.duration)) {
              saveResume({
                movieId,
                title,
                poster: poster ?? null,
                backdrop: backdrop ?? null,
                position: v.currentTime,
                duration: v.duration,
                updatedAt: Date.now(),
              });
            }
            if (autoRetriesRef.current < MAX_AUTO_RETRIES && v.currentTime > 2) {
              reconnectStream(v.currentTime, "Reconnecting stream…");
              return;
            }
            setError("The stream stopped before the full video arrived. Your position is saved. Retry playback or choose another source.");
            return;
          }

          setEnded(true);
          clearResume(movieId);
        }}
        onError={(e) => {
          const v = e.currentTarget;
          setPlaying(false);
          setBuffering(false);
          if (v.currentTime > 5 && Number.isFinite(v.duration) && v.duration > 0) {
            saveResume({
              movieId,
              title,
              poster: poster ?? null,
              backdrop: backdrop ?? null,
              position: v.currentTime,
              duration: v.duration,
              updatedAt: Date.now(),
            });
          }
          // MediaError codes: 0 unknown, 1 aborted, 2 network, 3 decode,
          // 4 src-not-supported. Only transient classes can be fixed by a
          // reconnect; decode/codec errors surface the overlay immediately.
          // Chrome reports an HTTP failure on the src (the stream route's
          // occasional first-request isolate crash) as code 4, not 2 — when
          // NOTHING has been decoded yet (no video dimensions, no time), a
          // code 4 is the server hiccup, not an unsupported codec, and a
          // reconnect gets real bytes. A code 4 after decoding started is a
          // genuine codec problem and stays fatal.
          const code = v.error?.code ?? 0;
          const neverDecoded = v.videoWidth === 0 && v.videoHeight === 0 && v.currentTime === 0;
          const transient = code === 0 || code === 1 || code === 2 || (code === 4 && neverDecoded);
          if (transient && autoRetriesRef.current < MAX_AUTO_RETRIES) {
            reconnectStream(v.currentTime, "Reconnecting stream…");
            return;
          }
          setError(
            "Playback was interrupted or the TV could not decode this file. Your position is saved; retry the stream or choose another source."
          );
        }}
      />

      {/* Top gradient bar */}
      <div
        className={`pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between bg-gradient-to-b from-black/85 via-black/40 to-transparent px-[4vw] pb-14 pt-6 transition-opacity duration-300 ${
          controlsVisible ? "opacity-100" : "opacity-0"
        }`}
      >
        <div className="min-w-0 pr-6">
          <p className="truncate text-xl font-black tracking-tight text-white drop-shadow">{title}</p>
          <p className="mt-0.5 text-xs font-medium text-white/60">
            {gain > 1 ? `Audio Boost ${Math.round(gain * 100)}%` : "Normal Audio"}
            {speed !== 1 ? ` · ${speed}×` : ""}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-sm font-bold text-white/90">{formatWallTime(new Date())}</p>
          {endsAt && <p className="text-xs text-white/55">Ends at {endsAt}</p>}
        </div>
      </div>

      {/* Center OSD Toast */}
      {osd && (
        <div className="pointer-events-none absolute left-1/2 top-1/4 z-20 -translate-x-1/2 rounded-full border border-white/20 bg-black/80 px-6 py-2.5 text-base font-black tracking-wide text-white shadow-2xl backdrop-blur-md">
          {osd}
        </div>
      )}

      {/* Buffering spinner */}
      {buffering && !error && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="spinner" />
        </div>
      )}

      {/* Error overlay */}
      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/80 px-10 text-center">
          <p className="text-xl font-bold">Can&apos;t play this title</p>
          <p className="max-w-xl text-sm leading-relaxed text-white/70">{error}</p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <Focusable
              id="player-error-retry"
              onClick={retryPlayback}
              className="rounded-md bg-white px-6 py-2.5 text-sm font-bold text-black"
            >
              Retry playback
            </Focusable>
            <Focusable
              id="player-error-sources"
              onClick={() => void openSources()}
              className="rounded-md bg-white/20 px-6 py-2.5 text-sm font-bold"
            >
              Choose another source
            </Focusable>
            <Focusable
              id="player-error-back"
              onClick={exitPlayer}
              className="rounded-md bg-white/10 px-6 py-2.5 text-sm font-bold"
            >
              Back to details
            </Focusable>
          </div>
        </div>
      )}

      {/* Finished overlay */}
      {ended && !error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/70">
          <p className="text-2xl font-black">{title}</p>
          <p className="text-sm text-white/60">Finished</p>
          <div className="flex gap-3">
            <Focusable
              id="player-ended-replay"
              onClick={() => {
                retryPositionRef.current = 0;
                setEnded(false);
                setError(null);
                setBuffering(true);
                setCurrent(0);
                setPlaybackAttempt((attempt) => attempt + 1);
                poke();
              }}
              className="rounded-md bg-white px-6 py-2.5 text-sm font-bold text-black"
            >
              Watch again
            </Focusable>
            <Focusable
              id="player-ended-back"
              onClick={exitPlayer}
              className="rounded-md bg-white/20 px-6 py-2.5 text-sm font-bold"
            >
              Back
            </Focusable>
          </div>
        </div>
      )}

      {/* Controls */}
      <div className={`player-controls ${controlsVisible ? "" : "hidden"}`}>
        <Focusable
          id="player-seekbar"
          onClick={(e) => {
            if (e.detail === 0) return;
            const v = videoRef.current;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            if (v && v.duration && isFinite(v.duration)) {
              const target = ratio * v.duration;
              v.currentTime = target;
              setCurrent(target);
              showOsd(formatClock(target));
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              e.stopPropagation();
              seek(-10);
            }
            if (e.key === "ArrowRight") {
              e.preventDefault();
              e.stopPropagation();
              seek(10);
            }
          }}
          className="block w-full py-3"
          ariaLabel="Seek bar"
        >
          <div className="seek-track relative w-full overflow-visible">
            <div
              className="absolute left-0 top-0 h-full rounded-full bg-white/30"
              style={{ width: `${bufPct}%` }}
            />
            <div className="seek-fill relative" style={{ width: `${pct}%` }}>
              <span className="absolute -right-2 top-1/2 h-4 w-4 -translate-y-1/2 rounded-full bg-white shadow-md" />
            </div>
          </div>
          <div className="mt-2 flex justify-between text-xs font-semibold text-white/75">
            <span>{formatClock(current)}</span>
            <span>−{formatClock(remainingSec)}</span>
          </div>
        </Focusable>

        <div className="mt-2 flex flex-wrap items-center gap-2.5">
          <Focusable
            id="player-back30"
            onClick={() => seek(-30)}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3.5 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
            ariaLabel="Back 30 seconds"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor"><path d="M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z" /></svg>
            <span>30s</span>
          </Focusable>
          <Focusable
            id="player-back10"
            onClick={() => seek(-10)}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
            ariaLabel="Back 10 seconds"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor"><path d="M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z" /></svg>
            <span>10s</span>
          </Focusable>

          <Focusable
            id="player-play"
            autoFocus
            onClick={togglePlay}
            className="flex min-w-[118px] items-center justify-center gap-2 rounded-xl border-2 border-white bg-[var(--nb-accent)] px-5 py-2.5 text-sm font-black tracking-wide text-white shadow-lg transition hover:brightness-110"
            ariaLabel={playing ? "Pause" : "Play"}
          >
            {playing ? (
              <>
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z" /></svg>
                <span>PAUSE</span>
              </>
            ) : (
              <>
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                <span>PLAY</span>
              </>
            )}
          </Focusable>

          <Focusable
            id="player-fwd10"
            onClick={() => seek(10)}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
            ariaLabel="Forward 10 seconds"
          >
            <span>10s</span>
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor"><path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z" /></svg>
          </Focusable>
          <Focusable
            id="player-fwd30"
            onClick={() => seek(30)}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3.5 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
            ariaLabel="Forward 30 seconds"
          >
            <span>30s</span>
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor"><path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z" /></svg>
          </Focusable>

          <div className="mx-1 hidden h-7 w-px bg-white/15 sm:block" />

          <Focusable
            id="player-volume"
            onClick={cycleGain}
            className={`flex items-center gap-1.5 rounded-xl border px-3.5 py-2.5 text-sm font-bold transition ${
              gain > 1
                ? "border-[var(--nb-accent)] bg-[var(--nb-accent)]/25 text-white"
                : "border-white/15 bg-white/10 text-white hover:bg-white/20"
            }`}
            ariaLabel={`Volume and audio boost: ${Math.round(gain * 100)}%`}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
              {gain === 0 ? (
                <path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
              ) : (
                <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
              )}
            </svg>
            <span>{gain === 0 ? "Muted" : `${Math.round(gain * 100)}%`}</span>
          </Focusable>

          <Focusable
            id="player-speed"
            onClick={cycleSpeed}
            className="rounded-xl border border-white/15 bg-white/10 px-3.5 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
            ariaLabel={`Playback speed ${speed}x`}
          >
            {speed}×
          </Focusable>

          <Focusable
            id="player-quality"
            onClick={openSources}
            className="rounded-xl border border-white/15 bg-white/10 px-3.5 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
          >
            {sources && sources.length > 0 ? `Sources · ${sources.length}` : "Sources"}
          </Focusable>

          {showAudioButton && (
            <Focusable
              id="player-audio"
              onClick={openAudioTracks}
              className="max-w-[24vw] truncate rounded-xl border border-white/15 bg-white/10 px-3.5 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
              ariaLabel={`Audio language: ${activeTrackLabel || "Select"}`}
            >
              <svg className="mr-1.5 inline h-4 w-4" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z" /></svg>
              Audio · {activeTrackLabel}
            </Focusable>
          )}

          <Focusable
            id="player-exit"
            onClick={exitPlayer}
            className="ml-auto rounded-xl border border-white/15 bg-white/10 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-white/20"
          >
            Exit
          </Focusable>
        </div>
      </div>

      {/* Source / quality overlay */}
      {sourcesOpen && (
        <div className="overlay-backdrop flex items-center justify-center">
          <div className="fade-in w-full max-w-2xl rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <h2 className="mb-1 text-xl font-black">Choose a source</h2>
            <p className="mb-5 text-xs text-white/50">
              Choose a channel file or a result from your configured Telegram movie-search bot.
            </p>
            {selectSourceError && (
              <div role="alert" className="mb-3 rounded-lg bg-rose-400/10 p-3 text-xs text-rose-200">
                <p>{selectSourceError}</p>
                {retrySelection && (
                  <Focusable
                    id="player-source-retry"
                    onClick={() => void switchSource(retrySelection)}
                    disabled={selectingSource}
                    className="mt-3 rounded-md bg-white/10 px-4 py-2 text-xs font-bold text-white hover:bg-white/20"
                  >
                    Retry Telegram request
                  </Focusable>
                )}
              </div>
            )}
            {selectingSource && (
              <div className="mb-3 flex items-center gap-3 rounded-lg bg-white/5 p-3 text-xs text-white/70" role="status">
                <div className="spinner" />Reconnecting to Telegram and requesting the selected file…
              </div>
            )}
            <div className="no-scrollbar max-h-[50vh] space-y-2 overflow-y-auto pr-1">
              {(sources ?? []).map((s, i) => (
                <Focusable
                  key={i}
                  id={`src-${i}`}
                  autoFocus={i === 0}
                  onClick={() => void switchSource(s)}
                  disabled={selectingSource}
                  className={`flex w-full items-center justify-between gap-4 rounded-lg border p-4 text-left ${
                    s.token === token
                      ? "border-[var(--nb-accent)] bg-[var(--nb-surface-2)]"
                      : "border-white/10 bg-[var(--nb-surface-2)]/60 hover:bg-[var(--nb-surface-2)]"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`badge ${s.quality.startsWith("4K") ? "badge-4k" : "badge-quality"}`}>
                        {s.quality}
                      </span>
                      {s.codec && <span className="badge badge-outline">{s.codec}</span>}
                      {s.kind === "demo" && <span className="badge badge-outline">demo</span>}
                    </div>
                    <p className="mt-1.5 truncate text-sm font-semibold text-white/90">{s.fileName}</p>
                    <p className="text-xs text-white/50">
                      {humanBytes(s.sizeBytes)}
                      {s.channel ? ` · @${s.channel}` : ""}
                      {s.note ? ` · ${s.note}` : ""}
                    </p>
                  </div>
                </Focusable>
              ))}
              {sources && sources.length === 0 && (
                <p className="rounded-lg bg-white/5 p-4 text-sm text-white/60">
                  {sourcesNote ?? "No sources found."}
                </p>
              )}
              {sources === null && <div className="spinner mx-auto my-6" />}
            </div>
          </div>
        </div>
      )}

      {audioOpen && (
        <div className="overlay-backdrop flex items-center justify-center">
          <div className="fade-in w-full max-w-2xl rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <h2 className="mb-1 text-xl font-black">Audio language</h2>
            {canSwitchTracks ? (
              <p className="mb-5 text-xs text-white/50">
                Switch the audio track in this file without restarting playback.
              </p>
            ) : (
              <p className="mb-5 text-xs text-white/50">
                This file contains {trackOptions.length > 1 ? `${trackOptions.length} audio tracks` : "an audio track"}.
                This browser plays the default track — open Nebula on your LG TV (or Safari) to switch languages.
              </p>
            )}
            <div className="no-scrollbar max-h-[50vh] space-y-2 overflow-y-auto pr-1">
              {trackOptions.map((track) => {
                const row = (
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-white/90">{track.label}</p>
                    <p className="mt-1 text-xs text-white/50">
                      {canSwitchTracks
                        ? track.enabled
                          ? "Currently selected"
                          : "Press OK to switch"
                        : track.index === 0
                          ? "Default track (playing)"
                          : "Alternate track"}
                    </p>
                  </div>
                );
                if (!canSwitchTracks) {
                  return (
                    <div
                      key={track.index}
                      className={`flex w-full items-center justify-between gap-4 rounded-lg border p-4 text-left ${
                        track.index === 0
                          ? "border-[var(--nb-accent)] bg-[var(--nb-surface-2)]"
                          : "border-white/10 bg-[var(--nb-surface-2)]/60"
                      }`}
                    >
                      {row}
                      {track.index === 0 && (
                        <span className="shrink-0 text-xs font-bold text-[var(--nb-accent)]">✓ Playing</span>
                      )}
                    </div>
                  );
                }
                return (
                  <Focusable
                    key={track.index}
                    id={`audio-track-${track.index}`}
                    autoFocus={
                      track.enabled ||
                      (!trackOptions.some((item) => item.enabled) && track.index === 0)
                    }
                    onClick={() => selectAudioTrack(track.index)}
                    className={`flex w-full items-center justify-between gap-4 rounded-lg border p-4 text-left ${
                      track.enabled
                        ? "border-[var(--nb-accent)] bg-[var(--nb-surface-2)]"
                        : "border-white/10 bg-[var(--nb-surface-2)]/60 hover:bg-[var(--nb-surface-2)]"
                    }`}
                    ariaLabel={`Select ${track.label}`}
                  >
                    {row}
                    {track.enabled && (
                      <span className="shrink-0 text-xs font-bold text-[var(--nb-accent)]">
                        ✓ Playing
                      </span>
                    )}
                  </Focusable>
                );
              })}
            </div>
            <div className="mt-4 flex justify-end">
              <Focusable
                id="player-audio-close"
                onClick={() => setAudioOpen(false)}
                className="rounded-md bg-white/10 px-4 py-2 text-sm font-bold hover:bg-white/20"
              >
                Close
              </Focusable>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
