import fs from 'node:fs/promises';

const OUTPUT_FILE = 'schedule.json';
const DNIPRO_CEK_QUEUES = ['1.1', '3.1'];
const DNIPRO_DTEK_QUEUES = ['17.1', '18.1'];
const LVIV_QUEUES = [
  '1.1', '1.2', '2.1', '2.2', '3.1', '3.2',
  '4.1', '4.2', '5.1', '5.2', '6.1', '6.2',
];

const DNIPRO_CEK_YASNO_URL =
  'https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/3/dsos/303/planned-outages';
const DNIPRO_DTEK_YASNO_URL =
  'https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/3/dsos/301/planned-outages';

const DNIPRO_CEK_FALLBACK_SOURCES = {
  '1.1': [
    { name: 'dnipro-svitlo', url: 'https://dnipro-svitlo.com.ua/dnipro_cek_g1_1.html' },
    { name: 'kustdnipro', url: 'https://kustdnipro.com/hrafik-vidkliuchen-svitla-dnipro/cek-cherha-1-1/' },
  ],
  '3.1': [
    { name: 'dnipro-svitlo', url: 'https://dnipro-svitlo.com.ua/dnipro_cek_g3_1.html' },
    { name: 'kustdnipro', url: 'https://kustdnipro.com/hrafik-vidkliuchen-svitla-dnipro/cek-cherha-3-1/' },
  ],
};

const DNIPRO_DTEK_FALLBACK_SOURCES = {
  '17.1': [
    { name: 'dnipro-svitlo', url: 'https://dnipro-svitlo.com.ua/dnipro_g17_1.html' },
    { name: 'kustdnipro', url: 'https://kustdnipro.com/hrafik-vidkliuchen-svitla-dnipro/dtek-hrupa-17/' },
  ],
  '18.1': [
    { name: 'dnipro-svitlo', url: 'https://dnipro-svitlo.com.ua/dnipro_g18_1.html' },
    { name: 'kustdnipro', url: 'https://kustdnipro.com/hrafik-vidkliuchen-svitla-dnipro/dtek-hrupa-18/' },
  ],
};

const LOE_API_URL = 'https://api.loe.lviv.ua/api/menus?page=1&type=photo-grafic';
const LOE_FALLBACK_URL = 'https://4s.ova.net.ua/api/schedule';

const UA_MONTHS_GEN = [
  'січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня',
];

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
  'Accept-Language': 'uk-UA,uk;q=0.9',
};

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
    fullDot: `${parts.day}.${parts.month}.${parts.year}`,
    dayMonth: `${day} ${UA_MONTHS_GEN[month - 1]}`,
    time: `${parts.hour}:${parts.minute}`,
    y: Number(parts.year),
    m: month,
    d: day,
  };
}

function getKyivContext() {
  const today = formatKyivDate(new Date());
  const noonUtc = Date.UTC(today.y, today.m - 1, today.d, 12, 0, 0);
  const tomorrow = formatKyivDate(new Date(noonUtc + 86400000));
  return { today, tomorrow };
}

function formatUpdatedTime(isoStr, fallbackTime) {
  if (!isoStr) return fallbackTime;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return fallbackTime;
  return formatKyivDate(d).time;
}

function yasnoDateToKyivIso(dateStr) {
  if (typeof dateStr !== 'string' || !dateStr) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return dateStr.slice(0, 10);
  return formatKyivDate(d).iso;
}

function matchesDateText(text, d) {
  const monthWord = UA_MONTHS_GEN[d.m - 1];
  const dayMonthRe = new RegExp(`(?:^|[^\\d])0?${d.d}\\s+${monthWord}(?:[^а-яіїєґ]|$)`, 'i');
  const dotRe = new RegExp(`(?:^|[^\\d])0?${d.d}\\.0?${d.m}(?:\\.${d.y})?(?:[^\\d]|$)`);
  return dayMonthRe.test(text) || dotRe.test(text);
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
  return String(html || '')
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

function extractTimeRanges(text) {
  const ranges = [];
  const re = /(?:з\s*)?(\d{1,2})[:.](\d{2})\s*(?:до|по|-|–|—|−)\s*(\d{1,2})[:.](\d{2})/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const h1 = Number(m[1]);
    const min1 = Number(m[2]);
    const h2 = Number(m[3]);
    const min2 = Number(m[4]);
    if (h1 > 24 || h2 > 24 || min1 >= 60 || min2 >= 60) continue;
    const start = h1 * 60 + min1;
    const end = (h2 === 0 && min2 === 0) || (h2 === 24 && min2 === 0) ? 1440 : h2 * 60 + min2;
    if (end > start && end <= 1440) {
      ranges.push({ start, end });
    }
  }
  return ranges;
}

/* ==================== YASNO JSON API (CEK & DTEK) ==================== */

function parseYasnoSlots(dayObj) {
  if (!dayObj || typeof dayObj !== 'object') return null;
  if (dayObj.status === 'NoOutages') return [{ start: 0, end: 1440, off: false }];
  if (!Array.isArray(dayObj.slots) || dayObj.slots.length === 0) return null;

  const outages = [];
  for (const s of dayObj.slots) {
    const start = Number(s.start);
    const end = Number(s.end);
    const type = String(s.type || '').toLowerCase();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && !type.includes('notplan')) {
      outages.push({ start, end });
    }
  }

  if (outages.length === 0 && dayObj.status !== 'ScheduleApplies') {
    return null;
  }

  return buildFullDaySlots(outages);
}

function pickYasnoDay(groupObj, expectedIso, fallbackKey) {
  const days = [groupObj.today, groupObj.tomorrow].filter((d) => d && typeof d === 'object');
  const byDate = days.find((d) => yasnoDateToKyivIso(d.date) === expectedIso);
  if (byDate) return parseYasnoSlots(byDate);
  const fb = groupObj[fallbackKey];
  if (fb && !fb.date) return parseYasnoSlots(fb);
  return null;
}

async function fetchYasnoRegion(url, sourceLabel, queues, kyiv) {
  try {
    const res = await fetch(url, {
      headers: { ...FETCH_HEADERS, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const sample = data?.[queues[0]];
    if (sample) {
      console.log(
        `[${sourceLabel} raw ${queues[0]}] today=${sample.today?.date || '?'}:${sample.today?.status || '?'}(${sample.today?.slots?.length ?? 0}) ` +
        `tomorrow=${sample.tomorrow?.date || '?'}:${sample.tomorrow?.status || '?'}(${sample.tomorrow?.slots?.length ?? 0})`
      );
    }

    const out = {};
    for (const q of queues) {
      const g = data?.[q];
      if (!g || typeof g !== 'object') continue;
      const todaySlots = pickYasnoDay(g, kyiv.today.iso, 'today');
      const tomorrowSlots = pickYasnoDay(g, kyiv.tomorrow.iso, 'tomorrow') || [];
      if (todaySlots || tomorrowSlots.length) {
        const upd = formatUpdatedTime(g.updatedOn, kyiv.today.time);
        out[q] = {
          today: todaySlots || [],
          tomorrow: tomorrowSlots,
          source: sourceLabel,
          sourceUpdated: upd,
          tomorrowSource: tomorrowSlots.length ? sourceLabel : null,
          tomorrowUpdated: tomorrowSlots.length ? upd : null,
          stale: false,
        };
      }
    }
    return out;
  } catch (err) {
    console.warn(`[${sourceLabel}] failed: ${err.message}`);
    return {};
  }
}

/* ==================== HTML FALLBACKS (dnipro-svitlo / kustdnipro) ==================== */

function parseDniproHtml(html, kyiv) {
  const lines = htmlToLines(html);
  const fullText = lines.join('\n');

  const updatedMatch = fullText.match(/оновлен[оа][^\n]{0,45}?(\d{1,2}:\d{2})/i);
  const sourceUpdated = updatedMatch ? updatedMatch[1] : null;

  const outages = { today: [], tomorrow: [] };
  const noOutages = { today: false, tomorrow: false };
  let section = 'none';

  for (const line of lines) {
    const lower = line.toLowerCase();

    if (/^архів\b|архів\s*·/i.test(lower)) break;
    if (/інші черги|оберіть іншу чергу|інші групи/i.test(lower) && (outages.today.length > 0 || outages.tomorrow.length > 0)) {
      break;
    }

    const isMetaLine = /^(?:оновлен[оа]|перевірен[оа]|станом\s+на|останн[єя]|публікац)/i.test(lower);
    if (!isMetaLine) {
      const hasToday = lower.includes('сьогодні') || matchesDateText(line, kyiv.today);
      const hasTomorrow = lower.includes('завтра') || matchesDateText(line, kyiv.tomorrow);

      if (hasToday && !hasTomorrow) section = 'today';
      else if (hasTomorrow && !hasToday) section = 'tomorrow';
    }

    const target = section === 'none' ? 'today' : section;

    if (/немає підтвердженого графіка|ще не опубліковано/i.test(lower)) continue;

    if (/відключень не заплановано|без відключень|графіки не застосову/i.test(lower)) {
      noOutages[target] = true;
      continue;
    }

    if (/приклад|легенда|позначення/i.test(lower)) continue;
    if (/світло є|зі світлом|буде світло/i.test(lower) && !/немає|відключ|без світла/i.test(lower)) {
      continue;
    }

    const found = extractTimeRanges(line);
    if (found.length) outages[target].push(...found);
  }

  const todaySlots =
    outages.today.length > 0
      ? buildFullDaySlots(outages.today)
      : noOutages.today
        ? [{ start: 0, end: 1440, off: false }]
        : null;

  const tomorrowSlots =
    outages.tomorrow.length > 0
      ? buildFullDaySlots(outages.tomorrow)
      : noOutages.tomorrow
        ? [{ start: 0, end: 1440, off: false }]
        : [];

  if (!todaySlots && tomorrowSlots.length === 0) return null;

  return {
    today: todaySlots || [],
    tomorrow: tomorrowSlots,
    sourceUpdated,
  };
}

function combineDaySources(candidates, kyiv) {
  const valid = candidates.filter(Boolean);
  const todaySrc = valid.find((c) => c.today?.length > 0);
  const tomorrowSrc = valid.find((c) => c.tomorrow?.length > 0);
  if (!todaySrc && !tomorrowSrc) return null;

  return {
    today: todaySrc ? todaySrc.today : [],
    tomorrow: tomorrowSrc ? tomorrowSrc.tomorrow : [],
    source: (todaySrc || tomorrowSrc).source,
    sourceUpdated: (todaySrc || tomorrowSrc).sourceUpdated ?? null,
    tomorrowSource: tomorrowSrc ? (tomorrowSrc.tomorrowSource || tomorrowSrc.source) : null,
    tomorrowUpdated: tomorrowSrc ? (tomorrowSrc.tomorrowUpdated || tomorrowSrc.sourceUpdated || null) : null,
    stale: false,
  };
}

async function fetchDniproHtmlFallback(label, queue, sources, kyiv, needToday, needTomorrow) {
  const candidates = [];
  const errors = [];

  for (const src of sources) {
    try {
      const res = await fetch(src.url, {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const parsed = parseDniproHtml(html, kyiv);
      if (!parsed) throw new Error('0 intervals parsed');
      candidates.push({ ...parsed, source: src.name, stale: false });

      const gotToday = !needToday || candidates.some((c) => c.today?.length > 0);
      const gotTomorrow = !needTomorrow || candidates.some((c) => c.tomorrow?.length > 0);
      if (gotToday && gotTomorrow) break;
    } catch (err) {
      errors.push(`${src.name}: ${err.message}`);
    }
  }

  if (!candidates.length && errors.length) {
    console.warn(`[${label} ${queue}] fallback failed: ${errors.join(' | ')}`);
  }
  return combineDaySources(candidates, kyiv);
}

async function fetchDniproOperator(url, label, queues, fallbackMap, kyiv) {
  const yasnoMap = await fetchYasnoRegion(url, label, queues, kyiv);
  const results = {};
  await Promise.all(
    queues.map(async (q) => {
      const hasToday = Boolean(yasnoMap[q]?.today?.length);
      const hasTomorrow = Boolean(yasnoMap[q]?.tomorrow?.length);
      if (hasToday && hasTomorrow) {
        results[q] = yasnoMap[q];
        return;
      }
      const fb = await fetchDniproHtmlFallback(label, q, fallbackMap[q], kyiv, !hasToday, !hasTomorrow);
      results[q] = combineDaySources([yasnoMap[q], fb], kyiv);
    })
  );
  return results;
}

/* ==================== LVIV (LOE API) ==================== */

const LOE_NO_OUTAGE_RE =
  /(?:графік[а-яіїєґ]*|гпв)[^\n]{0,55}(?:не\s+застосову|скасован|немає|не\s+ді[єють]|відсутн|не\s+ввод)|відключень[^\n]{0,30}(?:не\s+заплановано|немає|відсутні)|без\s+відключень/i;

function detectLoeDay(text, itemName, kyiv) {
  const header = text.slice(0, 420);

  const targetMatch = header.match(
    /(?:відключень|гпв|графік[а-яіїєґ]*[^\n]{0,25})\s+на\s+(\d{1,2}\.\d{2}(?:\.\d{4})?|\d{1,2}\s+[а-яіїєґ]+)/i
  );
  if (targetMatch) {
    const dt = targetMatch[1];
    if (matchesDateText(dt, kyiv.today)) return 'today';
    if (matchesDateText(dt, kyiv.tomorrow)) return 'tomorrow';
    return null;
  }

  const cleaned = header.replace(/(?:інформація\s+)?станом\s+на[^\n]{0,45}/gi, '');
  if (matchesDateText(cleaned, kyiv.today)) return 'today';
  if (matchesDateText(cleaned, kyiv.tomorrow)) return 'tomorrow';

  if (/\d{2}\.\d{2}(?:\.\d{4})?/.test(cleaned)) return null;

  const nameLower = String(itemName || '').toLowerCase();
  if (nameLower.includes('today') || nameLower.includes('сьогодні')) return 'today';
  if (nameLower.includes('tomorrow') || nameLower.includes('завтра')) return 'tomorrow';
  return null;
}

function parseLoeHtmlBlock(html) {
  const lines = htmlToLines(html);
  const fullText = lines.join('\n');
  if (!fullText.trim()) return null;

  const updMatch = fullText.match(/(?:станом на|оновлен[оа])[^\n]{0,35}?(\d{1,2}:\d{2})/i);
  const sourceUpdated = updMatch ? updMatch[1] : null;

  const parsedQueues = {};
  const matches = [...fullText.matchAll(/група\s+([1-6]\.[12])\b/gi)];

  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i++) {
      const q = matches[i][1];
      const startIdx = matches[i].index + matches[i][0].length;
      const endIdx = i + 1 < matches.length ? matches[i + 1].index : fullText.length;
      let chunk = fullText.slice(startIdx, endIdx);
      chunk = chunk.split(/інформація станом|дізнатися свою|у разі змін|графік може/i)[0];

      const ranges = extractTimeRanges(chunk);
      if (ranges.length > 0) {
        parsedQueues[q] = buildFullDaySlots(ranges);
      } else if (/електроенергія є|світло є|відключень нем|не заплановано|без відключень|не застосову/i.test(chunk)) {
        parsedQueues[q] = [{ start: 0, end: 1440, off: false }];
      }
    }
  } else if (LOE_NO_OUTAGE_RE.test(fullText)) {
    for (const q of LVIV_QUEUES) {
      parsedQueues[q] = [{ start: 0, end: 1440, off: false }];
    }
  }

  return Object.keys(parsedQueues).length > 0 ? { queues: parsedQueues, sourceUpdated } : null;
}

function collectMenuItems(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => collectMenuItems(n, out));
    return out;
  }
  if ('rawHtml' in node || 'rawMobileHtml' in node) {
    out.push(node);
  }
  for (const key of ['hydra:member', 'member', 'menuItems', 'items', 'data']) {
    if (node[key]) collectMenuItems(node[key], out);
  }
  return out;
}

async function fetchLvivFromLoeApi(kyiv) {
  const res = await fetch(LOE_API_URL, {
    headers: { ...FETCH_HEADERS, Accept: 'application/json, application/ld+json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();

  const items = collectMenuItems(data);
  const byDay = { today: null, tomorrow: null };
  const debugItems = [];

  for (const item of items) {
    const htmls = [item.rawHtml, item.rawMobileHtml].filter((h) => typeof h === 'string' && h.trim());
    const preview = htmls.length ? htmlToLines(htmls[0]).join(' ').slice(0, 90) : '(empty)';
    debugItems.push(`${item.name || item.slug || '?'}: ${preview}`);

    for (const html of htmls) {
      const linesText = htmlToLines(html).join('\n');
      const day = detectLoeDay(linesText, item.name || item.slug, kyiv);
      if (!day || byDay[day]) continue;
      const parsed = parseLoeHtmlBlock(html);
      if (parsed) {
        byDay[day] = parsed;
        break;
      }
    }
  }

  console.log(`[Lviv LOE raw] items=${items.length} | ${debugItems.slice(0, 4).join(' || ')}`);

  const map = {};
  for (const q of LVIV_QUEUES) {
    const todaySlots = byDay.today?.queues?.[q] || null;
    const tomorrowSlots = byDay.tomorrow?.queues?.[q] || [];
    if (todaySlots || tomorrowSlots.length) {
      map[q] = {
        today: todaySlots || [],
        tomorrow: tomorrowSlots,
        source: 'loe.lviv.ua',
        sourceUpdated: byDay.today?.sourceUpdated || byDay.tomorrow?.sourceUpdated || null,
        tomorrowSource: tomorrowSlots.length ? 'loe.lviv.ua' : null,
        tomorrowUpdated: byDay.tomorrow?.sourceUpdated || null,
        stale: false,
      };
    }
  }

  return {
    map,
    hasMenu: items.length > 0,
    hasExplicitToday: Boolean(byDay.today),
    hasExplicitTomorrow: Boolean(byDay.tomorrow),
  };
}

function parseSlotsFlexible(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    const ranges = extractTimeRanges(val);
    if (ranges.length) return buildFullDaySlots(ranges);
    if (/є світло|електроенергія є|без відключ|відключень нем/i.test(val)) return [{ start: 0, end: 1440, off: false }];
    return null;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return [{ start: 0, end: 1440, off: false }];
    const ranges = [];
    for (const item of val) {
      if (typeof item === 'string') {
        ranges.push(...extractTimeRanges(item));
      } else if (item && typeof item === 'object') {
        const s = item.start ?? item.from ?? item.begin;
        const e = item.end ?? item.to ?? item.finish;
        if (typeof s === 'number' && typeof e === 'number') {
          if (item.off === false || item.status === 'on' || item.type === 'on') continue;
          ranges.push({ start: s <= 24 ? s * 60 : s, end: e <= 24 ? e * 60 : e });
        } else if (typeof s === 'string' && typeof e === 'string') {
          ranges.push(...extractTimeRanges(`${s}-${e}`));
        }
      }
    }
    if (ranges.length) return buildFullDaySlots(ranges);
  }
  return null;
}

async function fetchLvivFromFallback(kyiv) {
  const res = await fetch(LOE_FALLBACK_URL, {
    headers: { ...FETCH_HEADERS, Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();

  const todayMap = data?.today?.groups || data?.today?.queues || data?.today || data?.groups || data?.schedules?.today || {};
  const tomorrowMap = data?.tomorrow?.groups || data?.tomorrow?.queues || data?.tomorrow || data?.schedules?.tomorrow || {};
  const upd = formatUpdatedTime(data?.updatedAt || data?.updated, null);

  const result = {};
  for (const q of LVIV_QUEUES) {
    const todaySlots = parseSlotsFlexible(todayMap[q]);
    const tomorrowSlots = parseSlotsFlexible(tomorrowMap[q]) || [];
    if (todaySlots || tomorrowSlots.length) {
      result[q] = {
        today: todaySlots || [],
        tomorrow: tomorrowSlots,
        source: '4s.ova.net.ua',
        sourceUpdated: upd,
        tomorrowSource: tomorrowSlots.length ? '4s.ova.net.ua' : null,
        tomorrowUpdated: tomorrowSlots.length ? upd : null,
        stale: false,
      };
    }
  }
  if (!Object.keys(result).length) {
    throw new Error(`unrecognized fallback schema (keys: ${Object.keys(data || {}).join(',')})`);
  }
  return result;
}

async function fetchLvivQueues(kyiv) {
  let primary = null;
  let fallback = null;
  try {
    primary = await fetchLvivFromLoeApi(kyiv);
  } catch (err) {
    console.warn(`[Lviv LOE API] failed: ${err.message}`);
  }

  if (!primary?.hasExplicitToday || !primary?.hasExplicitTomorrow) {
    try {
      fallback = await fetchLvivFromFallback(kyiv);
    } catch (err) {
      console.warn(`[Lviv Fallback] failed: ${err.message}`);
    }
  }

  const merged = {};
  for (const q of LVIV_QUEUES) {
    let combined = combineDaySources([primary?.map?.[q], fallback?.[q]], kyiv);
    if ((!combined || !combined.today?.length) && primary?.hasMenu) {
      combined = {
        today: [{ start: 0, end: 1440, off: false }],
        tomorrow: combined?.tomorrow || [],
        source: 'loe.lviv.ua (без ГПВ)',
        sourceUpdated: null,
        tomorrowSource: combined?.tomorrowSource || null,
        tomorrowUpdated: combined?.tomorrowUpdated || null,
        stale: false,
      };
    }
    if (combined) merged[q] = combined;
  }
  return Object.keys(merged).length ? merged : null;
}

/* ==================== MERGE & WRITE ==================== */

async function readExisting() {
  try {
    return JSON.parse(await fs.readFile(OUTPUT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function mergeQueueWithFallback(fresh, prevQ, prevDoc, kyiv) {
  if (fresh && fresh.today?.length) {
    const hasFreshTomorrow = fresh.tomorrow?.length > 0;
    const keepPrevTomorrow = !hasFreshTomorrow && prevDoc?.tomorrowDate === kyiv.tomorrow.iso && prevQ?.tomorrow?.length > 0;
    return {
      today: fresh.today,
      tomorrow: hasFreshTomorrow ? fresh.tomorrow : keepPrevTomorrow ? prevQ.tomorrow : [],
      source: fresh.source,
      sourceUpdated: fresh.sourceUpdated ?? null,
      tomorrowSource: hasFreshTomorrow ? (fresh.tomorrowSource || fresh.source) : keepPrevTomorrow ? (prevQ.tomorrowSource || prevQ.source) : null,
      tomorrowUpdated: hasFreshTomorrow ? (fresh.tomorrowUpdated ?? fresh.sourceUpdated ?? null) : keepPrevTomorrow ? (prevQ.tomorrowUpdated ?? prevQ.sourceUpdated ?? null) : null,
      stale: false,
    };
  }

  if (prevDoc?.date === kyiv.today.iso && prevQ?.today?.length) {
    const hasFreshTomorrow = fresh?.tomorrow?.length > 0;
    return {
      ...prevQ,
      tomorrow: hasFreshTomorrow ? fresh.tomorrow : (prevQ.tomorrow || []),
      tomorrowSource: hasFreshTomorrow ? (fresh.tomorrowSource || fresh.source) : (prevQ.tomorrowSource || null),
      tomorrowUpdated: hasFreshTomorrow ? (fresh.tomorrowUpdated ?? null) : (prevQ.tomorrowUpdated ?? null),
      stale: true,
    };
  }

  if (prevDoc?.tomorrowDate === kyiv.today.iso && prevQ?.tomorrow?.length) {
    return {
      today: prevQ.tomorrow,
      tomorrow: fresh?.tomorrow?.length ? fresh.tomorrow : [],
      source: prevQ.tomorrowSource || prevQ.source,
      sourceUpdated: prevQ.tomorrowUpdated ?? prevQ.sourceUpdated ?? null,
      tomorrowSource: fresh?.tomorrow?.length ? (fresh.tomorrowSource || fresh.source) : null,
      tomorrowUpdated: fresh?.tomorrow?.length ? (fresh.tomorrowUpdated ?? null) : null,
      stale: true,
    };
  }

  return {
    today: [],
    tomorrow: fresh?.tomorrow?.length ? fresh.tomorrow : [],
    source: 'unavailable',
    sourceUpdated: null,
    tomorrowSource: fresh?.tomorrow?.length ? (fresh.tomorrowSource || fresh.source) : null,
    tomorrowUpdated: fresh?.tomorrow?.length ? (fresh.tomorrowUpdated ?? null) : null,
    stale: true,
  };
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

  const [cekFreshMap, dtekFreshMap, lvivFreshMap] = await Promise.all([
    fetchDniproOperator(DNIPRO_CEK_YASNO_URL, 'yasno/cek', DNIPRO_CEK_QUEUES, DNIPRO_CEK_FALLBACK_SOURCES, kyiv),
    fetchDniproOperator(DNIPRO_DTEK_YASNO_URL, 'yasno/dtek', DNIPRO_DTEK_QUEUES, DNIPRO_DTEK_FALLBACK_SOURCES, kyiv),
    fetchLvivQueues(kyiv),
  ]);

  const dniproCekQueues = {};
  for (const q of DNIPRO_CEK_QUEUES) {
    const prevQ = prev?.regions?.dnipro?.queues?.[q] || prev?.queues?.[q];
    dniproCekQueues[q] = mergeQueueWithFallback(cekFreshMap[q] || null, prevQ, prev, kyiv);
    console.log(`CEK ${q}: today=${dniproCekQueues[q].today.length}(${dniproCekQueues[q].source}) tomorrow=${dniproCekQueues[q].tomorrow.length}(${dniproCekQueues[q].tomorrowSource || '-'})`);
  }

  const dniproDtekQueues = {};
  for (const q of DNIPRO_DTEK_QUEUES) {
    const prevQ = prev?.regions?.dnipro_dtek?.queues?.[q];
    dniproDtekQueues[q] = mergeQueueWithFallback(dtekFreshMap[q] || null, prevQ, prev, kyiv);
    console.log(`DTEK ${q}: today=${dniproDtekQueues[q].today.length}(${dniproDtekQueues[q].source}) tomorrow=${dniproDtekQueues[q].tomorrow.length}(${dniproDtekQueues[q].tomorrowSource || '-'})`);
  }

  const lvivQueues = {};
  for (const q of LVIV_QUEUES) {
    const prevQ = prev?.regions?.lviv?.queues?.[q];
    lvivQueues[q] = mergeQueueWithFallback(lvivFreshMap?.[q] || null, prevQ, prev, kyiv);
  }
  console.log(`Lviv 4.1: today=${lvivQueues['4.1'].today.length}(${lvivQueues['4.1'].source}) tomorrow=${lvivQueues['4.1'].tomorrow.length}(${lvivQueues['4.1'].tomorrowSource || '-'})`);

  const next = {
    version: 3,
    date: kyiv.today.iso,
    dateShort: kyiv.today.short,
    tomorrowDate: kyiv.tomorrow.iso,
    tomorrowShort: kyiv.tomorrow.short,
    updatedAt: new Date().toISOString(),
    regions: {
      dnipro: { queues: dniproCekQueues },
      dnipro_dtek: { queues: dniproDtekQueues },
      lviv: { queues: lvivQueues },
    },
    queues: dniproCekQueues,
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
