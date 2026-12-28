/** The mix panel: clips on a timeline, placed by frame, played and exported as the server renders them. */
import { api, ApiError, HOSTED } from '../api.ts';
import { MixPlayer } from '../mixplayer.ts';
import { clipFrames, dbToGain, EMPTY_MIX, fitFades, GAIN_MAX_DB, GAIN_MIN_DB, MAX_FADE_MS, MAX_MIX_CLIPS, MAX_STRETCH_SECONDS, PAN_MAX, PITCH_MAX, rescaleFrame, SPEED_MAX, SPEED_MIN, type MixClip, type MixDoc, type MixExportResult } from '../../shared/mix.ts';
import { beatFrame, beatPeriod, BPM_MAX, BPM_MIN, firstBeatFrom } from '../../shared/beats.ts';
import { cleanName, FORMATS, FORMAT_IDS, LOUDNESS_MAX, LOUDNESS_MIN, MAX_NAME_LENGTH, MAX_PREVIEW_SECONDS, type FormatId, type SourceInfo } from '../../shared/protocol.ts';
import { formatTime, msToFrames, parseTime, usToFrame } from '../../shared/time.ts';
import { append, bytes, channelsLabel, clear, count, h, loudnessOf, loudnessPresets, saveBlob } from './dom.ts';
import { MixTimeline, type TimelineClip } from './timeline.ts';
import { db, levelNote, lufs, mixLoudnessNote, mixVerdict } from './verdict.ts';

export interface MixPanel {
  panel: HTMLElement;
  /** Put frames [start, end) of a source at the end of the mix. Returns a sentence saying where it went, or throws. */
  add: (source: SourceInfo, start: number, end: number) => Promise<string>;
  /** Read the loaded sources and the saved mix again. */
  reload: () => Promise<void>;
  /** A source's facts changed (its beat grid, say): use the new ones. */
  sourceChanged: (source: SourceInfo) => void;
  stop: () => void;
}

export interface MixOptions {
  /** The mix starts playing: anything else that plays should stop. */
  onPlay: () => void;
  /** Open a clip's source with the clip's range selected. */
  onShow: (source: SourceInfo, start: number, end: number) => void;
}

export function mountMix(o: MixOptions): MixPanel {
  let doc: MixDoc = { ...EMPTY_MIX, clips: [] };
  let sources = new Map<string, SourceInfo>();
  let picked: string | null = null;
  let playhead = 0;
  let nameEdited = false;
  let saving: Promise<void> = Promise.resolve();
  /** The mix as last committed, and the states before and after it, as JSON. Kept for this visit only. */
  let committed = JSON.stringify(doc);
  const undone: string[] = [];
  const redone: string[] = [];
  const player = new MixPlayer();

  const empty = h('p', { class: 'hint' }, 'Nothing in the mix yet. Select a range in a source above and press “Add selection to mix”; do it again, from the same source or another, and the clips can be placed, overlapped and crossfaded here.');
  const facts = h('p', { class: 'facts' });
  const canvas = h('canvas', { class: 'timeline', 'aria-label': 'Mix timeline. Drag a clip sideways to move it; click elsewhere to place the playhead. The list below places clips by typed time.' });
  const playButton = h('button', { type: 'button', class: 'primary', onclick: () => void togglePlay() }, 'Play mix');
  const playheadOut = h('span', { class: 'readout' });
  const list = h('ol', { class: 'clips' });
  const rateSelect = h('select', { id: 'mix-rate' });
  const rateNote = h('p', { class: 'hint' });
  const masterGain = h('input', { type: 'number', id: 'mix-gain', min: GAIN_MIN_DB, max: GAIN_MAX_DB, step: 0.5, value: 0 });
  const avoidBox = h('input', { type: 'checkbox', id: 'mix-avoid' });
  const loudnessInput = h('input', { type: 'number', id: 'mix-loudness', min: LOUDNESS_MIN, max: LOUDNESS_MAX, step: 0.1, placeholder: 'unchanged', list: 'loudness-presets', title: 'Empty leaves the level as it is. −14 is common for streaming, −16 for podcasts, −23 for broadcast.' });
  const bpmInput = h('input', { type: 'number', id: 'mix-bpm', min: BPM_MIN, max: BPM_MAX, step: 0.01, placeholder: 'none', title: 'Draws beat lines on the timeline (beat 1 is the start of the mix), pulls dragged clips onto them, and is what “Sync to mix tempo” matches a clip to' });
  const matchButton = h('button', { type: 'button', class: 'small', title: 'Change the gain of the other clips so that each is as loud as the picked clip (the first clip when none is picked)', onclick: () => void matchLoudness() }, 'Match clip loudness');
  const crossfade = h('input', { type: 'number', id: 'mix-crossfade', min: 1, max: MAX_FADE_MS, step: 1, value: 2000 });
  const status = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const formatSelect = h('select', { id: 'mix-format' }, ...FORMAT_IDS.map((f) => h('option', { value: f }, FORMATS[f].label)));
  const qualitySelect = h('select', { id: 'mix-quality' });
  const formatNote = h('p', { class: 'hint' });
  const nameInput = h('input', { type: 'text', id: 'mix-name', autocomplete: 'off', spellcheck: 'false', value: 'Mix', oninput: () => (nameEdited = true) });
  const exportButton = h('button', { type: 'submit', class: 'primary' }, 'Export mix');
  const exportStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const results = h('div', { class: 'results' });

  const body = h(
    'div',
    { class: 'mix-body', hidden: true },
    facts,
    canvas,
    h('div', { class: 'transport' }, playButton, h('button', { type: 'button', class: 'small', onclick: () => seek(0) }, 'To the start'), playheadOut),
    list,
    h(
      'div',
      { class: 'mix-settings' },
      h('label', { for: 'mix-gain' }, 'Mix gain (dB)'),
      masterGain,
      h('label', { for: 'mix-crossfade' }, 'Crossfade length (ms)'),
      crossfade,
      h('label', { for: 'mix-rate' }, 'Sample rate'),
      rateSelect,
      h('label', { for: 'mix-bpm' }, 'Mix tempo (BPM)'),
      bpmInput,
      h('label', { for: 'mix-loudness' }, 'Mix loudness target (LUFS)'),
      loudnessInput,
      h('label', { class: 'check', for: 'mix-avoid' }, avoidBox, 'Avoid clipping'),
      matchButton,
    ),
    rateNote,
    h('p', { class: 'hint' }, 'Avoid clipping lowers the whole mix, only as far as needed, when its highest sample would be above full scale; the amount is reported.'),
    status,
    h(
      'form',
      {
        class: 'export',
        onsubmit: (ev: Event) => {
          ev.preventDefault();
          void doExport();
        },
      },
      h('h3', {}, 'Export the mix'),
      h('div', { class: 'export-grid' }, h('label', { for: 'mix-format' }, 'Mix format'), formatSelect, h('label', { for: 'mix-quality' }, 'Mix quality'), qualitySelect, h('label', { for: 'mix-name' }, 'Mix file name'), nameInput),
      formatNote,
      exportButton,
      exportStatus,
    ),
    results,
  );
  const undoButton = h('button', { type: 'button', class: 'small', disabled: true, title: 'Take back the last change to the mix (Ctrl+Z or ⌘Z)', onclick: () => step(undone, redone, 'Undone') }, 'Undo');
  const redoButton = h('button', { type: 'button', class: 'small', disabled: true, title: 'Make the change again (Ctrl+Shift+Z or ⇧⌘Z)', onclick: () => step(redone, undone, 'Redone') }, 'Redo');
  // ---- mixes saved under a name ----
  const saveName = h('input', { type: 'text', id: 'mix-save-name', maxlength: MAX_NAME_LENGTH, autocomplete: 'off', placeholder: 'Name', 'aria-label': 'Name to save the mix under' });
  const savedSelect = h('select', { id: 'mix-saved', 'aria-label': 'Saved mixes' });
  const loadButton = h('button', { type: 'button', class: 'small', onclick: () => void loadSaved() }, 'Load mix');
  const deleteSavedButton = h('button', { type: 'button', class: 'small danger', onclick: () => void deleteSaved() }, 'Delete saved');
  const savedStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const savedRow = h(
    'div',
    { class: 'mix-saved' },
    h(
      'form',
      {
        onsubmit: (ev: Event) => {
          ev.preventDefault();
          void saveAs();
        },
      },
      saveName,
      h('button', { type: 'submit', class: 'small' }, 'Save mix as'),
    ),
    h('div', {}, savedSelect, loadButton, deleteSavedButton),
  );
  const panel = h('section', { class: 'panel mix', 'aria-labelledby': 'mix-h' }, h('div', { class: 'mix-head' }, h('h2', { id: 'mix-h' }, 'Mix'), undoButton, redoButton), savedRow, savedStatus, empty, body);
  panel.addEventListener('keydown', (ev) => {
    if (ev.key.toLowerCase() !== 'z' || !(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
    // A field being typed in keeps its own undo.
    const t = ev.target;
    if (t instanceof HTMLInputElement && t.type !== 'checkbox') return;
    ev.preventDefault();
    if (ev.shiftKey) step(redone, undone, 'Redone');
    else step(undone, redone, 'Undone');
  });

  /** A speed as a percentage, e.g. 1.0312 -> "103.12%". */
  const percent = (speed: number) => `${Math.round(speed * 1e4) / 100}%`;
  const say = (el: HTMLElement, text: string, kind: 'info' | 'error' = 'info') => {
    el.className = `status ${kind}`;
    el.textContent = text;
  };
  const message = (err: unknown) => (err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err));

  // ---- arithmetic on the document ----
  const rate = () => doc.sampleRate;
  const sourceOf = (c: MixClip) => sources.get(c.sourceId)!;
  const framesOf = (c: MixClip) => clipFrames(c.end - c.start, sourceOf(c).media!.sampleRate, rate(), c.speed);
  const endOf = (c: MixClip) => c.at + framesOf(c);
  const total = () => doc.clips.reduce((end, c) => Math.max(end, endOf(c)), 0);
  const time = (frame: number) => formatTime(frame, rate());

  const timeline = new MixTimeline({
    canvas,
    peaks: (sourceId, start, end, buckets, signal) => api.peaks(sourceId, start, end, buckets, signal),
    onPick: (id) => {
      picked = id;
      for (const li of list.children) li.classList.toggle('picked', (li as HTMLElement).dataset['id'] === id);
      drawTimeline();
    },
    onSeek: (frame) => seek(frame),
    onMove: (id, at, done) => {
      const clip = doc.clips.find((c) => c.id === id);
      if (!clip) return;
      clip.at = at;
      if (done) return commit();
      player.stop();
      const input = document.getElementById(`mix-at-${id}`) as HTMLInputElement | null;
      if (input) input.value = time(at);
      showFacts();
      drawTimeline();
    },
  });

  function drawTimeline(): void {
    const clips: TimelineClip[] = doc.clips.map((c) => {
      const frames = framesOf(c);
      const fades = fitFades(frames, msToFrames(c.fadeInMs, rate()), msToFrames(c.fadeOutMs, rate()));
      return { id: c.id, sourceId: c.sourceId, start: c.start, end: c.end, at: c.at, frames, label: c.reverse ? `${sourceOf(c).title} (reversed)` : sourceOf(c).title, gain: dbToGain(c.gainDb), fadeIn: fades.fadeIn, fadeOut: fades.fadeOut, reverse: c.reverse };
    });
    timeline.set(rate(), clips, picked, doc.bpm);
  }

  function showFacts(): void {
    const channels = doc.clips.some((c) => sourceOf(c).media!.channels === 2 || c.pan !== 0) ? 2 : 1;
    const n = doc.clips.length;
    facts.textContent = `${n} ${n === 1 ? 'clip' : 'clips'} · ${count(rate())} Hz, ${channelsLabel(channels)} · ${time(total())} (${count(total())} frames)`;
  }

  function showPlayhead(frame: number): void {
    timeline.setPlayhead(frame);
    playheadOut.textContent = doc.clips.length ? `Playhead ${time(frame)}` : '';
  }

  function seek(frame: number): void {
    playhead = Math.max(0, Math.min(frame, total()));
    showPlayhead(playhead);
    if (player.playing) void play();
  }

  // ---- drawing the document ----
  function showFormatNote(): void {
    const format = formatSelect.value as FormatId;
    const resample = format === 'opus' && rate() && rate() !== 48000 ? ` This mix is ${count(rate())} Hz, so it will be resampled.` : '';
    formatNote.textContent = FORMATS[format].note + resample;
  }
  function fillQualities(): void {
    const spec = FORMATS[formatSelect.value as FormatId];
    clear(qualitySelect);
    append(qualitySelect, ...spec.qualities.map((q) => h('option', { value: q.id }, q.label)));
    qualitySelect.value = spec.defaultQuality;
    showFormatNote();
  }
  formatSelect.value = 'mp3';
  fillQualities();
  formatSelect.addEventListener('change', fillQualities);

  function render(): void {
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement.id : '';
    const has = doc.clips.length > 0;
    empty.hidden = has;
    body.hidden = !has;
    if (!has) {
      clear(list);
      playhead = 0;
      return;
    }
    showFacts();
    masterGain.value = String(doc.masterGainDb);
    avoidBox.checked = doc.avoidClipping;
    loudnessInput.value = doc.loudnessTarget === null ? '' : String(doc.loudnessTarget);
    loudnessInput.removeAttribute('aria-invalid');
    bpmInput.value = doc.bpm === null ? '' : String(doc.bpm);
    bpmInput.removeAttribute('aria-invalid');

    const rates = [...new Set(doc.clips.map((c) => sourceOf(c).media!.sampleRate))].sort((a, b) => a - b);
    clear(rateSelect);
    append(rateSelect, ...rates.map((r) => h('option', { value: r }, `${count(r)} Hz`)));
    rateSelect.value = String(rate());
    rateSelect.disabled = rates.length < 2;
    const resampled = doc.clips.filter((c) => sourceOf(c).media!.sampleRate !== rate()).length;
    rateNote.textContent =
      rates.length < 2
        ? 'Every clip is at this sample rate: nothing is resampled.'
        : `${resampled} of the ${doc.clips.length} clips ${resampled === 1 ? 'is' : 'are'} at another sample rate and ${resampled === 1 ? 'is' : 'are'} resampled to ${count(rate())} Hz by ffmpeg; the others are used as they are.`;

    clear(list);
    append(list, ...doc.clips.map((c, i) => row(c, i)));
    if (focused) document.getElementById(focused)?.focus();
    showFormatNote();
    drawTimeline();
    playhead = Math.min(playhead, total());
    showPlayhead(playhead);
  }

  function row(c: MixClip, i: number): HTMLElement {
    const src = sourceOf(c);
    const sr = src.media!.sampleRate;
    const n = i + 1;
    const prev = doc.clips[i - 1];
    const other = sr !== rate() ? ` · resampled from ${count(sr)} Hz` : '';
    const atInput = h('input', { type: 'text', id: `mix-at-${c.id}`, class: 'time', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', 'aria-label': `Clip ${n} starts at`, value: time(c.at) });
    const moveTo = (at: number) => {
      c.at = Math.max(0, at);
      commit();
    };
    const commitAt = () => {
      const us = parseTime(atInput.value);
      if (us === null) {
        atInput.setAttribute('aria-invalid', 'true');
        say(status, `“${atInput.value}” is not a time. Write it like 0:12, 0:12.250, 12.25 or 250ms.`, 'error');
        return;
      }
      say(status, '');
      moveTo(usToFrame(us, rate()));
    };
    atInput.addEventListener('change', commitAt);
    atInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        commitAt();
      } else if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
        ev.preventDefault();
        // On the millisecond grid, like the edges of a selection.
        const ms = (ev.key === 'ArrowUp' ? 1 : -1) * (ev.altKey ? 100 : ev.shiftKey ? 10 : 1);
        moveTo(Math.round(((Math.round((c.at * 1000) / rate()) + ms) * rate()) / 1000));
      }
    });
    const number = (id: string, label: string, value: number, min: number, max: number, step: number, set: (v: number) => void) => {
      const input = h('input', { type: 'number', id: `mix-${id}-${c.id}`, 'aria-label': `Clip ${n} ${label}`, min, max, step, value });
      input.addEventListener('change', () => {
        const v = input.value.trim() === '' ? NaN : Number(input.value);
        if (!(v >= min && v <= max)) {
          input.setAttribute('aria-invalid', 'true');
          say(status, `The ${label} must be between ${min} and ${max}.`, 'error');
          return;
        }
        say(status, '');
        set(v);
        commit();
      });
      return input;
    };
    const field = (text: string, input: HTMLElement) => h('label', { class: 'clip-field' }, h('span', {}, text), input);
    const reverseBox = h('input', { type: 'checkbox', id: `mix-reverse-${c.id}`, 'aria-label': `Play clip ${n} backwards`, checked: c.reverse });
    reverseBox.addEventListener('change', () => {
      c.reverse = reverseBox.checked;
      say(status, '');
      commit();
    });
    const changed = c.speed !== 1 || c.pitch !== 0;
    const shape = `${c.speed !== 1 ? ` · at ${percent(c.speed)} of its speed` : ''}${c.pitch !== 0 ? ` · pitch ${c.pitch > 0 ? '+' : '−'}${Math.abs(c.pitch)} semitones` : ''}${c.reverse ? ' · played backwards' : ''}${c.pan !== 0 ? ` · panned ${Math.abs(c.pan)}% ${c.pan < 0 ? 'left' : 'right'}` : ''}`;

    const li = h(
      'li',
      { class: c.id === picked ? 'clip picked' : 'clip', 'data-id': c.id },
      h(
        'div',
        { class: 'clip-head' },
        h('span', { class: 'name' }, src.title),
        h('span', { class: 'meta' }, `${formatTime(c.start, sr)} to ${formatTime(c.end, sr)} of the source · ${time(framesOf(c))} long, ends at ${time(endOf(c))}${other}${shape}`),
      ),
      h(
        'div',
        { class: 'clip-fields' },
        field('Starts at', atInput),
        field('Gain (dB)', number('gain', 'gain in dB', c.gainDb, GAIN_MIN_DB, GAIN_MAX_DB, 0.5, (v) => (c.gainDb = v))),
        field('Fade in (ms)', number('fadein', 'fade in, in ms', c.fadeInMs, 0, MAX_FADE_MS, 1, (v) => (c.fadeInMs = v))),
        field('Fade out (ms)', number('fadeout', 'fade out, in ms', c.fadeOutMs, 0, MAX_FADE_MS, 1, (v) => (c.fadeOutMs = v))),
        field('Pan (−100 to 100)', Object.assign(number('pan', 'pan', c.pan, -PAN_MAX, PAN_MAX, 1, (v) => (c.pan = v)), { title: '−100 is left only, 0 leaves both sides as they are, 100 is right only' })),
        h('label', { class: 'clip-field check' }, h('span', {}, 'Reverse'), reverseBox),
        field('Speed (%)', Object.assign(number('speed', 'speed in percent', Math.round(c.speed * 1e6) / 1e4, SPEED_MIN * 100, SPEED_MAX * 100, 0.01, (v) => (c.speed = v / 100)), { title: '100 is the clip’s own speed. The pitch is kept: the clip is time-stretched, so its samples are no longer the source’s.' })),
        field('Pitch (semitones)', Object.assign(number('pitch', 'pitch in semitones', c.pitch, -PITCH_MAX, PITCH_MAX, 0.01, (v) => (c.pitch = v)), { title: '0 is the clip’s own pitch. The length is kept.' })),
      ),
      changed && h('p', { class: 'hint' }, 'Speed or pitch is changed: this clip is resampled or time-stretched, so its samples are no longer those of the source. Its length is exact; its sounds stay within about 12 ms of where the speed puts them.'),
      h(
        'div',
        { class: 'clip-tools' },
        h('button', { type: 'button', class: 'small', disabled: !prev, title: 'Start exactly where the clip before it ends', 'aria-label': `Place clip ${n} after the clip before it`, onclick: () => prev && moveTo(endOf(prev)) }, 'After previous'),
        h('button', { type: 'button', class: 'small', disabled: !prev, title: 'Overlap the clip before it by the crossfade length: that clip fades out while this one fades in', 'aria-label': `Crossfade clip ${n} with the clip before it`, onclick: () => prev && crossfadeWith(prev, c) }, 'Crossfade with previous'),
        h('button', { type: 'button', class: 'small', title: 'Change this clip’s speed so that its tempo is the mix’s, and move it so that its beats fall on the mix’s. Needs a beat grid on its source.', 'aria-label': `Sync clip ${n} to the mix tempo`, onclick: () => syncTempo(c) }, 'Sync to mix tempo'),
        h('button', { type: 'button', class: 'small', title: 'Open the source with this range selected', onclick: () => o.onShow(src, c.start, c.end) }, 'Show in source'),
        h('button', { type: 'button', class: 'small', title: 'Cut this clip in two where the playhead is', 'aria-label': `Split clip ${n} at the playhead`, onclick: () => split(c) }, 'Split at playhead'),
        h('button', { type: 'button', class: 'small', 'aria-label': `Duplicate clip ${n}`, onclick: () => duplicate(c) }, 'Duplicate'),
        h('button', { type: 'button', class: 'small danger', 'aria-label': `Remove clip ${n}`, onclick: () => remove(c) }, 'Remove'),
      ),
    );
    li.addEventListener('focusin', () => {
      if (picked === c.id) return;
      picked = c.id;
      for (const el of list.children) el.classList.toggle('picked', el === li);
      drawTimeline();
    });
    return li;
  }

  // ---- changing the document ----
  /** After any change: order by start, draw, and save. A change the server refuses is undone by reading its copy back. */
  function commit(record = true): void {
    player.stop();
    doc.clips = doc.clips
      .map((c, i) => ({ c, i }))
      .sort((a, b) => a.c.at - b.c.at || a.i - b.i)
      .map((x) => x.c);
    if (doc.clips.length === 0) doc.sampleRate = 0;
    const now = JSON.stringify(doc);
    if (record && now !== committed) {
      undone.push(committed);
      if (undone.length > 200) undone.shift();
      redone.length = 0;
    }
    committed = now;
    showHistory();
    render();
    const snapshot = JSON.parse(now) as MixDoc;
    saving = saving
      .then(() => api.saveMix(snapshot))
      .then(
        () => undefined,
        async (err: unknown) => {
          await reload();
          say(body.hidden ? fallbackStatus : status, message(err), 'error');
        },
      );
  }

  function showHistory(): void {
    undoButton.disabled = undone.length === 0;
    redoButton.disabled = redone.length === 0;
  }

  /** Go one state back (or forward again): the state left behind goes on the other pile. */
  function step(from: string[], to: string[], word: string): void {
    const state = from.pop();
    if (state === undefined) return;
    to.push(committed);
    const next = JSON.parse(state) as MixDoc;
    doc = { ...next, clips: next.clips.filter((c) => sources.has(c.sourceId)) };
    committed = state;
    if (picked && !doc.clips.some((c) => c.id === picked)) picked = null;
    commit(false);
    say(doc.clips.length ? status : fallbackStatus, `${word}. The mix has ${doc.clips.length} ${doc.clips.length === 1 ? 'clip' : 'clips'}.`);
  }

  const fallbackStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  // The mix panel is always on the page, so the suggestions for every loudness field live here.
  panel.append(fallbackStatus, loudnessPresets());

  function crossfadeWith(prev: MixClip, c: MixClip): void {
    const asked = Number(crossfade.value);
    if (!(asked >= 1 && asked <= MAX_FADE_MS)) {
      crossfade.setAttribute('aria-invalid', 'true');
      say(status, `The crossfade length must be between 1 and ${MAX_FADE_MS} ms.`, 'error');
      return;
    }
    crossfade.removeAttribute('aria-invalid');
    // A crossfade cannot be longer than either clip.
    const longest = Math.floor((Math.min(framesOf(prev), framesOf(c)) * 1000) / rate());
    const ms = Math.max(1, Math.min(asked, longest));
    const overlap = msToFrames(ms, rate());
    prev.fadeOutMs = ms;
    c.fadeInMs = ms;
    c.at = Math.max(0, endOf(prev) - overlap);
    commit();
    say(status, `${ms < asked ? `The shorter clip is only ${longest} ms long, so the crossfade is ${ms} ms. ` : ''}The two clips overlap by ${count(overlap)} frames (${ms} ms): the first fades out while the second fades in.`);
  }

  function newId(): string {
    for (;;) {
      const id = `c${Math.random().toString(36).slice(2, 10)}`;
      if (!doc.clips.some((c) => c.id === id)) return id;
    }
  }

  function full(): boolean {
    if (doc.clips.length < MAX_MIX_CLIPS) return false;
    say(status, `A mix holds at most ${MAX_MIX_CLIPS} clips.`, 'error');
    return true;
  }

  function duplicate(c: MixClip): void {
    if (full()) return;
    const copy = { ...c, id: newId(), at: total() };
    doc.clips.push(copy);
    picked = copy.id;
    say(status, '');
    commit();
  }

  /** Cut a clip in two at the playhead. The halves keep the clip's settings; the cut itself gets no fade. */
  function split(c: MixClip): void {
    const pos = playhead - c.at;
    const length = c.end - c.start;
    if (!(pos > 0 && pos < framesOf(c)) || length < 2) {
      say(status, 'Put the playhead inside this clip first: the clip is cut where the playhead is.', 'error');
      return;
    }
    if (full()) return;
    const sr = sourceOf(c).media!.sampleRate;
    // Source frames played before the playhead.
    const before = Math.max(1, Math.min(length - 1, Math.round((pos * sr * c.speed) / rate())));
    const second: MixClip = { ...c, id: newId(), at: c.at + clipFrames(before, sr, rate(), c.speed), fadeInMs: 0 };
    if (c.reverse) {
      second.end = c.end - before;
      c.start = second.end;
    } else {
      second.start = c.start + before;
      c.end = second.start;
    }
    c.fadeOutMs = 0;
    doc.clips.push(second);
    picked = second.id;
    commit();
    const exact = sr === rate() && c.speed === 1 && c.pitch === 0;
    say(status, `Cut in two at ${time(second.at)}.${exact ? ' Together the two clips hold the same frames as before.' : ' Each half is now resampled or stretched on its own, so the samples around the cut can differ slightly from before.'}`);
  }

  function remove(c: MixClip): void {
    doc.clips = doc.clips.filter((x) => x !== c);
    if (picked === c.id) picked = null;
    if (!doc.clips.some((x) => sourceOf(x).media!.sampleRate === rate()) && doc.clips[0]) {
      // The rate came from the removed clip's source: take the first remaining clip's, and carry positions over.
      const next = sourceOf(doc.clips[0]).media!.sampleRate;
      for (const x of doc.clips) x.at = rescaleFrame(x.at, rate(), next);
      playhead = rescaleFrame(playhead, rate(), next);
      doc.sampleRate = next;
    }
    say(status, '');
    commit();
  }

  rateSelect.addEventListener('change', () => {
    const next = Number(rateSelect.value);
    for (const c of doc.clips) c.at = rescaleFrame(c.at, rate(), next);
    playhead = rescaleFrame(playhead, rate(), next);
    doc.sampleRate = next;
    commit();
    say(status, `The mix is now ${count(next)} Hz. Each clip starts at the frame nearest to where it was.`);
  });
  masterGain.addEventListener('change', () => {
    const v = masterGain.value.trim() === '' ? NaN : Number(masterGain.value);
    if (!(v >= GAIN_MIN_DB && v <= GAIN_MAX_DB)) {
      masterGain.setAttribute('aria-invalid', 'true');
      say(status, `The mix gain must be between ${GAIN_MIN_DB} and ${GAIN_MAX_DB} dB.`, 'error');
      return;
    }
    masterGain.removeAttribute('aria-invalid');
    say(status, '');
    doc.masterGainDb = v;
    commit();
  });
  avoidBox.addEventListener('change', () => {
    doc.avoidClipping = avoidBox.checked;
    commit();
  });
  loudnessInput.addEventListener('change', () => {
    const target = loudnessOf(loudnessInput);
    if (target === undefined) {
      say(status, `A loudness target must be between ${LOUDNESS_MIN} and ${LOUDNESS_MAX} LUFS, or empty to leave the level as it is.`, 'error');
      return;
    }
    say(status, '');
    doc.loudnessTarget = target;
    commit();
  });

  bpmInput.addEventListener('change', () => {
    bpmInput.removeAttribute('aria-invalid');
    if (bpmInput.value.trim() === '' && bpmInput.validity.valid) {
      doc.bpm = null;
      say(status, '');
      return commit();
    }
    const v = Number(bpmInput.value);
    if (!(v >= BPM_MIN && v <= BPM_MAX)) {
      bpmInput.setAttribute('aria-invalid', 'true');
      say(status, `The tempo of a mix must be between ${BPM_MIN} and ${BPM_MAX} beats per minute, or empty for none.`, 'error');
      return;
    }
    doc.bpm = v;
    commit();
    say(status, `The mix is at ${v} BPM: beat lines are drawn from its start, and a dragged clip takes the frame of a beat it comes near.`);
  });

  /**
   * Make a clip's tempo the mix's by changing its speed, and move it so that its first beat falls on a
   * beat of the mix. The first clip synced gives the mix its tempo when it has none.
   */
  function syncTempo(c: MixClip): void {
    const src = sourceOf(c);
    const n = doc.clips.indexOf(c) + 1;
    const grid = src.grid;
    if (!grid) {
      say(status, `“${src.title}” has no beat grid. Open it with “Show in source”, press “Detect tempo” or type its tempo, then sync again.`, 'error');
      return;
    }
    const gaveTempo = doc.bpm === null;
    const bpm = doc.bpm ?? Math.round(grid.bpm * 100) / 100;
    const speed = bpm / grid.bpm;
    if (!(speed >= SPEED_MIN && speed <= SPEED_MAX)) {
      say(status, `Clip ${n} is at ${grid.bpm.toFixed(2)} BPM; reaching ${bpm} BPM would need ${percent(speed)} of its speed, outside ${SPEED_MIN * 100} to ${SPEED_MAX * 100}%. If its tempo was found at half or double, correct it in the source first.`, 'error');
      return;
    }
    const sr = src.media!.sampleRate;
    if (c.end - c.start > MAX_STRETCH_SECONDS * sr && speed !== 1) {
      say(status, `Clip ${n} holds more than ${MAX_STRETCH_SECONDS / 60} minutes of its source, the most a clip with a changed speed can hold. Split it first.`, 'error');
      return;
    }
    doc.bpm = bpm;
    c.speed = speed;
    let moved = '';
    if (!c.reverse) {
      // Where the clip's first beat is heard, counted from the clip's start, in frames of the mix.
      const first = beatFrame(grid, sr, firstBeatFrom(grid, sr, c.start));
      const offset = ((first - c.start) * rate()) / (sr * speed);
      const beat = beatPeriod(bpm, rate());
      let k = Math.round((c.at + offset) / beat);
      if (k * beat - offset < 0) k++;
      const at = Math.max(0, Math.round(k * beat - offset));
      const by = at - c.at;
      c.at = at;
      moved = by === 0 ? ' Its beats already fell on the mix’s.' : ` It was moved ${Math.abs((by * 1000) / rate()).toFixed(1)} ms ${by > 0 ? 'later' : 'earlier'} so that its beats fall on the mix’s.`;
    } else moved = ' A reversed clip is not moved onto the beat.';
    commit();
    say(status, `${gaveTempo ? `The mix takes its tempo from this clip: ${bpm} BPM. ` : ''}Clip ${doc.clips.indexOf(c) + 1} plays at ${percent(speed)} of its speed (${grid.bpm.toFixed(2)} to ${bpm} BPM).${moved}`);
  }

  /** Give every other clip the loudness of the picked one, by changing its gain. */
  async function matchLoudness(): Promise<void> {
    if (doc.clips.length < 2) {
      say(status, 'There is one clip: nothing to match it with.');
      return;
    }
    matchButton.disabled = true;
    say(status, 'Measuring the loudness of each clip…');
    try {
      await saving;
      const before = committed;
      const found = new Map((await api.clipLoudness(JSON.parse(before) as MixDoc)).map((f) => [f.id, f.lufs]));
      if (committed !== before) {
        say(status, 'The mix changed while it was being measured; nothing was matched.');
        return;
      }
      const model = doc.clips.find((c) => c.id === picked) ?? doc.clips[0]!;
      const number = (c: MixClip) => doc.clips.indexOf(c) + 1;
      const want = found.get(model.id) ?? null;
      if (want === null) {
        say(status, `Clip ${number(model)} is shorter than 0.4 s or too quiet for its loudness to be measured, so the others cannot be matched to it. Pick another clip first.`, 'error');
        return;
      }
      const changed: string[] = [];
      const skipped: number[] = [];
      const short: number[] = [];
      for (const c of doc.clips) {
        if (c === model) continue;
        const has = found.get(c.id) ?? null;
        if (has === null) {
          skipped.push(number(c));
          continue;
        }
        const asked = Math.round((c.gainDb + want - has) * 10) / 10;
        const gain = Math.max(GAIN_MIN_DB, Math.min(GAIN_MAX_DB, asked));
        if (gain !== asked) short.push(number(c));
        if (gain !== c.gainDb) changed.push(`clip ${number(c)} ${db(gain - c.gainDb)}`);
        c.gainDb = gain;
      }
      commit();
      say(
        status,
        `Matched to clip ${number(model)} at ${lufs(want)}. ${changed.length ? `Gain changed: ${changed.join(', ')}.` : 'No gain had to change.'}` +
          (skipped.length ? ` Not measurable (shorter than 0.4 s or too quiet), left alone: clip ${skipped.join(', ')}.` : '') +
          (short.length ? ` The gain limit stopped clip ${short.join(', ')} short of it.` : ''),
      );
    } catch (err) {
      say(status, message(err), 'error');
    } finally {
      matchButton.disabled = false;
    }
  }

  // ---- playing ----
  async function play(): Promise<void> {
    if (total() / rate() > MAX_PREVIEW_SECONDS) {
      say(status, `A mix can be played here up to ${MAX_PREVIEW_SECONDS / 60} minutes. Export it to hear a longer one.`);
      return;
    }
    o.onPlay();
    say(status, 'Rendering the mix…');
    try {
      await saving;
      const render = await player.play(JSON.parse(JSON.stringify(doc)) as MixDoc, playhead);
      if (render) say(status, `Playing the mix as an export will hold it. ${levelNote(render)}${render.masterGainDb !== 0 ? ` Mix gain ${db(render.masterGainDb)}.` : ''} ${mixLoudnessNote(render)}`.trim());
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) say(status, message(err), 'error');
    }
  }

  async function togglePlay(): Promise<void> {
    if (player.playing) {
      playhead = Math.min(player.position() ?? playhead, total());
      player.stop();
      showPlayhead(playhead);
      return;
    }
    if (playhead >= total()) playhead = 0;
    await play();
  }

  player.onChange = (playing) => {
    playButton.textContent = playing ? 'Stop mix' : 'Play mix';
    if (!playing) {
      showPlayhead(playhead);
      return;
    }
    const tick = () => {
      const pos = player.position();
      if (pos === null) return;
      showPlayhead(pos);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  // ---- exporting ----
  async function doExport(): Promise<void> {
    exportButton.disabled = true;
    say(exportStatus, 'Rendering, encoding and checking the file…');
    try {
      await saving;
      const result = await api.exportMix({ mix: doc, format: formatSelect.value as FormatId, quality: qualitySelect.value, name: nameInput.value });
      say(exportStatus, '');
      results.prepend(resultCard(result));
    } catch (err) {
      say(exportStatus, message(err), 'error');
    } finally {
      exportButton.disabled = false;
    }
  }

  function resultCard(r: MixExportResult): HTMLElement {
    const verdict = mixVerdict(r);
    const resampled = r.clips.filter((c) => c.resampledFrames !== null || c.stretchedBy !== 1);
    return h(
      'article',
      { class: `result ${verdict.level}` },
      h('h4', {}, r.filename),
      h(
        'p',
        { class: 'meta' },
        `${formatTime(r.frames, r.sampleRate)} · ${r.clips.length} ${r.clips.length === 1 ? 'clip' : 'clips'} · ${count(r.sampleRate)} Hz, ${channelsLabel(r.channels)} · ${FORMATS[r.format].label} ${FORMATS[r.format].qualities.find((q) => q.id === r.quality)?.label ?? ''} · ${bytes(r.bytes)}${r.masterGainDb !== 0 ? ` · mix gain ${db(r.masterGainDb)}` : ''}`,
      ),
      h('p', { class: 'verdict' }, verdict.text),
      mixLoudnessNote(r) && h('p', { class: 'meta loudness' }, mixLoudnessNote(r)),
      resampled.length > 0 &&
        h(
          'ul',
          { class: 'meta resampled' },
          ...resampled.map((c) =>
            h(
              'li',
              {},
              c.speed === 1 && c.pitch === 0
                ? `“${c.title}” was resampled from ${count(c.sourceSampleRate)} Hz: ${count(c.end - c.start)} source frames became ${count(c.frames)} frames of the mix${c.resampledFrames === c.frames ? '' : ` (ffmpeg’s resampler produced ${count(c.resampledFrames!)}; ${c.resampledFrames! > c.frames ? 'the extra was dropped' : 'the rest is silence'})`}.`
                : `“${c.title}” plays at ${percent(c.speed)} of its speed${c.pitch !== 0 ? `, ${Math.abs(c.pitch)} semitones ${c.pitch > 0 ? 'up' : 'down'}` : ''}: ${count(c.end - c.start)} source frames became ${count(c.frames)} frames of the mix${c.resampledFrames !== null ? ', resampled by ffmpeg' : ''}${c.stretchedBy !== 1 ? `${c.resampledFrames !== null ? ' and' : ','} time-stretched to ${percent(c.stretchedBy)} speed` : ''}. Its samples are no longer those of the source.`,
            ),
          ),
        ),
      h('audio', { controls: true, preload: 'metadata', crossorigin: HOSTED && 'anonymous', src: api.mixExportUrl(r.id) }),
      h(
        'div',
        { class: 'row' },
        h(
          'a',
          {
            class: 'button primary',
            href: api.mixExportUrl(r.id, true),
            download: r.filename,
            onclick: (ev: Event) => {
              ev.preventDefault();
              api.mixExportBlob(r.id).then(
                (blob) => saveBlob(blob, r.filename),
                (err: unknown) => say(exportStatus, message(err), 'error'),
              );
            },
          },
          'Download',
        ),
        h('details', {}, h('summary', {}, 'SHA-256'), h('code', {}, r.sha256)),
      ),
    );
  }

  // ---- mixes saved under a name ----
  async function showSaved(pick?: string): Promise<void> {
    try {
      const list = await api.savedMixes();
      const was = pick ?? savedSelect.value;
      clear(savedSelect);
      append(savedSelect, ...(list.length ? list.map((s) => h('option', { value: s.id }, `${s.name} (${s.clips} ${s.clips === 1 ? 'clip' : 'clips'})`)) : [h('option', { value: '' }, 'No saved mixes')]));
      if (list.some((s) => s.id === was)) savedSelect.value = was;
      savedSelect.disabled = loadButton.disabled = deleteSavedButton.disabled = list.length === 0;
    } catch (err) {
      say(savedStatus, message(err), 'error');
    }
  }
  const pickedName = () => savedSelect.selectedOptions[0]?.textContent?.replace(/ \(\d+ clips?\)$/, '') ?? '';

  async function saveAs(): Promise<void> {
    const name = cleanName(saveName.value);
    if (name === null) {
      saveName.setAttribute('aria-invalid', 'true');
      say(savedStatus, `Give the mix a name of 1 to ${MAX_NAME_LENGTH} characters.`, 'error');
      return;
    }
    saveName.removeAttribute('aria-invalid');
    if (doc.clips.length === 0) return say(savedStatus, 'The mix is empty: there is nothing to save.', 'error');
    try {
      await saving;
      const kept = await api.saveMixAs(name, JSON.parse(committed) as MixDoc);
      await showSaved(kept.id);
      say(savedStatus, `Saved as “${kept.name}” with ${kept.clips} ${kept.clips === 1 ? 'clip' : 'clips'}. Later changes are not part of it until it is saved again under that name.`);
    } catch (err) {
      say(savedStatus, message(err), 'error');
    }
  }

  async function loadSaved(): Promise<void> {
    const id = savedSelect.value;
    if (!id) return;
    try {
      await saving;
      const before = committed;
      const hadClips = doc.clips.length > 0;
      const loaded = await api.loadSavedMix(id);
      await reload();
      // The mix that was here is one Undo away.
      if (hadClips && before !== committed) {
        undone.push(before);
        showHistory();
      }
      saveName.value = loaded.name;
      say(
        savedStatus,
        `Loaded “${loaded.name}”.${loaded.dropped ? ` ${loaded.dropped} of its clips ${loaded.dropped === 1 ? 'was' : 'were'} left out: ${loaded.dropped === 1 ? 'its source is' : 'their sources are'} no longer loaded.` : ''}${hadClips && before !== committed ? ' The mix that was here can be brought back with Undo.' : ''}`,
      );
    } catch (err) {
      say(savedStatus, message(err), 'error');
      void showSaved();
    }
  }

  async function deleteSaved(): Promise<void> {
    const id = savedSelect.value;
    if (!id) return;
    const name = pickedName();
    try {
      await api.deleteSavedMix(id);
      say(savedStatus, `The saved mix “${name}” was deleted. The mix being worked on is untouched.`);
    } catch (err) {
      say(savedStatus, message(err), 'error');
    }
    await showSaved();
  }

  // ---- the outside ----
  async function reload(): Promise<void> {
    player.stop();
    try {
      const [list, saved] = await Promise.all([api.sources(), api.mix()]);
      sources = new Map(list.filter((s) => s.state === 'ready' && s.media).map((s) => [s.id, s]));
      // A clip whose source this page cannot see cannot be drawn; the server holds the same rule.
      doc = { ...saved, clips: saved.clips.filter((c) => sources.has(c.sourceId)) };
      if (picked && !doc.clips.some((c) => c.id === picked)) picked = null;
      // What the server holds is the new starting point: earlier states may name sources that are gone.
      committed = JSON.stringify(doc);
      undone.length = 0;
      redone.length = 0;
      showHistory();
      say(fallbackStatus, '');
      render();
      void showSaved();
    } catch (err) {
      say(fallbackStatus, message(err), 'error');
    }
  }

  async function add(source: SourceInfo, start: number, end: number): Promise<string> {
    await saving;
    if (source.media!.channels > 2) throw new ApiError(`“${source.title}” has ${source.media!.channels} channels; a mix takes mono and stereo sources.`);
    if (doc.clips.length >= MAX_MIX_CLIPS) throw new ApiError(`A mix holds at most ${MAX_MIX_CLIPS} clips.`);
    sources.set(source.id, source);
    if (doc.clips.length === 0) doc = { ...doc, sampleRate: source.media!.sampleRate, clips: [] };
    const clip: MixClip = { id: newId(), sourceId: source.id, start, end, at: total(), gainDb: 0, fadeInMs: 0, fadeOutMs: 0, pan: 0, reverse: false, speed: 1, pitch: 0 };
    doc.clips.push(clip);
    picked = clip.id;
    if (!nameEdited && doc.clips.length === 1) nameInput.value = `${source.title} mix`;
    say(status, '');
    commit();
    return `Added to the mix as clip ${doc.clips.indexOf(clip) + 1}, starting at ${time(clip.at)}.`;
  }

  return {
    panel,
    add,
    reload,
    sourceChanged: (source) => {
      if (sources.has(source.id)) sources.set(source.id, source);
    },
    stop: () => player.stop(),
  };
}
