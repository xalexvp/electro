import fs from 'node:fs/promises';

const OUTPUT_FILE = 'schedule.json';
const QUEUES = ['1.1', '3.1'];

const SOURCES = {
  '1.1': [
    { name: 'dnipro-svitlo', url: 'https://dnipro-svitlo.com.ua/dnipro_cek_g1_1.html' },
    { name: 'kustdnipro', url: 'https://kustdnipro.com/hrafik-vidkliuchen-svitla-dnipro/cek-cherha-1-1/' },
  ],
  '3.1': [
    { name: 'dnipro-svitlo', url: 'https://dnipro-svitlo.com.ua/dnipro_cek_g3_1.html' },
    { name: 'kustdnipro', url: 'https://kustdnipro.com/hrafik-vidkliuchen-svitla-dnipro/cek-cherha-3-1/' },
  ],
};

const UA_MONTHS_GEN = [
  'січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня',
];

function formatKyivDate(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Kyiv',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  const day = Number(parts.day);
  const month = Number(parts.month);
  return {
    iso: `${parts.year}-${parts.month}-${parts.day}`,
    short: `${parts.day}.${parts.month}`,
    dayMonth: `${day} ${UA_MONTHS_GEN[month - 1]}`,
    time: `${parts.hour}:${parts.minute}`,
    y: Number(parts.year),
    m: month,
    d: day,
  };
}

function getKyivContext() {
  const today = formatKyivDate(new Date());
  // Опівдні UTC + 24 години гарантує коректну наступну дату навіть у дні переведення годинника
  const tomorrowNoon = new Date(Date.UTC(today.y, today.m - 1, today.d, 12, 0, 0) + 86400000);
  const tomorrow = formatKyivDate(tomorrowNoon);
  return { today, tomorrow };
}

function buildFullDaySlots(outageRanges) {
  const sorted = outageRanges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.start >= 0 && r.end <= 1440 && r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged = [];
  for (const r of sorted) {
    if (!merged.length || r.start > merged[merged.length - 1].end) {
      merged.push({ start: r.start, end: r.end });
    } else {
      merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, r.end);
    }
  }

  const slots = [];
  let cursor = 0;
  for (const r of merged) {
    if (r.start > cursor) slots.push({ start: cursor, end: r.start, off: false });
    slots.push({ start: r.start, end: r.end, off: true });
    cursor = r.end;
  }
  if (cursor < 1440) slots.push({ start: cursor, end: 1440, off: false });
  return slots;
}

function htmlToLines(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[mn]dash;|&#8211;|&#8212;/gi, '-')
    .replace(/&amp;/gi, '&')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function parseScheduleHtml(html, kyiv) {
  const lines = htmlToLines(html);
  const fullText = lines.join('\n');

  const updatedMatch = fullText.match(/оновлен[оа][^\n]{0,45}?(\d{1,2}:\d{2})/i);
  const sourceUpdated = updatedMatch ? updatedMatch[1] : null;

  const outages = { today: [], tomorrow: [] };
  const noOutages = { today: false, tomorrow: false };
  let section = 'none';

  const rangeRe = /(\d{1,2})[:.](\d{2})\s*(?:-|–|—|−|до)\s*(\d{1,2})[:.](\d{2})/g;

  for (const line of lines) {
    const lower = line.toLowerCase();

    // Зупиняємось, якщо дійшли до блоку навігації по інших чергах
    if (/інші черги|оберіть іншу чергу/i.test(lower) && outages.today.length > 0) {
      break;
    }

    const hasToday =
      lower.includes('сьогодні') ||
      lower.includes(kyiv.today.short) ||
      lower.includes(kyiv.today.dayMonth);

    const hasTomorrow =
      lower.includes('завтра') ||
      lower.includes(kyiv.tomorrow.short) ||
      lower.includes(kyiv.tomorrow.dayMonth);

    if (hasToday && !hasTomorrow) section = 'today';
    else if (hasTomorrow && !hasToday) section = 'tomorrow';

    const target = section === 'none' ? 'today' : section;

    if (/відключень не заплановано|без відключень|графіки не застосову/i.test(lower)) {
      noOutages[target] = true;
      continue;
    }

    if (/приклад|легенда|позначення/i.test(lower)) continue;
    if (/світло є|зі світлом|буде світло/i.test(lower) && !/немає|відключ|без світла/i.test(lower)) {
      continue;
    }

    rangeRe.lastIndex = 0;
    let m;
    while ((m = rangeRe.exec(line)) !== null) {
      const h1 = Number(m[1]);
      const min1 = Number(m[2]);
      const h2 = Number(m[3]);
      const min2 = Number(m[4]);
      if (h1 > 24 || h2 > 24 || min1 >= 60 || min2 >= 60) continue;

      const start = h1 * 60 + min1;
      const end = h2 === 0 && min2 === 0 ? 1440 : h2 * 60 + min2;
      if (end > start && end <= 1440) {
        outages[target].push({ start, end });
      }
    }
  }

  const todaySlots =
    outages.today.length > 0
      ? buildFullDaySlots(outages.today)
      : noOutages.today
        ? [{ start: 0, end: 1440, off: false }]
        : null;

  if (!todaySlots) return null;

  const tomorrowSlots =
    outages.tomorrow.length > 0
      ? buildFullDaySlots(outages.tomorrow)
      : noOutages.tomorrow
        ? [{ start: 0, end: 1440, off: false }]
        : [];

  return {
    today: todaySlots,
    tomorrow: tomorrowSlots,
    sourceUpdated,
  };
}

async function fetchQueue(queue, kyiv) {
  const errors = [];
  for (const src of SOURCES[queue]) {
    try {
      const res = await fetch(src.url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
          'Accept-Language': 'uk-UA,uk;q=0.9',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const parsed = parseScheduleHtml(html, kyiv);
      if (!parsed) throw new Error('0 intervals parsed');
      return {
        ...parsed,
        source: src.name,
        stale: false,
      };
    } catch (err) {
      errors.push(`${src.name}: ${err.message}`);
    }
  }
  console.warn(`[Queue ${queue}] all sources failed: ${errors.join(' | ')}`);
  return null;
}

async function readExisting() {
  try {
    return JSON.parse(await fs.readFile(OUTPUT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function comparablePayload(doc) {
  if (!doc) return '';
  const copy = structuredClone(doc);
  delete copy.updatedAt;
  return JSON.stringify(copy);
}

async function main() {
  const kyiv = getKyivContext();
  const prev = await readExisting();

  const results = await Promise.all(QUEUES.map((q) => fetchQueue(q, kyiv)));
  const queues = {};

  QUEUES.forEach((q, idx) => {
    const fresh = results[idx];
    const prevQ = prev?.queues?.[q];

    if (fresh) {
      // Якщо свіжий запит ще не бачить завтра, але в попередньому файлі на цю ж дату завтра вже було — зберігаємо
      const tomorrow =
        fresh.tomorrow.length > 0
          ? fresh.tomorrow
          : prev?.tomorrowDate === kyiv.tomorrow.iso && prevQ?.tomorrow?.length
            ? prevQ.tomorrow
            : [];

      queues[q] = {
        today: fresh.today,
        tomorrow,
        source: fresh.source,
        sourceUpdated: fresh.sourceUpdated || kyiv.today.time,
        stale: false,
      };
      return;
    }

    // Фолбек на збережені дані, якщо джерело тимчасово недоступне
    if (prev?.date === kyiv.today.iso && prevQ?.today?.length) {
      queues[q] = { ...prevQ, stale: true };
    } else if (prev?.tomorrowDate === kyiv.today.iso && prevQ?.tomorrow?.length) {
      // Перехід через північ, коли джерело ще лежить: промоутимо "завтра" в "сьогодні"
      queues[q] = {
        today: prevQ.tomorrow,
        tomorrow: [],
        source: prevQ.source,
        sourceUpdated: prevQ.sourceUpdated,
        stale: true,
      };
    } else {
      queues[q] = {
        today: [],
        tomorrow: [],
        source: 'unavailable',
        sourceUpdated: null,
        stale: true,
      };
    }
  });

  const next = {
    version: 1,
    date: kyiv.today.iso,
    dateShort: kyiv.today.short,
    tomorrowDate: kyiv.tomorrow.iso,
    tomorrowShort: kyiv.tomorrow.short,
    updatedAt: new Date().toISOString(),
    queues,
  };

  if (prev && comparablePayload(prev) === comparablePayload(next)) {
    console.log('No schedule changes detected. Skipping write.');
    return;
  }

  await fs.writeFile(OUTPUT_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  console.log(`Updated ${OUTPUT_FILE} for ${kyiv.today.iso}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
