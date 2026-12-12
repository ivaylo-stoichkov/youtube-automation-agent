/* global api, showToast, ui, $, escapeHTML, empty */

// Spending page: what each service, job and video has cost.
// Series colours are a colour-blind-checked set, fixed per service.
const SPEND_SERVICES = {
  google: ['Google', '#338ced'],
  anthropic: ['Anthropic', '#e76624'],
  openrouter: ['OpenRouter', '#00a888'],
  elevenlabs: ['ElevenLabs', '#d28e05'],
  openai: ['OpenAI', '#e24d8b'],
  other: ['Other', '#8b8d98']
};
const SPEND_JOBS = { writing: 'Writing and research', pictures: 'Pictures', voice: 'Voiceover', animation: 'Animated clips' };
const spendState = { data: null };

const serviceOf = entry => (SPEND_SERVICES[entry.service] ? entry.service : 'other');
const serviceName = id => SPEND_SERVICES[id][0];
const channelName = id => spendState.data.channels[id] || id;
const total = entries => entries.reduce((sum, entry) => sum + (entry.cost || 0), 0);
// Small calls cost fractions of a cent, which two decimals would show as nothing.
const money = value => (value > 0 && value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);
const dayKey = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const shortDay = key => new Date(`${key}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

function groupBy(entries, keyOf) {
  const groups = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return groups;
}

function selectedEntries() {
  const days = Number($('#spend-days').value);
  const channel = $('#spend-channel').value;
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() - (days - 1));
  return spendState.data.entries.filter(entry =>
    (!days || new Date(entry.at) >= from) && (!channel || entry.channel === channel));
}

function renderTiles(entries) {
  const today = dayKey(new Date());
  const all = spendState.data.entries.filter(entry => !$('#spend-channel').value || entry.channel === $('#spend-channel').value);
  const month = all.filter(entry => dayKey(new Date(entry.at)).slice(0, 7) === today.slice(0, 7));
  const videos = groupBy(entries.filter(entry => entry.jobId), entry => entry.jobId);
  const perVideo = videos.size ? total([...videos.values()].flat()) / videos.size : 0;
  const unpriced = entries.filter(entry => entry.cost === null).length;
  $('#spend-tiles').innerHTML = [
    ['Spent in this period', money(total(entries)), `${entries.length} paid calls${unpriced ? `, ${unpriced} without a price` : ''}`],
    ['Today', money(total(all.filter(entry => dayKey(new Date(entry.at)) === today))), 'Since midnight'],
    ['This month', money(total(month)), new Date().toLocaleDateString(undefined, { month: 'long', year: 'numeric' })],
    ['Average per video', videos.size ? money(perVideo) : '–', `${videos.size} video${videos.size === 1 ? '' : 's'} in this period`]
  ].map(([label, value, note]) => `<li><span>${label}</span><strong>${value}</strong><small>${escapeHTML(note)}</small></li>`).join('');
}

// Stacked columns, one per day, on a single dollar axis.
function renderChart(entries) {
  const chosen = Number($('#spend-days').value);
  const first = entries.reduce((earliest, entry) => Math.min(earliest, new Date(entry.at)), Date.now());
  const count = chosen || Math.max(7, Math.ceil((Date.now() - first) / 86400000) + 1);
  const byDay = groupBy(entries, entry => dayKey(new Date(entry.at)));
  const days = Array.from({ length: count }, (_, index) => {
    const date = new Date();
    date.setDate(date.getDate() - (count - 1 - index));
    return dayKey(date);
  });
  const used = Object.keys(SPEND_SERVICES).filter(id => entries.some(entry => serviceOf(entry) === id && entry.cost));
  $('#spend-legend').innerHTML = used.length > 1
    ? used.map(id => `<li><span class="spend-swatch" style="background:${SPEND_SERVICES[id][1]}"></span>${serviceName(id)}</li>`).join('')
    : '';
  if (!used.length) {
    $('#spend-chart').innerHTML = empty('Nothing spent in this period. Every paid call from now on appears here.');
    return;
  }

  const width = 900;
  const height = 240;
  const left = 52;
  const bottom = 22;
  const top = 10;
  const most = Math.max(...days.map(day => total(byDay.get(day) || [])));
  const step = 10 ** Math.floor(Math.log10(most / 4 || 0.01));
  const nice = [1, 2, 5, 10].map(factor => factor * step).find(size => size * 4 >= most);
  const ceiling = nice * 4;
  const y = value => top + (height - top - bottom) * (1 - value / ceiling);
  const slot = (width - left) / days.length;
  const bar = Math.max(2, Math.min(34, slot * 0.7));

  const grid = [0, 1, 2, 3, 4].map(line => `<line class="grid" x1="${left}" x2="${width}" y1="${y(line * nice)}" y2="${y(line * nice)}"/>
    <text x="${left - 8}" y="${y(line * nice) + 4}" text-anchor="end">${money(line * nice)}</text>`).join('');
  const labelEvery = Math.ceil(days.length / 10);
  const columns = days.map((day, index) => {
    const x = left + index * slot + (slot - bar) / 2;
    let base = 0;
    const parts = used.map(id => [id, total((byDay.get(day) || []).filter(entry => serviceOf(entry) === id))]).filter(([, value]) => value > 0);
    const stack = parts.map(([id, value], at) => {
      const upper = y(base + value);
      // A 2px gap between segments; only the top one has rounded corners.
      const tall = Math.max(1, y(base) - upper - (at ? 2 : 0));
      base += value;
      const radius = at === parts.length - 1 ? Math.min(4, tall, bar / 2) : 0;
      return `<path fill="${SPEND_SERVICES[id][1]}" d="M${x},${upper + tall}V${upper + radius}Q${x},${upper} ${x + radius},${upper}H${x + bar - radius}Q${x + bar},${upper} ${x + bar},${upper + radius}V${upper + tall}Z"/>`;
    }).join('');
    const summary = [`${shortDay(day)}: ${money(base)}`, ...parts.map(([id, value]) => `${serviceName(id)} ${money(value)}`)].join('\n');
    const label = (days.length - 1 - index) % labelEvery === 0
      ? `<text x="${index === days.length - 1 ? width : left + index * slot + slot / 2}" y="${height - 6}" text-anchor="${index === days.length - 1 ? 'end' : 'middle'}">${shortDay(day)}</text>`
      : '';
    return `${stack}${label}<rect class="hit" tabindex="0" x="${left + index * slot}" y="${top}" width="${slot}" height="${height - top - bottom}" data-tip="${escapeHTML(summary)}" aria-label="${escapeHTML(summary)}"/>`;
  }).join('');
  $('#spend-chart').innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Spending per day">${grid}${columns}</svg>`;
}

function renderBars(target, rows) {
  const most = Math.max(...rows.map(row => row.value), 0);
  $(target).innerHTML = rows.length
    ? rows.sort((a, b) => b.value - a.value).map(row => `<div class="spend-bar"><span>${escapeHTML(row.label)}</span>
      <span><i style="width:${most ? (row.value / most) * 100 : 0}%;background:${row.colour}"></i></span><b>${money(row.value)}</b></div>`).join('')
    : empty('Nothing yet.');
}

function table(target, headings, rows) {
  $(target).innerHTML = rows.length
    ? `<table><thead><tr>${headings.map(([label, number]) => `<th${number ? ' class="number"' : ''}>${label}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(row => `<tr>${row.map((cell, index) => `<td${headings[index][1] ? ' class="number"' : ''}>${escapeHTML(String(cell))}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : empty('Nothing yet.');
}

const priceNote = entries => {
  if (entries.every(entry => entry.basis === 'billed')) return 'Billed';
  return entries.every(entry => entry.cost === null) ? 'No price' : 'Estimate';
};

function renderSpending() {
  const entries = selectedEntries();
  const { videos } = spendState.data;
  renderTiles(entries);
  renderChart(entries);
  renderBars('#spend-services', [...groupBy(entries, serviceOf)].map(([id, list]) => ({ label: serviceName(id), value: total(list), colour: SPEND_SERVICES[id][1] })));
  renderBars('#spend-jobs', [...groupBy(entries, entry => entry.job)].map(([job, list]) => ({ label: SPEND_JOBS[job] || job, value: total(list), colour: '#338ced' })));

  table('#spend-models', [['Model'], ['Service'], ['Job'], ['Calls', true], ['Price from'], ['Cost', true]],
    [...groupBy(entries, entry => `${entry.service}|${entry.model}|${entry.job}`).values()]
      .sort((a, b) => total(b) - total(a))
      .map(list => [list[0].model, serviceName(serviceOf(list[0])), SPEND_JOBS[list[0].job] || list[0].job, list.length, priceNote(list), money(total(list))]));

  table('#spend-videos', [['Video'], ['Channel'], ['Date'], ['Writing', true], ['Pictures', true], ['Voice', true], ['Clips', true], ['Total', true]],
    [...groupBy(entries, entry => entry.jobId || '').entries()]
      .sort((a, b) => b[1].at(-1).at.localeCompare(a[1].at(-1).at))
      .map(([jobId, list]) => [
        jobId ? videos[jobId] || 'Video without a title yet' : 'Not part of a video (characters, samples, checks)',
        jobId ? channelName(list[0].channel) : '–',
        shortDay(dayKey(new Date(list[0].at))),
        ...['writing', 'pictures', 'voice', 'animation'].map(job => money(total(list.filter(entry => entry.job === job)))),
        money(total(list))
      ]));

  table('#spend-recent', [['When'], ['Service'], ['Job'], ['Model'], ['Channel'], ['Cost', true]],
    [...entries].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 25).map(entry => [
      new Date(entry.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
      serviceName(serviceOf(entry)), SPEND_JOBS[entry.job] || entry.job, entry.model, channelName(entry.channel),
      entry.cost === null ? 'No price' : money(entry.cost)
    ]));

  const account = spendState.data.openrouter;
  $('#spend-openrouter').textContent = account
    ? `OpenRouter's own figures for your key: ${money(account.today)} today, ${money(account.week)} this week, ${money(account.month)} this month, ${money(account.total)} in total.`
    : '';
}

async function loadSpending() {
  try {
    spendState.data = await api('/api/spending');
    const select = $('#spend-channel');
    const current = select.value;
    const channels = [...new Set([...Object.keys(spendState.data.channels), ...spendState.data.entries.map(entry => entry.channel)])];
    select.innerHTML = `<option value="">All channels</option>${channels.map(id => `<option value="${escapeHTML(id)}">${escapeHTML(channelName(id))}</option>`).join('')}`;
    select.value = current;
    renderSpending();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function exportSpending() {
  if (!spendState.data) return;
  // Quoted, and never starting with a character a spreadsheet reads as a formula.
  const cell = value => `"${String(value ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const rows = [['When', 'Channel', 'Video', 'Service', 'Job', 'Model', 'Cost USD', 'Price from'],
    ...selectedEntries().map(entry => [entry.at, channelName(entry.channel), spendState.data.videos[entry.jobId] || '', serviceName(serviceOf(entry)), SPEND_JOBS[entry.job] || entry.job, entry.model, entry.cost ?? '', entry.basis])];
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new window.Blob([rows.map(row => row.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  link.download = `spending-${dayKey(new Date())}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function showSpendTip(target) {
  const tip = $('#spend-tooltip');
  tip.hidden = !target?.dataset.tip;
  if (tip.hidden) return;
  tip.textContent = target.dataset.tip;
  tip.style.whiteSpace = 'pre';
  const panel = tip.parentElement.getBoundingClientRect();
  const mark = target.getBoundingClientRect();
  tip.style.left = `${Math.min(mark.right - panel.left + 6, panel.width - tip.offsetWidth - 8)}px`;
  tip.style.top = `${mark.top - panel.top + 8}px`;
}

$('#spend-chart').addEventListener('pointerover', event => showSpendTip(event.target));
$('#spend-chart').addEventListener('focusin', event => showSpendTip(event.target));
$('#spend-chart').addEventListener('pointerleave', () => showSpendTip(null));
$('#spend-chart').addEventListener('focusout', () => showSpendTip(null));
$('#spend-days').addEventListener('change', () => spendState.data && renderSpending());
$('#spend-channel').addEventListener('change', () => spendState.data && renderSpending());
$('#spend-export').addEventListener('click', exportSpending);

// Load when the page is opened, including a direct visit to #spending.
function openSpending() {
  if (ui.currentView === 'spending') loadSpending();
}
window.addEventListener('hashchange', openSpending);
openSpending();
