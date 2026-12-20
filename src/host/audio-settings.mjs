// Shared by config validation and the local device editor. Only expose
// known numeric parameters, never arbitrary Host settings.
const audioFields = {
  threshold: [0.014, 0.001, 0.5],
  bargeInThreshold: [0.048, 0.005, 0.5],
  confirmMs: [120, 40, 600],
  bargeInConfirmMs: [240, 60, 1000],
  preRollMs: [480, 100, 1000],
  chunkMs: [320, 100, 2000],
  silenceMs: [1350, 150, 5000],
  maxUtteranceMs: [30000, 1000, 60000],
};
const defaultAudio = Object.fromEntries(Object.entries(audioFields).map(([name, [value]]) => [name, value]));
function audioDefaults(settings) {
  const audio = { ...defaultAudio };
  for (const [name, [, min, max]] of Object.entries(audioFields)) {
    const value = settings?.[name];
    if (Number.isFinite(value) && value >= min && value <= max) audio[name] = value;
  }
  return audio;
}
export { audioFields, defaultAudio, audioDefaults };
