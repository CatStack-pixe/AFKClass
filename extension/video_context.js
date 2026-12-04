(() => {
  "use strict";
  function describe(media) {
    if (!media || !Number.isFinite(media.duration) || media.duration <= 0 ||
        media.duration > 21600) return null;
    const source = media.currentSrc || media.src;
    if (typeof source !== "string" || source.length > 16384) return null;
    try {
      const url = new URL(source);
      if (url.protocol !== "https:" || url.username || url.password) return null;
    } catch { return null; }
    const tracks = [];
    let characters = 0;
    for (const track of media.textTracks || []) {
      // Never change the active track or playback position to gather text.
      for (const cue of track.cues || []) {
        if (!Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime) ||
            typeof cue.text !== "string" || cue.text.length > 20000) return null;
        characters += cue.text.length;
        if (characters > 1_000_000) return null;
        tracks.push({ start: cue.startTime, end: cue.endTime, text: cue.text });
        if (tracks.length > 30000) return null;
      }
    }
    const subtitles = [...media.querySelectorAll("track[src]")].map(track => ({
      source: track.src, language: track.srclang || ""
    }));
    if (subtitles.length > 16) return null;
    return { source, duration: media.duration, tracks, subtitles };
  }
  globalThis.__afkVideoContext = Object.freeze({ describe });
})();
