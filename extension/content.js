(() => {
  let boundVideo = null;
  let suppressExternalUntil = 0;
  let heartbeatTimer = null;
  let maxQualityEnabled = true;

  browser.storage.local
    .get({ maxQuality: true })
    .then((res) => {
      maxQualityEnabled = res.maxQuality !== false;
    })
    .catch(() => {});

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.maxQuality) {
      maxQualityEnabled = changes.maxQuality.newValue !== false;
      if (maxQualityEnabled) {
        scheduleMaxQuality();
      }
    }
  });

  function getMoviePlayer() {
    const el = document.querySelector('#movie_player');
    if (!el) return null;
    return el.wrappedJSObject || el;
  }

  function applyMaxQuality() {
    if (!maxQualityEnabled) return false;
    const player = getMoviePlayer();
    if (!player || typeof player.getAvailableQualityLevels !== 'function') {
      return false;
    }
    try {
      const levels = Array.from(player.getAvailableQualityLevels() || []).filter(
        (q) => q && q !== 'auto' && q !== 'unknown'
      );
      if (levels.length === 0) return false;
      const best = levels[0];
      if (typeof player.setPlaybackQualityRange === 'function') {
        player.setPlaybackQualityRange(best, best);
      }
      if (typeof player.setPlaybackQuality === 'function') {
        player.setPlaybackQuality(best);
      }
      return true;
    } catch (err) {
      console.warn('[YT-Cast] Could not set max quality:', err);
      return false;
    }
  }

  function scheduleMaxQuality() {
    if (!maxQualityEnabled) return;
    let attempts = 0;
    const trySet = () => {
      attempts++;
      const ok = applyMaxQuality();
      // Re-apply once more shortly after because YouTube sometimes resets quality right after stream init
      if (!ok && attempts < 10) {
        setTimeout(trySet, 400);
      } else if (ok && attempts < 3) {
        setTimeout(() => applyMaxQuality(), 1000);
      }
    };
    trySet();
  }

  function setSubtitlesTrack(languageCode, kind) {
    const player = getMoviePlayer();
    const ccBtn = document.querySelector('.ytp-subtitles-button');
    const wantOn = Boolean(languageCode);

    try {
      if (player) {
        if (!wantOn) {
          if (typeof player.setOption === 'function') {
            const emptyTrack = typeof cloneInto === 'function' ? cloneInto({}, window) : {};
            player.setOption('captions', 'track', emptyTrack);
          }
          if (typeof player.unloadModule === 'function') {
            player.unloadModule('captions');
          }
        } else {
          if (typeof player.loadModule === 'function') {
            player.loadModule('captions');
          }
          if (typeof player.setOption === 'function') {
            const trackObj = kind ? { languageCode, kind } : { languageCode };
            const cloned = typeof cloneInto === 'function' ? cloneInto(trackObj, window) : trackObj;
            player.setOption('captions', 'track', cloned);
          }
        }
      }
    } catch (err) {
      console.warn('[YT-Cast] Captions API call failed, falling back to CC button:', err);
    }

    // Ensure the YouTube UI CC button matches desired state
    if (ccBtn) {
      const pressed = ccBtn.getAttribute('aria-pressed') === 'true';
      if (wantOn !== pressed) {
        ccBtn.click();
      }
    }
    return true;
  }

  async function tryPlayVideo(video) {
    const player = getMoviePlayer();
    try {
      if (player && typeof player.playVideo === 'function') {
        player.playVideo();
      }
    } catch {
      // ignore
    }

    try {
      await video.play();
      return;
    } catch (err) {
      console.warn('[YT-Cast] video.play() blocked or interrupted:', err);
    }

    // Retry once when video becomes ready in case player was still initializing
    const onCanPlay = () => {
      video.removeEventListener('canplay', onCanPlay);
      if (video.paused && !video.ended) {
        video.play().catch(() => {});
      }
    };
    video.addEventListener('canplay', onCanPlay, { once: true });
    setTimeout(() => video.removeEventListener('canplay', onCanPlay), 4000);
  }

  function suppressExternal(ms = 1200) {
    suppressExternalUntil = Math.max(suppressExternalUntil, Date.now() + ms);
  }

  function isExternalEvent() {
    return Date.now() > suppressExternalUntil;
  }

  function getCurrentVideoId() {
    try {
      const url = new URL(window.location.href);
      if (url.pathname === '/watch') {
        return url.searchParams.get('v');
      }
      const shortsMatch = url.pathname.match(/^\/shorts\/([^/?]+)/);
      if (shortsMatch) return shortsMatch[1];
    } catch {
      // ignore
    }
    return null;
  }

  function getVideoElement() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function getPlaybackStatus(video) {
    if (!video) return 'idle';
    if (video.ended) return 'ended';
    if (video.paused) return 'paused';
    if (video.readyState < 3) return 'buffering';
    return 'playing';
  }

  function emitState(external = false) {
    const video = getVideoElement();
    const payload = {
      type: 'yt_state',
      videoId: getCurrentVideoId(),
      status: getPlaybackStatus(video),
      position: video && Number.isFinite(video.currentTime) ? video.currentTime : 0,
      duration: video && Number.isFinite(video.duration) ? video.duration : 0,
      volume: video ? Math.round(video.volume * 100) : 100,
      muted: video ? Boolean(video.muted) : false,
      external,
    };
    browser.runtime.sendMessage(payload).catch(() => {});
  }

  function bindVideoListeners() {
    const video = getVideoElement();
    if (!video || video === boundVideo) return;

    boundVideo = video;
    const onPlay = () => emitState(isExternalEvent());
    const onPause = () => {
      // Don't report a pause caused by reaching the end of the video as an external pause
      if (video.ended) return;
      emitState(isExternalEvent());
    };
    const onSeeked = () => emitState(isExternalEvent());
    const onVolumeChange = () => emitState(isExternalEvent());
    const onEnded = () => emitState(false);
    const onLoadedMetadata = () => {
      scheduleMaxQuality();
      emitState(false);
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('volumechange', onVolumeChange);
    video.addEventListener('ended', onEnded);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
  }

  function waitForVideo(timeoutMs = 8000) {
    return new Promise((resolve) => {
      const existing = getVideoElement();
      if (existing) {
        bindVideoListeners();
        resolve(existing);
        return;
      }

      const start = Date.now();
      const interval = setInterval(() => {
        const video = getVideoElement();
        if (video) {
          clearInterval(interval);
          bindVideoListeners();
          resolve(video);
        } else if (Date.now() - start > timeoutMs) {
          clearInterval(interval);
          resolve(null);
        }
      }, 150);
    });
  }

  function waitForVideoId(targetVideoId, timeoutMs = 8000) {
    return new Promise((resolve) => {
      if (getCurrentVideoId() === targetVideoId && getVideoElement()) {
        resolve(true);
        return;
      }
      const start = Date.now();
      const interval = setInterval(() => {
        if (getCurrentVideoId() === targetVideoId && getVideoElement()) {
          clearInterval(interval);
          resolve(true);
        } else if (Date.now() - start > timeoutMs) {
          clearInterval(interval);
          resolve(false);
        }
      }, 150);
    });
  }

  /**
   * Navigate to a YouTube video using YouTube's internal SPA router when possible.
   * This preserves fullscreen state and keeps navigation snappy.
   * Falls back to standard location.href navigation if SPA routing does not trigger.
   */
  async function navigateToVideo(videoId, position) {
    const targetUrl = `/watch?v=${encodeURIComponent(videoId)}`;

    try {
      const detailObj = {
        endpoint: {
          commandMetadata: {
            webCommandMetadata: {
              url: targetUrl,
              webPageType: 'WEB_PAGE_TYPE_WATCH',
              rootVe: 3832,
            },
          },
          watchEndpoint: {
            videoId,
          },
        },
      };

      const clonedDetail =
        typeof cloneInto === 'function' ? cloneInto(detailObj, window) : detailObj;

      const evt = new CustomEvent('yt-navigate', {
        bubbles: true,
        cancelable: true,
        detail: clonedDetail,
      });

      const app = document.querySelector('ytd-app') || document;
      app.dispatchEvent(evt);

      // Verify SPA navigation actually changed the video ID
      const switched = await waitForVideoId(videoId, 1200);
      if (switched) {
        return;
      }
    } catch {
      // Fallback below
    }

    const startParam = position > 1 ? `&t=${Math.floor(position)}s` : '';
    window.location.href = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}${startParam}`;
  }

  function ensureTheaterMode() {
    const watchFlexy = document.querySelector('ytd-watch-flexy');
    if (watchFlexy && watchFlexy.hasAttribute('theater')) {
      return;
    }
    const sizeBtn = document.querySelector('.ytp-size-button');
    if (sizeBtn) {
      sizeBtn.click();
    }
  }

  let keepFullscreenUntil = 0;
  let userExitedFullscreen = false;

  function isPlayerFullscreen() {
    const fsEl = document.fullscreenElement;
    if (!fsEl) return false;
    return fsEl.id === 'movie_player' || fsEl.classList.contains('html5-video-player');
  }

  function exitPlayerFullscreenByUser() {
    userExitedFullscreen = true;
    keepFullscreenUntil = 0;
    document.exitFullscreen().catch(() => {});
  }

  // Ensure clicking the fullscreen button, double-clicking the video, or pressing 'f'
  // cleanly exits fullscreen when #movie_player was fullscreened directly.
  document.addEventListener(
    'click',
    (e) => {
      if (!isPlayerFullscreen()) return;
      const target = e.target;
      if (target && typeof target.closest === 'function' && target.closest('.ytp-fullscreen-button')) {
        e.stopImmediatePropagation();
        e.preventDefault();
        exitPlayerFullscreenByUser();
      }
    },
    true
  );

  document.addEventListener(
    'dblclick',
    (e) => {
      if (!isPlayerFullscreen()) return;
      const target = e.target;
      if (target && typeof target.closest === 'function' && target.closest('.ytp-chrome-bottom')) {
        return;
      }
      e.stopImmediatePropagation();
      e.preventDefault();
      exitPlayerFullscreenByUser();
    },
    true
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        userExitedFullscreen = true;
        keepFullscreenUntil = 0;
        return;
      }
      if (!isPlayerFullscreen()) return;
      if (e.key !== 'f' && e.key !== 'F') return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) {
        return;
      }
      e.stopImmediatePropagation();
      e.preventDefault();
      exitPlayerFullscreenByUser();
    },
    true
  );

  // If YouTube's initial page hydration re-parents #movie_player and kicks it out of
  // fullscreen within a few seconds of a cast play, re-apply fullscreen automatically.
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement || userExitedFullscreen) return;
    if (Date.now() > keepFullscreenUntil) return;
    setTimeout(() => {
      if (document.fullscreenElement || userExitedFullscreen) return;
      if (Date.now() > keepFullscreenUntil) return;
      const playerEl =
        document.querySelector('#movie_player') ||
        document.querySelector('.html5-video-player');
      if (playerEl && typeof playerEl.requestFullscreen === 'function') {
        playerEl.requestFullscreen().catch(() => {});
      }
    }, 150);
  });

  async function tryAutoFullscreen(mode) {
    if (mode === 'off') return;

    if (mode === 'theater' || mode === 'window') {
      ensureTheaterMode();
      return;
    }

    userExitedFullscreen = false;
    keepFullscreenUntil = Date.now() + 4500;

    // mode === 'player': fullscreen #movie_player directly so the video + controls fill
    // the entire screen (not the surrounding YouTube page).
    for (let attempt = 0; attempt < 6; attempt++) {
      if (userExitedFullscreen || document.fullscreenElement) {
        return;
      }

      const playerEl =
        document.querySelector('#movie_player') ||
        document.querySelector('.html5-video-player');

      if (playerEl && typeof playerEl.requestFullscreen === 'function') {
        try {
          await playerEl.requestFullscreen();
          if (document.fullscreenElement) {
            return;
          }
        } catch {
          // Blocked by browser policy or still loading
        }
      }

      await new Promise((r) => setTimeout(r, 300));
    }

    // Fallback if Firefox blocked untrusted fullscreen (full-screen-api.allow-trusted-requests-only=true)
    if (!document.fullscreenElement && !userExitedFullscreen) {
      ensureTheaterMode();
    }
  }

  async function handleCommand(cmd, newlyCreated, autoFullscreen, maxQuality) {
    if (typeof maxQuality === 'boolean') {
      maxQualityEnabled = maxQuality;
    }
    suppressExternal(1500);

    switch (cmd.action) {
      case 'play': {
        const currentId = getCurrentVideoId();
        if (!newlyCreated && currentId !== cmd.videoId) {
          await navigateToVideo(cmd.videoId, cmd.position);
        }

        const video = await waitForVideo(8000);
        if (!video) {
          return { ok: false, error: 'Video element not found' };
        }

        if (typeof cmd.position === 'number' && cmd.position > 1) {
          video.currentTime = cmd.position;
        }

        await tryPlayVideo(video);
        scheduleMaxQuality();

        await tryAutoFullscreen(autoFullscreen);
        emitState(false);
        return { ok: true };
      }

      case 'pause': {
        const video = getVideoElement();
        if (!video) return { ok: false, error: 'No video element' };
        video.pause();
        emitState(false);
        return { ok: true };
      }

      case 'resume': {
        const video = getVideoElement();
        if (!video) return { ok: false, error: 'No video element' };
        await tryPlayVideo(video);
        emitState(false);
        return { ok: true };
      }

      case 'stop': {
        const video = getVideoElement();
        if (video) {
          video.pause();
        }
        emitState(false);
        return { ok: true };
      }

      case 'seek': {
        const video = getVideoElement();
        if (!video) return { ok: false, error: 'No video element' };
        video.currentTime = cmd.position;
        emitState(false);
        return { ok: true };
      }

      case 'setVolume': {
        const video = getVideoElement();
        if (!video) return { ok: false, error: 'No video element' };
        video.volume = Math.max(0, Math.min(1, cmd.level / 100));
        video.muted = Boolean(cmd.muted);
        emitState(false);
        return { ok: true };
      }

      case 'setSubtitles': {
        setSubtitlesTrack(cmd.languageCode || '', cmd.kind);
        return { ok: true };
      }

      default:
        return { ok: false, error: `Unknown command: ${cmd.action}` };
    }
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'yt_cast_cmd') {
      return handleCommand(
        msg.cmd,
        Boolean(msg.newlyCreated),
        msg.autoFullscreen || 'player',
        msg.maxQuality
      );
    }
  });

  // Re-bind when YouTube finishes SPA navigation (user clicking videos normally)
  window.addEventListener('yt-navigate-finish', () => {
    bindVideoListeners();
    scheduleMaxQuality();
    setTimeout(() => emitState(false), 300);
  });

  // Periodic heartbeat to keep daemon position/duration fresh
  heartbeatTimer = setInterval(() => {
    bindVideoListeners();
    const video = getVideoElement();
    if (video && !video.paused && !video.ended) {
      emitState(false);
    }
  }, 1500);

  bindVideoListeners();
  emitState(false);
})();
