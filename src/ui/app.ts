/** The page: load a source, choose a range, export it or add it to the mix. */
import { api, API_BASE, ApiError, HOSTED, Unreachable } from '../api.ts';
import { Player } from '../player.ts';
import { MAX_STEM_SECONDS, STEM_CHOICES, STEM_INSTALL, STEM_NAMES, STEM_RATE, cleanName, COOKIE_BROWSERS, FORMATS, FORMAT_IDS, LOUDNESS_MAX, LOUDNESS_MIN, MAX_NAME_LENGTH, MAX_PREVIEW_SECONDS, MAX_SAVED_RANGES, type CookieBrowser, type ExportResult, type FormatId, type SourceInfo, type StemChoice, type StemJob } from '../../shared/protocol.ts';
import { beatFrame, beatPeriod, BEATS_PER_BAR_MAX, BPM_MAX, BPM_MIN, nearestBeat, type BeatGrid } from '../../shared/beats.ts';
import { formatTime, formatTimeForName, parseTime, usToFrame } from '../../shared/time.ts';
import { append, bytes, channelsLabel, clear, count, h, loudnessOf, saveBlob } from './dom.ts';
import { mountMix } from './mix.ts';
import { exportVerdict, hostOf, loudnessNote, roundingBound, sourceNote } from './verdict.ts';
import { Waveform, type Selection } from './waveform.ts';

const STATE_TEXT: Record<SourceInfo['state'], string> = {
  fetching: 'Downloading the audio with yt-dlp',
  probing: 'Reading the file',
  decoding: 'Decoding to samples',
  indexing: 'Drawing the waveform',
  ready: 'Ready',
  error: 'Failed',
};

export async function mount(root: HTMLElement): Promise<void> {
  let source: SourceInfo | null = null;
  let sel: Selection | null = null;
  /** Where "Play" starts: a frame. */
  let playhead = 0;
  let loading: { id: string } | null = null;
  let nameEdited = false;
  const player = new Player();

  // ---- source panel ----
  const urlInput = h('input', { type: 'url', id: 'url', name: 'url', placeholder: 'https://…', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'url-hint' });
  const loadButton = h('button', { type: 'submit', class: 'primary' }, 'Load');
  const fileInput = h('input', { type: 'file', accept: 'audio/*,video/*', hidden: true, 'aria-label': 'Audio or video file' });
  const cookieSelect = h('select', { id: 'cookies' }, h('option', { value: '' }, 'No, the link is public'), ...COOKIE_BROWSERS.map((b) => h('option', { value: b }, `Yes, use my ${b[0]!.toUpperCase()}${b.slice(1)} login`)));
  const sourceStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const recent = h('div', { class: 'recent' });

  const sourcePanel = h(
    'section',
    { class: 'panel', 'aria-labelledby': 'source-h' },
    h('h2', { id: 'source-h' }, 'Source'),
    h(
      'form',
      {
        class: 'url-row',
        onsubmit: (ev: Event) => {
          ev.preventDefault();
          void loadUrl();
        },
      },
      h('label', { for: 'url' }, 'Link'),
      urlInput,
      loadButton,
    ),
    h('p', { class: 'hint', id: 'url-hint' }, 'A YouTube link, or any page or direct media link yt-dlp can read. The download is made by yt-dlp on this computer.'),
    h(
      'div',
      { class: 'row' },
      h('button', { type: 'button', onclick: () => fileInput.click() }, 'Choose a file…'),
      h('span', { class: 'hint' }, 'or drop an audio or video file anywhere on this page.'),
      fileInput,
    ),
    h(
      'details',
      {},
      h('summary', {}, 'The link needs my login'),
      h(
        'div',
        { class: 'row' },
        h('label', { for: 'cookies' }, 'Signed in?'),
        cookieSelect,
      ),
      h('p', { class: 'hint' }, 'For a link you can open only when signed in. yt-dlp then reads that browser’s cookies for the site, on this computer; macOS may ask for permission. Streams protected by DRM cannot be loaded.'),
    ),
    sourceStatus,
    recent,
  );

  // ---- editor panel ----
  const title = h('h2', { id: 'editor-h' });
  const facts = h('p', { class: 'facts' });
  const overview = h('canvas', { class: 'overview', 'aria-label': 'Overview of the whole source. Click or drag to move the detail view.' });
  const detail = h('canvas', { class: 'detail', 'aria-label': 'Waveform. Drag to select a range, drag an edge to adjust it, click to place the playhead.' });
  const hover = h('span', { class: 'readout' });
  const playheadOut = h('span', { class: 'readout' });
  const gainOut = h('span', { class: 'unit' });
  const showGain = (g: number) => (gainOut.textContent = g === 1 ? '' : `drawn ${g}× taller`);
  const playButton = h('button', { type: 'button', class: 'primary', onclick: () => togglePlay() }, 'Play');
  const playSelButton = h('button', { type: 'button', onclick: () => void playSelection() }, 'Play selection');
  const loopBox = h('input', { type: 'checkbox', id: 'loop' });
  const firstButton = h('button', { type: 'button', onclick: () => void playEdge('first') }, 'First second');
  const lastButton = h('button', { type: 'button', onclick: () => void playEdge('last') }, 'Last second');
  const editorStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const exact = h('p', { class: 'exact' });

  const field = (id: string, label: string) => h('input', { type: 'text', id, class: 'time', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', 'aria-label': label });
  const startInput = field('start', 'Start time');
  const endInput = field('end', 'End time');
  const lengthInput = field('length', 'Length');

  const nudges = (edge: 'start' | 'end') =>
    h(
      'div',
      { class: 'nudges' },
      ...[-100, -10, -1, 1, 10, 100].map((ms) =>
        h('button', { type: 'button', class: 'small', title: `Move the ${edge} by ${ms > 0 ? '+' : '−'}${Math.abs(ms)} ms`, 'aria-label': `${edge} ${ms > 0 ? 'plus' : 'minus'} ${Math.abs(ms)} milliseconds`, onclick: () => nudge(edge, ms) }, `${ms > 0 ? '+' : '−'}${Math.abs(ms)}`),
      ),
      h('span', { class: 'unit' }, 'ms'),
    );
  const edgeTools = (edge: 'start' | 'end') =>
    h(
      'div',
      { class: 'edge-tools' },
      h('button', { type: 'button', class: 'small', title: `Set the ${edge} to the playhead (${edge === 'start' ? 'I' : 'O'})`, onclick: () => setEdgeToPlayhead(edge) }, 'At playhead'),
      h('button', { type: 'button', class: 'small', title: 'Move to the nearest point where the wave crosses zero, which avoids a click', onclick: () => void snapZero(edge) }, 'Zero crossing'),
      h('button', { type: 'button', class: 'small', title: 'Move to the nearest beat of the grid below', 'aria-label': `Move the ${edge} to the nearest beat`, onclick: () => snapBeat(edge) }, 'Nearest beat'),
      h('button', { type: 'button', class: 'small', title: 'Zoom in on this edge', onclick: () => sel && wave.zoomToFrame(edge === 'start' ? sel.start : sel.end) }, 'Zoom here'),
    );

  // ---- tempo ----
  const bpmInput = h('input', { type: 'number', id: 'bpm', min: BPM_MIN, max: BPM_MAX, step: 0.01, placeholder: 'none', 'aria-label': 'Tempo in beats per minute' });
  const anchorInput = h('input', { type: 'text', id: 'bar-one', class: 'time', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Time of the first beat of a bar' });
  const perBarInput = h('input', { type: 'number', id: 'beats-per-bar', min: 1, max: BEATS_PER_BAR_MAX, step: 1, value: 4, 'aria-label': 'Beats in a bar' });
  const snapBox = h('input', { type: 'checkbox', id: 'snap-beats', checked: true });
  const detectButton = h('button', { type: 'button', title: 'Estimate the tempo of the selected range from where its notes and drum hits begin', onclick: () => void detectTempo() }, 'Detect tempo');
  const tempoStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const tempoPanel = h(
    'div',
    { class: 'tempo' },
    h('h3', {}, 'Tempo and beats'),
    h(
      'div',
      { class: 'tempo-row' },
      detectButton,
      h('label', { class: 'tempo-field' }, h('span', {}, 'Tempo (BPM)'), bpmInput),
      h('label', { class: 'tempo-field' }, h('span', {}, 'A bar starts at'), anchorInput),
      h('label', { class: 'tempo-field narrow' }, h('span', {}, 'Beats per bar'), perBarInput),
      h('label', { class: 'check', for: 'snap-beats' }, snapBox, 'Snap to beats'),
    ),
    h(
      'div',
      { class: 'edge-tools' },
      h('button', { type: 'button', class: 'small', title: 'The beat was found at half its speed: double the tempo', onclick: () => scaleTempo(2) }, 'Tempo ×2'),
      h('button', { type: 'button', class: 'small', title: 'The beat was found at twice its speed: halve the tempo', onclick: () => scaleTempo(0.5) }, 'Tempo ÷2'),
      h('button', { type: 'button', class: 'small', title: 'Put the first beat of a bar on the start of the selection', onclick: () => anchorAtStart() }, 'Bar starts at selection start'),
      ...[1, 2, 4, 8].map((n) => h('button', { type: 'button', class: 'small', title: `Make the selection ${n} ${n === 1 ? 'bar' : 'bars'} long from its start`, 'aria-label': `Make the selection ${n} ${n === 1 ? 'bar' : 'bars'} long`, onclick: () => setBars(n) }, `${n} ${n === 1 ? 'bar' : 'bars'}`)),
      h('button', { type: 'button', class: 'small', title: 'Remove the beat grid from this source', onclick: () => void applyGrid(null, 'The beat grid was removed.') }, 'Clear grid'),
    ),
    h('p', { class: 'hint' }, 'A beat grid is an aid for placing edges. It assumes one steady tempo: check its lines against the wave, and type the tempo if you know it. With “Snap to beats”, a dragged edge takes the frame of a beat it comes near; hold Alt to place it freely.'),
    tempoStatus,
  );

  // ---- saved ranges ----
  const rangeName = h('input', { type: 'text', id: 'range-name', maxlength: MAX_NAME_LENGTH, autocomplete: 'off', placeholder: 'Chorus, drum break, …', 'aria-label': 'Name for the selected range' });
  const rangeList = h('ul', { class: 'ranges' });
  const rangeStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const rangesPanel = h(
    'div',
    { class: 'saved-ranges' },
    h('h3', {}, 'Saved ranges'),
    h(
      'form',
      {
        class: 'tempo-row',
        onsubmit: (ev: Event) => {
          ev.preventDefault();
          void saveRange();
        },
      },
      h('label', { class: 'tempo-field wide' }, h('span', {}, 'Name'), rangeName),
      h('button', { type: 'submit' }, 'Save range'),
    ),
    rangeList,
    rangeStatus,
  );

  // ---- stems ----
  const stemChoice = h('select', { id: 'stem-choice', 'aria-label': 'What to separate into' }, ...Object.entries(STEM_CHOICES).map(([id, c]) => h('option', { value: id }, c.label)));
  const stemButton = h('button', { type: 'button', onclick: () => void separate() }, 'Separate into stems');
  const stemStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const stemHint = h('p', { class: 'hint' });
  const stemsPanel = h('div', { class: 'stems' }, h('h3', {}, 'Stems'), h('div', { class: 'tempo-row' }, stemChoice, stemButton), stemHint, stemStatus);
  /** Whether the server found Demucs; null until it has answered. */
  let demucs: boolean | null = null;
  /** True while a separation is being followed. */
  let separating = false;

  const formatSelect = h('select', { id: 'format' }, ...FORMAT_IDS.map((f) => h('option', { value: f }, FORMATS[f].label)));
  const qualitySelect = h('select', { id: 'quality' });
  const formatNote = h('p', { class: 'hint' });
  const fadeIn = h('input', { type: 'number', id: 'fade-in', min: 0, max: 600000, step: 1, value: 0 });
  const fadeOut = h('input', { type: 'number', id: 'fade-out', min: 0, max: 600000, step: 1, value: 0 });
  const loudnessInput = h('input', { type: 'number', id: 'loudness', min: LOUDNESS_MIN, max: LOUDNESS_MAX, step: 0.1, placeholder: 'unchanged', list: 'loudness-presets', title: 'Empty leaves the level as it is. −14 is common for streaming, −16 for podcasts, −23 for broadcast.' });
  const nameInput = h('input', { type: 'text', id: 'name', autocomplete: 'off', spellcheck: 'false', oninput: () => (nameEdited = true) });
  const exportButton = h('button', { type: 'submit', class: 'primary' }, 'Export sample');
  const exportStatus = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const results = h('div', { class: 'results' });

  const editorPanel = h(
    'section',
    { class: 'panel editor', 'aria-labelledby': 'editor-h', hidden: true },
    title,
    facts,
    overview,
    detail,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { type: 'button', class: 'small', title: 'Zoom out (−)', onclick: () => wave.zoomAroundPlayhead(2) }, 'Zoom out'),
      h('button', { type: 'button', class: 'small', title: 'Zoom in (+)', onclick: () => wave.zoomAroundPlayhead(0.5) }, 'Zoom in'),
      h('button', { type: 'button', class: 'small', onclick: () => wave.fitAll() }, 'Whole source'),
      h('button', { type: 'button', class: 'small', onclick: () => sel && wave.fitRange(sel.start, sel.end) }, 'Fit selection'),
      h('button', { type: 'button', class: 'small', title: 'Draw the wave taller, to read quiet passages. The sound is not changed.', onclick: () => showGain(wave.scaleGain(2)) }, 'Taller'),
      h('button', { type: 'button', class: 'small', title: 'Draw the wave shorter', onclick: () => showGain(wave.scaleGain(0.5)) }, 'Shorter'),
      gainOut,
      hover,
    ),
    h(
      'div',
      { class: 'transport' },
      playButton,
      playSelButton,
      h('label', { class: 'check', for: 'loop' }, loopBox, 'Loop'),
      firstButton,
      lastButton,
      playheadOut,
    ),
    h(
      'div',
      { class: 'selection' },
      h('div', { class: 'edge' }, h('label', { for: 'start' }, 'Start'), startInput, nudges('start'), edgeTools('start')),
      h('div', { class: 'edge' }, h('label', { for: 'end' }, 'End'), endInput, nudges('end'), edgeTools('end')),
      h('div', { class: 'edge' }, h('label', { for: 'length' }, 'Length'), lengthInput, h('p', { class: 'hint' }, 'Changing the length moves the end.')),
    ),
    exact,
    tempoPanel,
    rangesPanel,
    stemsPanel,
    h(
      'div',
      { class: 'row' },
      h('button', { type: 'button', onclick: () => void addToMix() }, 'Add selection to mix'),
      h('span', { class: 'hint' }, 'Puts these frames at the end of the mix below, where clips are placed, overlapped and crossfaded.'),
    ),
    editorStatus,
    h(
      'form',
      {
        class: 'export',
        onsubmit: (ev: Event) => {
          ev.preventDefault();
          void doExport();
        },
      },
      h('h3', {}, 'Export'),
      h(
        'div',
        { class: 'export-grid' },
        h('label', { for: 'format' }, 'Format'),
        formatSelect,
        h('label', { for: 'quality' }, 'Quality'),
        qualitySelect,
        h('label', { for: 'fade-in' }, 'Fade in (ms)'),
        fadeIn,
        h('label', { for: 'fade-out' }, 'Fade out (ms)'),
        fadeOut,
        h('label', { for: 'loudness' }, 'Loudness target (LUFS)'),
        loudnessInput,
        h('label', { for: 'name' }, 'File name'),
        nameInput,
      ),
      formatNote,
      exportButton,
      exportStatus,
    ),
    results,
  );

  const mix = mountMix({
    onPlay: () => player.stop(),
    onShow: (info, start, end) => {
      if (source?.id !== info.id) open(info);
      else editorPanel.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      setSelection({ start, end });
      wave.fitRange(start, end);
    },
  });

  const footer = h('footer', {});
  clear(root);
  append(
    root,
    h(
      'header',
      { class: 'masthead' },
      h('img', { class: 'mark', src: `${import.meta.env.BASE_URL}favicon.svg`, alt: '', width: 44, height: 44 }),
      h('div', {}, h('h1', {}, 'Needledrop'), h('p', { class: 'tagline' }, 'Cut a sample out of a song, exact to one audio sample, and mix samples on a timeline.')),
    ),
    sourcePanel,
    editorPanel,
    mix.panel,
    h(
      'section',
      { class: 'panel keys', 'aria-labelledby': 'keys-h' },
      h('h2', { id: 'keys-h' }, 'Keys'),
      h(
        'dl',
        {},
        ...[
          ['Space', 'play or stop from the playhead'],
          ['Enter', 'play the selection'],
          ['I / O', 'set the start / end at the playhead'],
          ['← / →', 'move the playhead 1 s (Shift: 100 ms, Alt: 1 ms)'],
          ['+ / −', 'zoom in / out'],
          ['↑ / ↓ in a time box', 'change it by 1 ms (Shift: 10 ms, Alt: 100 ms)'],
          ['Shift-click the wave', 'move the nearer edge there'],
          ['Pinch or Ctrl-scroll', 'zoom at the pointer; scroll sideways to pan'],
        ].flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]),
      ),
    ),
    footer,
  );
  root.removeAttribute('aria-busy');

  const wave = new Waveform({
    detail,
    overview,
    peaks: (start, end, buckets, signal) => api.peaks(source!.id, start, end, buckets, signal),
    onSelect: (s) => setSelection(s),
    onSeek: (frame) => seek(frame),
    onHover: (frame) => {
      hover.textContent = frame === null || !source ? '' : `Pointer ${formatTime(frame, source.media!.sampleRate)}`;
    },
  });

  // ---- messages ----
  const say = (el: HTMLElement, text: string, kind: 'info' | 'error' | 'ok' = 'info') => {
    el.className = `status ${kind}`;
    el.textContent = text;
  };
  const message = (err: unknown) => (err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err));

  // ---- loading ----
  function setBusy(busy: boolean): void {
    loadButton.disabled = busy;
    urlInput.disabled = busy;
  }

  async function loadUrl(): Promise<void> {
    const url = urlInput.value.trim();
    if (!url) {
      say(sourceStatus, 'Paste a link first.', 'error');
      return;
    }
    await begin(() => api.addUrl(url, (cookieSelect.value || null) as CookieBrowser | null));
  }

  async function loadFile(file: File): Promise<void> {
    say(sourceStatus, `Copying ${file.name} to the local server…`);
    await begin(() => api.upload(file));
  }

  async function begin(start: () => Promise<SourceInfo>): Promise<void> {
    if (loading) return;
    setBusy(true);
    try {
      const info = await start();
      loading = { id: info.id };
      await follow(info.id);
    } catch (err) {
      say(sourceStatus, message(err), 'error');
    } finally {
      loading = null;
      setBusy(false);
    }
  }

  /** Poll a loading source until it is ready or has failed. */
  async function follow(id: string): Promise<void> {
    const bar = h('progress', { max: 1 });
    const text = h('span', {});
    const cancel = h('button', { type: 'button', class: 'small', onclick: () => void api.remove(id).catch(() => {}) }, 'Cancel');
    sourceStatus.className = 'status info';
    clear(sourceStatus);
    append(sourceStatus, text, bar, cancel);
    for (;;) {
      let info: SourceInfo;
      try {
        info = await api.source(id);
      } catch (err) {
        say(sourceStatus, err instanceof ApiError && /No such source/.test(err.message) ? 'Cancelled.' : message(err), 'error');
        return;
      }
      if (info.state === 'error') {
        say(sourceStatus, info.error ?? 'Loading failed.', 'error');
        void api.remove(id).catch(() => {});
        return;
      }
      if (info.state === 'ready') {
        say(sourceStatus, '');
        open(info);
        void refreshRecent();
        return;
      }
      const pct = info.progress === null ? '' : ` ${Math.floor(info.progress * 100)}%`;
      text.textContent = `${STATE_TEXT[info.state]}…${pct}`;
      if (info.progress === null) bar.removeAttribute('value');
      else bar.value = info.progress;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async function refreshRecent(): Promise<void> {
    let list: SourceInfo[];
    try {
      list = (await api.sources()).filter((s) => s.state === 'ready');
    } catch {
      return;
    }
    clear(recent);
    if (list.length === 0) return;
    const total = list.reduce((n, s) => n + s.diskBytes, 0);
    append(
      recent,
      h('h3', {}, 'Loaded sources'),
      h('p', { class: 'hint' }, `Decoded audio kept on this computer: ${bytes(total)}. Open one again without downloading, or delete it.`),
      h(
        'ul',
        {},
        ...list.map((s) =>
          h(
            'li',
            { class: s.id === source?.id ? 'current' : '' },
            h('span', { class: 'name' }, s.title),
            h('span', { class: 'meta' }, `${formatTime(s.frames, s.media!.sampleRate, 0)} · ${bytes(s.diskBytes)}`),
            h('button', { type: 'button', class: 'small', onclick: () => open(s) }, 'Open'),
            h(
              'button',
              {
                type: 'button',
                class: 'small danger',
                onclick: async () => {
                  try {
                    const { removedClips } = await api.remove(s.id);
                    if (source?.id === s.id) close();
                    say(sourceStatus, removedClips > 0 ? `Deleted “${s.title}”. ${removedClips === 1 ? 'The clip of it in the mix was' : `The ${removedClips} clips of it in the mix were`} removed too.` : '');
                  } catch (err) {
                    say(sourceStatus, message(err), 'error');
                  }
                  void mix.reload();
                  void refreshRecent();
                },
              },
              'Delete',
            ),
          ),
        ),
      ),
    );
  }

  // ---- editor ----
  function close(): void {
    player.setSource(null);
    source = null;
    sel = null;
    editorPanel.hidden = true;
  }

  function open(info: SourceInfo): void {
    const m = info.media!;
    source = info;
    playhead = 0;
    nameEdited = false;
    player.setSource(info.id, m.sampleRate, m.channels);
    editorPanel.hidden = false;
    title.textContent = info.title;
    clear(facts);
    const kbps = m.bitRate ? `, ${Math.round(m.bitRate / 1000)} kbit/s` : '';
    const from = info.origin.kind === 'url' ? hostOf(info.webpageUrl, info.origin.url) : info.origin.kind === 'stem' ? `the ${STEM_NAMES[info.origin.stem] ?? info.origin.stem} stem of “${info.origin.of}”, estimated by the model ${info.origin.model}` : `file ${info.origin.name}`;
    append(
      facts,
      `${info.uploader ? `${info.uploader} · ` : ''}${from} · ${m.codec.toUpperCase()}${m.bitsPerSample ? ` ${m.bitsPerSample}-bit` : ''}${kbps}, ${count(m.sampleRate)} Hz, ${channelsLabel(m.channels)} · ${formatTime(info.frames, m.sampleRate)} (${count(info.frames)} frames). `,
      h('span', { class: 'note' }, sourceNote(m)),
    );
    clear(results);
    say(editorStatus, '');
    say(exportStatus, '');
    // WAV and FLAC default to the source's own depth when it is 16-bit lossless; 24-bit otherwise.
    formatSelect.value = m.lossless ? 'flac' : 'mp3';
    fillQualities();
    wave.setSource(info.frames, m.sampleRate);
    rangeName.value = '';
    say(rangeStatus, '');
    showRanges();
    showStems();
    showGrid();
    say(tempoStatus, '');
    showGain(1);
    setSelection({ start: 0, end: info.frames });
    showPlayhead(0);
    void refreshRecent();
    editorPanel.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  function fillQualities(): void {
    const format = formatSelect.value as FormatId;
    const spec = FORMATS[format];
    clear(qualitySelect);
    append(qualitySelect, ...spec.qualities.map((q) => h('option', { value: q.id }, q.label)));
    const m = source?.media;
    qualitySelect.value = spec.lossless && m?.lossless && m.bitsPerSample !== null && m.bitsPerSample <= 16 ? '16' : spec.defaultQuality;
    const resample = format === 'opus' && m && m.sampleRate !== 48000 ? ` This source is ${count(m.sampleRate)} Hz, so it will be resampled.` : '';
    formatNote.textContent = spec.note + resample;
  }
  formatSelect.addEventListener('change', fillQualities);

  function rate(): number {
    return source!.media!.sampleRate;
  }

  function setSelection(next: Selection): void {
    if (!source) return;
    const start = Math.max(0, Math.min(Math.round(next.start), source.frames - 1));
    const end = Math.max(start + 1, Math.min(Math.round(next.end), source.frames));
    sel = { start, end };
    wave.setSelection(sel);
    const r = rate();
    startInput.value = formatTime(start, r);
    endInput.value = formatTime(end, r);
    lengthInput.value = formatTime(end - start, r);
    for (const el of [startInput, endInput, lengthInput]) el.removeAttribute('aria-invalid');
    const seconds = ((end - start) / r).toFixed(6);
    exact.textContent = `Frames ${count(start)} to ${count(end)} of ${count(source.frames)} at ${count(r)} Hz: ${count(end - start)} frames = ${seconds} s. A typed time is rounded to the nearest frame, at most ${roundingBound(r)} away.`;
    if (!nameEdited) nameInput.value = `${source.title} ${formatTimeForName(start, r)}-${formatTimeForName(end, r)}`;
    if (player.playing === 'clip') player.stop();
  }

  /** Read a time box into a frame, or mark it invalid. */
  function readField(input: HTMLInputElement): number | null {
    const us = parseTime(input.value);
    if (us === null) {
      input.setAttribute('aria-invalid', 'true');
      say(editorStatus, `“${input.value}” is not a time. Write it like 3:10, 3:10.250, 190.25 or 250ms.`, 'error');
      return null;
    }
    return usToFrame(us, rate());
  }

  function commit(which: 'start' | 'end' | 'length'): void {
    if (!source || !sel) return;
    const input = which === 'start' ? startInput : which === 'end' ? endInput : lengthInput;
    const frame = readField(input);
    if (frame === null) return;
    say(editorStatus, '');
    const total = source.frames;
    if (which === 'start') {
      if (frame >= total) return invalid(input, `The start must be before the end of the source (${formatTime(total, rate())}).`);
      // Moving the start past the end keeps the length, as far as the source allows.
      setSelection({ start: frame, end: frame >= sel.end ? Math.min(total, frame + (sel.end - sel.start)) : sel.end });
    } else if (which === 'end') {
      if (frame <= sel.start) return invalid(input, 'The end must be after the start.');
      if (frame > total) say(editorStatus, `The source ends at ${formatTime(total, rate())}; the end was set there.`);
      setSelection({ start: sel.start, end: frame });
    } else {
      if (frame < 1) return invalid(input, 'The length must be more than zero.');
      if (sel.start + frame > total) say(editorStatus, `The source ends at ${formatTime(total, rate())}; the end was set there.`);
      setSelection({ start: sel.start, end: sel.start + frame });
    }
  }

  function invalid(input: HTMLInputElement, text: string): void {
    input.setAttribute('aria-invalid', 'true');
    say(editorStatus, text, 'error');
  }

  /**
   * Move an edge by whole milliseconds on the millisecond grid: the shown time
   * changes by exactly `ms`, and repeated nudges do not drift off the grid.
   */
  function nudge(edge: 'start' | 'end', ms: number): void {
    if (!source || !sel) return;
    const r = rate();
    const current = edge === 'start' ? sel.start : sel.end;
    const frame = Math.round(((Math.round((current * 1000) / r) + ms) * r) / 1000);
    say(editorStatus, '');
    if (edge === 'start') setSelection({ start: Math.max(0, Math.min(frame, sel.end - 1)), end: sel.end });
    else setSelection({ start: sel.start, end: Math.min(source.frames, Math.max(frame, sel.start + 1)) });
  }

  // ---- stems ----
  function showStems(): void {
    stemButton.disabled = stemChoice.disabled = separating || demucs !== true || !source;
    stemHint.textContent =
      demucs === false
        ? `Separating needs Demucs, which is not installed. Install it with “${STEM_INSTALL}” and restart Needledrop.`
        : `A model (Demucs) on this computer estimates each part and loads it as a source of its own, at ${count(STEM_RATE)} Hz stereo. A stem is an estimate, not samples of the source. It runs on the processor and took about a fifth of the source's length where it was measured (an Apple M-series machine); sources up to ${MAX_STEM_SECONDS / 60} minutes.`;
  }

  async function separate(): Promise<void> {
    if (!source || separating) return;
    try {
      await followStems(await api.separate(source.id, stemChoice.value as StemChoice));
    } catch (err) {
      say(stemStatus, message(err), 'error');
    }
  }

  /** Show a separation until it ends. */
  async function followStems(job: StemJob): Promise<void> {
    separating = true;
    showStems();
    const bar = h('progress', { max: 1 });
    const text = h('span', {});
    const cancel = h('button', { type: 'button', class: 'small', onclick: () => void api.cancelStems(job.id).catch(() => {}) }, 'Cancel separation');
    stemStatus.className = 'status info';
    clear(stemStatus);
    append(stemStatus, text, bar, cancel);
    const of = (await api.source(job.sourceId).catch(() => null))?.title ?? 'a source';
    try {
      for (;;) {
        if (job.state === 'done' || job.state === 'error') break;
        text.textContent =
          job.state === 'preparing' ? `Preparing “${of}” for the model…` : job.state === 'loading' ? 'Loading the stems as sources…' : `Separating “${of}”… ${Math.floor((job.progress ?? 0) * 100)}%`;
        if (job.state === 'separating' && job.progress !== null && job.progress > 0) bar.value = job.progress;
        else bar.removeAttribute('value');
        await new Promise((r) => setTimeout(r, 400));
        try {
          job = await api.stemJob(job.id);
        } catch (err) {
          if (err instanceof ApiError && /No such separation/.test(err.message)) say(stemStatus, 'Cancelled.');
          else say(stemStatus, message(err), 'error');
          return;
        }
      }
      if (job.state === 'error') {
        if (job.error === 'Cancelled.') say(stemStatus, 'Cancelled.');
        else say(stemStatus, job.error ?? 'The separation failed.', 'error');
        return;
      }
      const sum = job.sumExact
        ? 'Added together, the stems give back what the model was given, sample for sample.'
        : job.residualDb === null
          ? ''
          : `Added together, the stems differ from what the model was given by ${job.residualDb.toFixed(1)} dB relative to it (measured).`;
      clear(stemStatus);
      stemStatus.className = 'status ok';
      append(
        stemStatus,
        h(
          'span',
          {},
          `${job.sources.length} stems of “${of}” are loaded as sources${job.seconds === null ? '' : ` (the model took ${job.seconds.toFixed(0)} s)`}. ${
            job.converted ? `The source was converted to ${count(STEM_RATE)} Hz stereo for the model, so a stem's frames are not the source's frames.` : 'Frame n of a stem is frame n of the source.'
          } ${sum}`,
        ),
        h(
          'span',
          { class: 'stem-open' },
          ...job.sources.map((s) => h('button', { type: 'button', class: 'small', 'aria-label': `Open the stem ${s.title}`, onclick: () => open(s) }, `Open ${STEM_NAMES[s.origin.kind === 'stem' ? s.origin.stem : ''] ?? s.title}`)),
        ),
      );
      void refreshRecent();
    } finally {
      separating = false;
      showStems();
    }
  }

  // ---- saved ranges ----
  function showRanges(): void {
    clear(rangeList);
    if (!source) return;
    const r = rate();
    const info = source;
    append(
      rangeList,
      ...info.ranges.map((range) =>
        h(
          'li',
          {},
          h('span', { class: 'name' }, range.name),
          h('span', { class: 'meta' }, `${formatTime(range.start, r)} to ${formatTime(range.end, r)} · ${formatTime(range.end - range.start, r)}`),
          h(
            'button',
            {
              type: 'button',
              class: 'small',
              'aria-label': `Select the range ${range.name}`,
              onclick: () => {
                setSelection(range);
                wave.fitRange(range.start, range.end);
                say(rangeStatus, `“${range.name}” is selected: frames ${count(range.start)} to ${count(range.end)}.`);
              },
            },
            'Select',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'small',
              'aria-label': `Add the range ${range.name} to the mix`,
              onclick: async () => {
                try {
                  say(rangeStatus, `“${range.name}”: ${await mix.add(info, range.start, range.end)}`);
                } catch (err) {
                  say(rangeStatus, message(err), 'error');
                }
              },
            },
            'Add to mix',
          ),
          h('button', { type: 'button', class: 'small danger', 'aria-label': `Delete the range ${range.name}`, onclick: () => void keepRanges(info.ranges.filter((x) => x.id !== range.id), `“${range.name}” was deleted. The audio is untouched.`) }, 'Delete'),
        ),
      ),
    );
  }

  /** Replace the open source's saved ranges and say `text` when they are kept. */
  async function keepRanges(ranges: SourceInfo['ranges'], text: string): Promise<void> {
    if (!source) return;
    const id = source.id;
    try {
      const info = await api.setRanges(id, ranges);
      if (source?.id !== id) return;
      source = info;
      mix.sourceChanged(info);
      showRanges();
      say(rangeStatus, text);
    } catch (err) {
      say(rangeStatus, message(err), 'error');
    }
  }

  async function saveRange(): Promise<void> {
    if (!source || !sel) return;
    const name = cleanName(rangeName.value);
    if (name === null) {
      rangeName.setAttribute('aria-invalid', 'true');
      say(rangeStatus, `Give the range a name of 1 to ${MAX_NAME_LENGTH} characters.`, 'error');
      return;
    }
    rangeName.removeAttribute('aria-invalid');
    if (source.ranges.length >= MAX_SAVED_RANGES) return say(rangeStatus, `A source keeps at most ${MAX_SAVED_RANGES} saved ranges. Delete one first.`, 'error');
    let id: string;
    do id = `r${Math.random().toString(36).slice(2, 10)}`;
    while (source.ranges.some((x) => x.id === id));
    const r = rate();
    await keepRanges([...source.ranges, { id, name, start: sel.start, end: sel.end }], `Saved “${name}”: ${formatTime(sel.start, r)} to ${formatTime(sel.end, r)} (frames ${count(sel.start)} to ${count(sel.end)}).`);
    rangeName.value = '';
  }

  // ---- tempo and beats ----
  /** Show the source's grid in the fields and on the wave. */
  function showGrid(): void {
    const g = source?.grid ?? null;
    // A field being typed in is left alone: an answer to an earlier change must not replace what is being written.
    const put = (el: HTMLInputElement, value: string) => {
      if (document.activeElement !== el) el.value = value;
    };
    put(bpmInput, g ? String(Math.round(g.bpm * 100) / 100) : '');
    put(anchorInput, g && source ? formatTime(g.anchor, rate()) : '');
    put(perBarInput, String(g?.beatsPerBar ?? 4));
    for (const el of [bpmInput, anchorInput, perBarInput]) el.removeAttribute('aria-invalid');
    wave.setGrid(g, snapBox.checked);
  }

  /** Keep a grid with the open source (null removes it) and say `text` when it is kept. */
  function applyGrid(grid: BeatGrid | null, text: string): Promise<void> {
    // One after another, so that the grid kept last is the one asked for last.
    gridSaves = gridSaves.then(async () => {
      if (!source) return;
      const id = source.id;
      try {
        const info = await api.setGrid(id, grid);
        if (source?.id !== id) return;
        source = info;
        mix.sourceChanged(info);
        showGrid();
        say(tempoStatus, text);
      } catch (err) {
        say(tempoStatus, message(err), 'error');
      }
    });
    return gridSaves;
  }
  let gridSaves: Promise<void> = Promise.resolve();

  const NO_GRID = 'There is no beat grid yet: press “Detect tempo”, or type a tempo.';

  async function detectTempo(): Promise<void> {
    if (!source || !sel) return;
    const id = source.id;
    const r = rate();
    detectButton.disabled = true;
    say(tempoStatus, 'Listening for the beat…');
    try {
      const found = await api.tempo(id, sel.start, sel.end);
      if (source?.id !== id) return;
      const span = `${formatTime(found.start, r)} to ${formatTime(found.end, r)}`;
      if (!found.estimate) {
        say(tempoStatus, `No steady beat was found in ${span}. Select a stretch of at least a few seconds with a regular pulse, or type the tempo.`, 'error');
        return;
      }
      const e = found.estimate;
      const sure = e.confidence >= 0.5 ? 'The pulse is clear' : e.confidence >= 0.2 ? 'The pulse is fairly clear' : 'The pulse is faint, so check this carefully';
      await applyGrid(
        { bpm: e.bpm, anchor: e.anchor, beatsPerBar: source.grid?.beatsPerBar ?? 4 },
        `Estimated ${e.bpm.toFixed(2)} BPM from ${span}. ${sure} (regularity ${e.confidence.toFixed(2)} of 1). Which beat starts a bar is not detected: set it with “Bar starts at selection start”. If the lines fall on every second beat, or between beats, use ×2 or ÷2.`,
      );
    } catch (err) {
      say(tempoStatus, message(err), 'error');
    } finally {
      detectButton.disabled = false;
    }
  }

  /** Read the three grid fields and keep what they say. An empty tempo removes the grid. */
  function commitGrid(): void {
    if (!source) return;
    for (const el of [bpmInput, anchorInput, perBarInput]) el.removeAttribute('aria-invalid');
    if (bpmInput.value.trim() === '' && bpmInput.validity.valid) {
      if (source.grid) void applyGrid(null, 'The beat grid was removed.');
      return;
    }
    const bpm = Number(bpmInput.value);
    if (!(bpm >= BPM_MIN && bpm <= BPM_MAX)) {
      bpmInput.setAttribute('aria-invalid', 'true');
      say(tempoStatus, `The tempo must be between ${BPM_MIN} and ${BPM_MAX} beats per minute.`, 'error');
      return;
    }
    const perBar = Number(perBarInput.value);
    if (!(Number.isInteger(perBar) && perBar >= 1 && perBar <= BEATS_PER_BAR_MAX)) {
      perBarInput.setAttribute('aria-invalid', 'true');
      say(tempoStatus, `A bar has between 1 and ${BEATS_PER_BAR_MAX} beats.`, 'error');
      return;
    }
    let anchor = source.grid?.anchor ?? sel?.start ?? 0;
    // The field shows the anchor to the millisecond; only a time that was typed replaces the exact frame.
    const shown = source.grid ? formatTime(source.grid.anchor, rate()) : '';
    if (anchorInput.value.trim() !== '' && anchorInput.value.trim() !== shown) {
      const us = parseTime(anchorInput.value);
      const frame = us === null ? -1 : usToFrame(us, rate());
      if (frame < 0 || frame > source.frames) {
        anchorInput.setAttribute('aria-invalid', 'true');
        say(tempoStatus, `“${anchorInput.value}” is not a time in this source. Write it like 0:12, 0:12.250, 12.25 or 250ms.`, 'error');
        return;
      }
      anchor = frame;
    }
    const g = source.grid;
    // The tempo field shows two decimals: an untouched field keeps the exact tempo.
    const sameBpm = g !== null && bpmInput.value === String(Math.round(g.bpm * 100) / 100);
    if (g && sameBpm && g.anchor === anchor && g.beatsPerBar === perBar) return;
    const tempo = sameBpm ? g.bpm : bpm;
    void applyGrid({ bpm: tempo, anchor, beatsPerBar: perBar }, `The grid is ${Math.round(tempo * 100) / 100} BPM with a bar starting at ${formatTime(anchor, rate())}.`);
  }
  for (const el of [bpmInput, anchorInput, perBarInput]) {
    el.addEventListener('change', commitGrid);
    el.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      commitGrid();
    });
  }
  snapBox.addEventListener('change', () => wave.setGrid(source?.grid ?? null, snapBox.checked));

  function scaleTempo(factor: number): void {
    const g = source?.grid;
    if (!g) return say(tempoStatus, NO_GRID, 'error');
    const bpm = g.bpm * factor;
    if (!(bpm >= BPM_MIN && bpm <= BPM_MAX)) return say(tempoStatus, `That would be ${bpm.toFixed(2)} BPM; the tempo must be between ${BPM_MIN} and ${BPM_MAX}.`, 'error');
    void applyGrid({ ...g, bpm }, `The tempo is now ${bpm.toFixed(2)} BPM.`);
  }

  function anchorAtStart(): void {
    if (!source || !sel) return;
    const g = source.grid;
    if (!g) return say(tempoStatus, NO_GRID, 'error');
    void applyGrid({ ...g, anchor: sel.start }, `A bar now starts at ${formatTime(sel.start, rate())}, the start of the selection.`);
  }

  function snapBeat(edge: 'start' | 'end'): void {
    if (!source || !sel) return;
    const g = source.grid;
    if (!g) return say(editorStatus, NO_GRID, 'error');
    const r = rate();
    const at = edge === 'start' ? sel.start : sel.end;
    const frame = Math.max(0, Math.min(source.frames, beatFrame(g, r, nearestBeat(g, r, at))));
    if (edge === 'start') setSelection({ start: Math.min(frame, sel.end - 1), end: sel.end });
    else setSelection({ start: sel.start, end: Math.max(frame, sel.start + 1) });
    say(editorStatus, `The ${edge} is on the beat at ${formatTime(frame, r)}, ${count(Math.abs(frame - at))} frames from where it was.`);
  }

  /** Make the selection `bars` bars long from its start: to the beat that many bars on when the start is on a beat, by length otherwise. */
  function setBars(bars: number): void {
    if (!source || !sel) return;
    const g = source.grid;
    if (!g) return say(tempoStatus, NO_GRID, 'error');
    const r = rate();
    const k = nearestBeat(g, r, sel.start);
    const onBeat = beatFrame(g, r, k) === sel.start;
    const end = onBeat ? beatFrame(g, r, k + bars * g.beatsPerBar) : Math.round(sel.start + bars * g.beatsPerBar * beatPeriod(g.bpm, r));
    if (end > source.frames) return say(tempoStatus, `${bars} ${bars === 1 ? 'bar' : 'bars'} from the start of the selection would end after the source does.`, 'error');
    setSelection({ start: sel.start, end });
    say(tempoStatus, `The selection is ${bars} ${bars === 1 ? 'bar' : 'bars'} (${bars * g.beatsPerBar} beats) long${onBeat ? ', from beat to beat' : '; its start is not on a beat'}.`);
  }

  function setEdgeToPlayhead(edge: 'start' | 'end'): void {
    if (!source || !sel) return;
    const at = currentFrame();
    say(editorStatus, '');
    if (edge === 'start') setSelection({ start: at, end: at >= sel.end ? source.frames : sel.end });
    else if (at > sel.start) setSelection({ start: sel.start, end: at });
    else setSelection({ start: 0, end: Math.max(1, at) });
  }

  /** Move an edge to the nearest zero crossing of the mixed-down wave, looking up to 50 ms either way. */
  async function snapZero(edge: 'start' | 'end'): Promise<void> {
    if (!source || !sel) return;
    const m = source.media!;
    const at = edge === 'start' ? sel.start : sel.end;
    const reach = Math.round(m.sampleRate * 0.05);
    const from = Math.max(0, at - reach);
    const to = Math.min(source.frames, at + reach);
    try {
      const data = await api.pcm(source.id, from, to);
      const mix = (i: number) => {
        let s = 0;
        for (let c = 0; c < m.channels; c++) s += data[i * m.channels + c]!;
        return s;
      };
      // A boundary b (between frames b-1 and b) is a crossing when the wave changes sign across it.
      let best: number | null = null;
      for (let i = 1; i < to - from; i++) {
        const a = mix(i - 1);
        const b = mix(i);
        if ((a <= 0 && b > 0) || (a >= 0 && b < 0)) {
          const boundary = from + i;
          if (best === null || Math.abs(boundary - at) < Math.abs(best - at)) best = boundary;
        }
      }
      if (best === null) {
        say(editorStatus, 'No zero crossing within 50 ms of this edge (the wave is silent or one-sided there).');
        return;
      }
      const moved = best - at;
      if (edge === 'start') setSelection({ start: Math.min(best, sel.end - 1), end: sel.end });
      else setSelection({ start: sel.start, end: Math.max(best, sel.start + 1) });
      say(editorStatus, moved === 0 ? `The ${edge} is already on a zero crossing.` : `Moved the ${edge} ${count(Math.abs(moved))} frames ${moved > 0 ? 'later' : 'earlier'} (${((Math.abs(moved) * 1000) / m.sampleRate).toFixed(3)} ms) to a zero crossing.`);
    } catch (err) {
      say(editorStatus, message(err), 'error');
    }
  }

  for (const [input, which] of [[startInput, 'start'], [endInput, 'end'], [lengthInput, 'length']] as const) {
    input.addEventListener('change', () => commit(which));
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        commit(which);
      } else if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && sel) {
        ev.preventDefault();
        const ms = (ev.key === 'ArrowUp' ? 1 : -1) * (ev.altKey ? 100 : ev.shiftKey ? 10 : 1);
        nudge(which === 'start' ? 'start' : 'end', ms);
      }
    });
  }

  // ---- playback ----
  function showPlayhead(frame: number, follow = false): void {
    if (!source) return;
    wave.setPlayhead(frame, follow);
    playheadOut.textContent = `Playhead ${formatTime(frame, rate())}`;
  }

  function currentFrame(): number {
    return player.playing === 'track' ? (player.position() ?? playhead) : playhead;
  }

  function seek(frame: number): void {
    if (!source) return;
    playhead = Math.max(0, Math.min(frame, source.frames - 1));
    showPlayhead(playhead);
    if (player.playing === 'track') void player.playTrack(playhead);
  }

  function togglePlay(): void {
    if (!source) return;
    if (player.playing !== 'idle') {
      if (player.playing === 'track') playhead = Math.min(player.position() ?? playhead, source.frames - 1);
      player.stop();
      showPlayhead(playhead);
    } else {
      if (playhead >= source.frames - 1) playhead = 0;
      void player.playTrack(playhead);
    }
  }

  async function playSelection(): Promise<void> {
    if (!source || !sel) return;
    if ((sel.end - sel.start) / rate() > MAX_PREVIEW_SECONDS) {
      say(editorStatus, `Exact playback of the selection is offered up to ${MAX_PREVIEW_SECONDS / 60} minutes. Use Play, or First second and Last second, for a longer range.`);
      return;
    }
    try {
      await player.playClip(sel.start, sel.end, { loop: loopBox.checked });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) say(editorStatus, message(err), 'error');
    }
  }

  /** Play only the first or the last second of the selection, to judge that edge. */
  async function playEdge(which: 'first' | 'last'): Promise<void> {
    if (!source || !sel) return;
    const n = Math.min(rate(), sel.end - sel.start);
    const start = which === 'first' ? sel.start : sel.end - n;
    try {
      await player.playClip(start, start + n);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) say(editorStatus, message(err), 'error');
    }
  }

  async function addToMix(): Promise<void> {
    if (!source || !sel) return;
    try {
      say(editorStatus, await mix.add(source, sel.start, sel.end));
    } catch (err) {
      say(editorStatus, message(err), 'error');
    }
  }

  loopBox.addEventListener('change', () => {
    if (player.playing === 'clip') void playSelection();
  });

  player.onChange = (mode) => {
    playButton.textContent = mode === 'idle' ? 'Play' : 'Stop';
    if (mode !== 'idle') mix.stop();
    if (mode === 'idle') {
      showPlayhead(playhead);
      return;
    }
    const tick = () => {
      if (player.playing === 'idle' || !source) return;
      const pos = player.position();
      if (pos !== null) {
        if (player.playing === 'track') playhead = Math.min(pos, source.frames - 1);
        showPlayhead(pos, player.playing === 'track');
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  // ---- export ----
  async function doExport(): Promise<void> {
    if (!source || !sel) return;
    const id = source.id;
    const loudnessTarget = loudnessOf(loudnessInput);
    if (loudnessTarget === undefined) {
      say(exportStatus, `A loudness target must be between ${LOUDNESS_MIN} and ${LOUDNESS_MAX} LUFS, or empty to leave the level as it is.`, 'error');
      return;
    }
    exportButton.disabled = true;
    say(exportStatus, 'Cutting, encoding and checking the file…');
    try {
      const result = await api.export(id, {
        start: sel.start,
        end: sel.end,
        format: formatSelect.value as FormatId,
        quality: qualitySelect.value,
        fadeInMs: Math.max(0, Number(fadeIn.value) || 0),
        fadeOutMs: Math.max(0, Number(fadeOut.value) || 0),
        name: nameInput.value,
        loudnessTarget,
      });
      say(exportStatus, '');
      results.prepend(resultCard(id, result));
    } catch (err) {
      say(exportStatus, message(err), 'error');
    } finally {
      exportButton.disabled = false;
    }
  }

  function resultCard(id: string, r: ExportResult): HTMLElement {
    const verdict = exportVerdict(r);
    const sr = r.sourceSampleRate;
    const fades = [r.fadeInFrames > 0 ? `fade in ${count(r.fadeInFrames)} frames` : '', r.fadeOutFrames > 0 ? `fade out ${count(r.fadeOutFrames)} frames` : ''].filter(Boolean).join(', ');
    return h(
      'article',
      { class: `result ${verdict.level}` },
      h('h4', {}, r.filename),
      h(
        'p',
        { class: 'meta' },
        `${formatTime(r.start, sr)} to ${formatTime(r.end, sr)} · ${((r.end - r.start) / sr).toFixed(6)} s · ${FORMATS[r.format].label} ${FORMATS[r.format].qualities.find((q) => q.id === r.quality)?.label ?? ''} · ${bytes(r.bytes)}${fades ? ` · ${fades}` : ''}`,
      ),
      h('p', { class: 'verdict' }, verdict.text),
      loudnessNote(r.loudness) && h('p', { class: 'meta loudness' }, loudnessNote(r.loudness)),
      h('audio', { controls: true, preload: 'metadata', crossorigin: HOSTED && 'anonymous', src: api.exportUrl(id, r.id) }),
      h(
        'div',
        { class: 'row' },
        h(
          'a',
          {
            class: 'button primary',
            href: api.exportUrl(id, r.id, true),
            download: r.filename,
            // Saved from the fetched bytes, so the file name holds from any origin
            // (a browser ignores `download` on a link to another origin).
            onclick: (ev: Event) => {
              ev.preventDefault();
              void save(id, r);
            },
          },
          'Download',
        ), h('details', {}, h('summary', {}, 'SHA-256'), h('code', {}, r.sha256))),
    );
  }

  async function save(id: string, r: ExportResult): Promise<void> {
    try {
      saveBlob(await api.exportBlob(id, r.id), r.filename);
    } catch (err) {
      say(exportStatus, message(err), 'error');
    }
  }

  // ---- files, keys ----
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (f) void loadFile(f);
  });
  window.addEventListener('dragover', (ev) => {
    if (ev.dataTransfer?.types.includes('Files')) {
      ev.preventDefault();
      document.body.classList.add('dragging');
    }
  });
  window.addEventListener('dragleave', (ev) => {
    if (ev.relatedTarget === null) document.body.classList.remove('dragging');
  });
  window.addEventListener('drop', (ev) => {
    document.body.classList.remove('dragging');
    const f = ev.dataTransfer?.files[0];
    if (!f) return;
    ev.preventDefault();
    void loadFile(f);
  });

  window.addEventListener('keydown', (ev) => {
    if (!source || ev.metaKey || ev.ctrlKey) return;
    const t = ev.target as HTMLElement;
    if (t.closest('input, select, textarea, summary, a, audio')) return;
    const onButton = t.closest('button') !== null;
    switch (ev.key) {
      case ' ':
        if (onButton) return;
        togglePlay();
        break;
      case 'Enter':
        if (onButton) return;
        void playSelection();
        break;
      case 'i':
      case 'I':
        setEdgeToPlayhead('start');
        break;
      case 'o':
      case 'O':
        setEdgeToPlayhead('end');
        break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const seconds = ev.altKey ? 0.001 : ev.shiftKey ? 0.1 : 1;
        seek(currentFrame() + (ev.key === 'ArrowLeft' ? -1 : 1) * Math.round(seconds * rate()));
        break;
      }
      case '+':
      case '=':
        wave.zoomAroundPlayhead(0.5);
        break;
      case '-':
      case '_':
        wave.zoomAroundPlayhead(2);
        break;
      default:
        return;
    }
    ev.preventDefault();
  });

  // ---- start ----
  /**
   * Reach the server. The hosted page is only the interface: when the server on
   * this computer is not running it says how to start it, and keeps trying.
   */
  for (;;) {
    try {
      const health = await api.health();
      footer.textContent = `Needledrop ${health.version} · ffmpeg ${health.ffmpeg} · yt-dlp ${health.ytdlp ?? 'not installed'} · sources up to ${Math.round(health.maxSourceSeconds / 60)} minutes · decoded audio is kept in ${health.dataDir}${HOSTED ? ` · this page is the interface only; the work is done by the server at ${API_BASE}` : ''}`;
      say(sourceStatus, health.ffmpegNote ?? '');
      demucs = health.demucs;
      showStems();
      // A separation started before this page was loaded is picked up again.
      void api
        .currentStemJob()
        .then(({ job }) => (job && job.state !== 'done' && job.state !== 'error' ? followStems(job) : undefined))
        .catch(() => {});
      setBusy(false);
      if (!health.ytdlp) {
        setBusy(true);
        say(sourceStatus, 'yt-dlp is not installed, so links cannot be loaded; files can. Install it with “brew install yt-dlp” and restart Needledrop.', 'error');
      }
      break;
    } catch (err) {
      if (!HOSTED || !(err instanceof Unreachable)) {
        say(sourceStatus, message(err), 'error');
        break;
      }
      setBusy(true);
      sourceStatus.className = 'status info waiting';
      clear(sourceStatus);
      append(
        sourceStatus,
        h('strong', {}, 'Waiting for the Needledrop server on this computer.'),
        h(
          'p',
          {},
          'This page is only the interface. Downloading, decoding and cutting are done by a small server that runs on your own machine, and it is not answering at ',
          h('code', {}, API_BASE),
          '. Start it with ',
          h('code', {}, 'npm start'),
          ' in the needledrop folder (',
          h('a', { href: 'https://github.com/SatvikPraveen/needledrop#run-it', rel: 'noreferrer' }, 'how to set it up'),
          '); this page connects by itself when it is up.',
        ),
        h(
          'p',
          {},
          'If the server is running and this message stays: your browser may be asking whether this page may connect to apps on this device (allow it), or it may not let a web page reach a local server at all (Safari does not). In that case open ',
          h('a', { href: API_BASE }, API_BASE),
          ' instead, which is the same page served by the server.',
        ),
      );
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  await refreshRecent();
  await mix.reload();
}
