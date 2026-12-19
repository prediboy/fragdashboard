/**
 * sellerAnalyticsService.js
 * 
 * Aggregates live buyer search demand, card views / opens, and WhatsApp conversion telemetry.
 * Focuses strictly on:
 * - What people are searching for & their search-to-card and search-to-buy rates
 * - Card Opens / Views per fragrance (what shoppers are exploring)
 * - Decant vs Full Bottle market demand split
 * - Which specific bottles buyers are clicking on most
 * - Which specific decants buyers are clicking on most
 */

import { supabase } from '../lib/supabaseClient.js';

let cachedAllLogs = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 45000; // 45s in-memory cache

/**
 * Fetch all raw telemetry rows (paginated to bypass Supabase 1,000-row limit)
 */
async function fetchTelemetryRows(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedAllLogs && (now - lastFetchTime) < CACHE_TTL_MS) {
    return cachedAllLogs;
  }

  let allRows = [];
  let page = 0;
  const pageSize = 1000;

  try {
    if (!supabase) {
      console.warn('[FragDashboard] Supabase client is unconfigured.');
      return [];
    }

    while (true) {
      const { data, error } = await supabase
        .from('wardrobe_logs')
        .select('created_at, session_id, umbrella_title, umbrella_season, liked_perfumes')
        .range(page * pageSize, (page + 1) * pageSize - 1)
        .order('created_at', { ascending: false });

      if (error || !data || data.length === 0) break;
      allRows = allRows.concat(data);
      if (data.length < pageSize) break;
      page++;
      if (page > 20) break;
    }

    cachedAllLogs = allRows;
    lastFetchTime = Date.now();
    return allRows;
  } catch (err) {
    console.error('[FragDashboard] Error loading telemetry:', err);
    return cachedAllLogs || [];
  }
}

export async function fetchSellerAnalyticsSummary(sinceIso = null) {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc('get_seller_analytics_summary', { since_ts: sinceIso });
  if (error) {
    console.error('[FragDashboard] fetchSellerAnalyticsSummary error:', error);
    return null;
  }
  return data;
}

export async function fetchWardrobeDashboardStats(sinceIso = null) {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc('get_wardrobe_dashboard_stats', { since_ts: sinceIso });
  if (error) {
    console.error('[FragDashboard] fetchWardrobeDashboardStats error:', error);
    return null;
  }
  return data;
}

function normalizePerfumeKey(str) {
  if (!str) return '';
  return str.toLowerCase()
    .replace(/\b(for him|for men|for women|edp|edt|parfum|extrait)\b/gi, '')
    .replace(/[^a-z0-9]/gi, '')
    .trim();
}

/**
 * Filter telemetry rows by timeline preset or custom date range
 */
function filterRowsByDate(rows, preset = '30d', customStart = null, customEnd = null) {
  const now = new Date();
  let startTime = null;
  let endTime = new Date(now.getTime() + 86400000); // include current day buffer

  if (preset === 'today') {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    startTime = today;
  } else if (preset === '7d') {
    startTime = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  } else if (preset === '14d') {
    startTime = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  } else if (preset === '30d') {
    startTime = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  } else if (preset === 'custom' && (customStart || customEnd)) {
    if (customStart) startTime = new Date(customStart);
    if (customEnd) {
      const endD = new Date(customEnd);
      endD.setHours(23, 59, 59, 999);
      endTime = endD;
    }
  }

  if (!startTime) return rows;

  return rows.filter(r => {
    if (!r.created_at) return false;
    const rowDate = new Date(r.created_at);
    return rowDate >= startTime && rowDate <= endTime;
  });
}

/**
 * Compute date bounds [sinceIso, untilIso] for presets and custom ranges
 */
function getDateBounds(preset = '30d', customStart = null, customEnd = null) {
  const now = new Date();
  if (preset === 'today') {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return { sinceIso: start.toISOString(), untilIso: null };
  }
  if (preset === 'yesterday') {
    const start = new Date(now);
    start.setDate(start.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setHours(23, 59, 59, 999);
    return { sinceIso: start.toISOString(), untilIso: end.toISOString() };
  }
  if (preset === 'custom' && (customStart || customEnd)) {
    const sinceIso = customStart ? new Date(customStart).toISOString() : null;
    let untilIso = null;
    if (customEnd) {
      const endD = new Date(customEnd);
      endD.setHours(23, 59, 59, 999);
      untilIso = endD.toISOString();
    }
    return { sinceIso, untilIso };
  }
  const daysMap = { '24h': 1, '7d': 7, '14d': 14, '30d': 30, '90d': 90 };
  const days = daysMap[preset];
  return {
    sinceIso: days ? new Date(Date.now() - days * 86400000).toISOString() : null,
    untilIso: null
  };
}

/**
 * Compute demand intelligence metrics for sellers (verified server-side RPCs)
 */
export async function getSellerDemandMetrics({
  preset = '30d',
  customStart = null,
  customEnd = null,
  forceRefresh = false
} = {}) {
  const { sinceIso, untilIso } = getDateBounds(preset, customStart, customEnd);

  if (supabase) {
    // Prefer exact get_fragdashboard_analytics RPC
    const { data: fd, error: fdErr } = await supabase.rpc('get_fragdashboard_analytics', {
      since_ts: sinceIso,
      until_ts: untilIso
    });

    if (!fdErr && fd && fd.totals) {
      const t = fd.totals;
      const totalSearches = t.total_searches || 0;
      const totalCardViews = t.total_card_views || 0;
      const totalWhatsAppClicks = t.total_whatsapp_clicks || 0;
      const bottleClicks = t.bottle_clicks || 0;
      const decantClicks = t.decant_clicks || 0;
      const totalSplit = bottleClicks + decantClicks;

      const bottlePercentage = totalSplit > 0 ? ((bottleClicks / totalSplit) * 100).toFixed(1) : '0.0';
      const decantPercentage = totalSplit > 0 ? ((decantClicks / totalSplit) * 100).toFixed(1) : '0.0';

      const searchInsights = (fd.search_insights || []).map((x) => {
        const searches = x.searches || 0;
        const whatsappClicks = x.whatsapp_clicks || 0;
        const share = totalSearches > 0 ? ((searches / totalSearches) * 100).toFixed(1) : '0.0';
        const conversionRate = searches > 0 ? Math.min(100, (whatsappClicks / searches) * 100).toFixed(1) : '0.0';
        return {
          query: x.query,
          searches,
          count: searches,
          share,
          cardViews: x.card_views || 0,
          zeroResultCount: x.zero_results || 0,
          whatsappClicks,
          conversionRate
        };
      });

      const topCardClicks = (fd.top_cards || []).map((x) => {
        const views = x.views || 0;
        const whatsappClicks = x.whatsapp_clicks || 0;
        const share = totalCardViews > 0 ? ((views / totalCardViews) * 100).toFixed(1) : '0.0';
        const conversionRate = views > 0 ? Math.min(100, (whatsappClicks / views) * 100).toFixed(1) : '0.0';
        return {
          name: x.name,
          brand: x.brand || '',
          format: x.format || 'bottle',
          views,
          cardViews: views,
          clicks: views,
          share,
          whatsappClicks,
          conversionRate,
          avgPrice: x.avg_price || 0
        };
      });

      const topBottles = (fd.top_bottles || []).map((x) => {
        const clicks = x.clicks || 0;
        const views = x.views || 0;
        const share = bottleClicks > 0 ? ((clicks / bottleClicks) * 100).toFixed(1) : '0.0';
        return {
          name: x.name,
          brand: x.brand || '',
          clicks,
          count: clicks,
          views,
          cardViews: views,
          share,
          avgPrice: x.avg_price || 0,
          viewToBuyRate: views > 0 ? Math.min(100, (clicks / views) * 100).toFixed(1) : null
        };
      });

      const topDecants = (fd.top_decants || []).map((x) => {
        const clicks = x.clicks || 0;
        const views = x.views || 0;
        const share = decantClicks > 0 ? ((clicks / decantClicks) * 100).toFixed(1) : '0.0';
        return {
          name: x.name,
          brand: x.brand || '',
          clicks,
          count: clicks,
          views,
          cardViews: views,
          share,
          avgPrice: x.avg_price || 0,
          viewToBuyRate: views > 0 ? Math.min(100, (clicks / views) * 100).toFixed(1) : null
        };
      });

      const dailyVelocity = (fd.daily_velocity || [])
        .slice(0, 14)
        .reverse()
        .map((d) => ({
          date: d.day,
          searches: d.searches || 0,
          clicks: d.clicks || 0,
          views: d.views || 0
        }));

      return {
        dateRange: preset,
        totalSearches,
        totalCardViews,
        totalWhatsAppClicks,
        totalBottleClicks: bottleClicks,
        totalDecantClicks: decantClicks,
        bottlePercentage,
        decantPercentage,
        searchInsights,
        topBottles,
        topDecants,
        topCardClicks,
        top10Cards: topCardClicks.slice(0, 10),
        dailyVelocity
      };
    }

    // Fallback to get_fragadmin_analytics RPC (already live in Supabase)
    const { data: fa, error: faErr } = await supabase.rpc('get_fragadmin_analytics', { since_ts: sinceIso });
    if (!faErr && fa && fa.totals) {
      const t = fa.totals;
      const totalSearches = t.total_searches || 0;
      const totalCardViews = t.total_card_clicks || 0;
      const totalWhatsAppClicks = t.total_whatsapp_clicks || 0;
      const bottleClicks = t.bottle_clicks || 0;
      const decantClicks = t.decant_clicks || 0;
      const totalSplit = bottleClicks + decantClicks;

      const bottlePercentage = totalSplit > 0 ? ((bottleClicks / totalSplit) * 100).toFixed(1) : '0.0';
      const decantPercentage = totalSplit > 0 ? ((decantClicks / totalSplit) * 100).toFixed(1) : '0.0';

      const searchInsights = (fa.top_searches || []).map((x) => {
        const searches = x.count || 0;
        const share = totalSearches > 0 ? ((searches / totalSearches) * 100).toFixed(1) : '0.0';
        return {
          query: x.query,
          searches,
          count: searches,
          share,
          cardViews: 0,
          zeroResultCount: x.zero_results || 0,
          whatsappClicks: 0,
          conversionRate: '0.0'
        };
      });

      const topDecants = (fa.top_decants || []).map((x) => {
        const clicks = x.clicks || 0;
        const share = decantClicks > 0 ? ((clicks / decantClicks) * 100).toFixed(1) : '0.0';
        return {
          name: x.perfume,
          brand: '',
          clicks,
          count: clicks,
          cardViews: 0,
          share,
          avgPrice: clicks > 0 && x.gmv > 0 ? Math.round(x.gmv / clicks) : 0,
          viewToBuyRate: null
        };
      });

      const decantNameSet = new Set(topDecants.map(d => (d.name || '').toLowerCase()));
      const topBottles = (fa.top_perfumes || [])
        .filter(x => !decantNameSet.has((x.perfume || '').toLowerCase()))
        .map((x) => {
          const clicks = x.clicks || 0;
          const share = bottleClicks > 0 ? ((clicks / bottleClicks) * 100).toFixed(1) : '0.0';
          return {
            name: x.perfume,
            brand: '',
            clicks,
            count: clicks,
            cardViews: 0,
            share,
            avgPrice: 0,
            viewToBuyRate: null
          };
        });

      const topCardClicks = (fa.top_perfumes || []).map((x) => {
        const views = x.clicks || 0;
        const share = totalCardViews > 0 ? ((views / totalCardViews) * 100).toFixed(1) : '0.0';
        return {
          name: x.perfume,
          brand: '',
          format: decantNameSet.has((x.perfume || '').toLowerCase()) ? 'decant' : 'bottle',
          views,
          cardViews: views,
          clicks: views,
          share,
          whatsappClicks: 0,
          conversionRate: '0.0',
          avgPrice: 0
        };
      });

      const dailyVelocity = (fa.daily || [])
        .slice(0, 14)
        .reverse()
        .map((d) => ({
          date: d.day,
          searches: d.events || 0,
          clicks: d.leads || 0,
          views: d.events || 0
        }));

      return {
        dateRange: preset,
        totalSearches,
        totalCardViews,
        totalWhatsAppClicks,
        totalBottleClicks: bottleClicks,
        totalDecantClicks: decantClicks,
        bottlePercentage,
        decantPercentage,
        searchInsights,
        topBottles,
        topDecants,
        topCardClicks,
        top10Cards: topCardClicks.slice(0, 10),
        dailyVelocity
      };
    }
  }

  return {
    dateRange: preset,
    totalSearches: 0,
    totalCardViews: 0,
    totalWhatsAppClicks: 0,
    totalBottleClicks: 0,
    totalDecantClicks: 0,
    bottlePercentage: '0.0',
    decantPercentage: '0.0',
    searchInsights: [],
    topBottles: [],
    topDecants: [],
    topCardClicks: [],
    top10Cards: [],
    dailyVelocity: []
  };
}

async function _legacyGetSellerDemandMetrics({
  preset = '30d',
  customStart = null,
  customEnd = null,
  forceRefresh = false
} = {}) {
  const rawRows = await fetchTelemetryRows(forceRefresh);
  const filteredRows = filterRowsByDate(rawRows, preset, customStart, customEnd);

  const sessionSearches = new Map();
  const sessionClicks = new Map();
  const sessionCardViews = new Map();
  const searchMap = new Map();
  const bottleClicks = [];
  const decantClicks = [];
  const cardViews = [];
  let totalSearchesCount = 0;

  for (const r of filteredRows) {
    const title = (r.umbrella_title || '').trim();
    const payload = Array.isArray(r.liked_perfumes) && r.liked_perfumes[0] ? r.liked_perfumes[0] : {};
    const sess = r.session_id || 'anon';

    if (title === 'EVENT:search_query') {
      const q = (payload.query || r.umbrella_season || '').toLowerCase().trim();
      if (q && q.length >= 2 && !q.startsWith('anchor:')) {
        totalSearchesCount++;
        if (!sessionSearches.has(sess)) sessionSearches.set(sess, new Set());
        sessionSearches.get(sess).add(q);

        if (!searchMap.has(q)) {
          searchMap.set(q, {
            query: q,
            searches: 0,
            sessions: new Set(),
            zeroResultCount: 0
          });
        }
        const entry = searchMap.get(q);
        entry.searches++;
        entry.sessions.add(sess);
        if (payload.results_count === 0) entry.zeroResultCount++;
      }
    } else if (title === 'EVENT:card_click') {
      const format = (payload.format || r.umbrella_season || 'bottle').toLowerCase().trim();
      const name = payload.name || payload.fragrance_name || 'Unknown Fragrance';
      const brand = payload.brand || '';
      const price = payload.price || null;
      const viewObj = {
        name,
        brand,
        format,
        price,
        session: sess,
        createdAt: r.created_at
      };

      if (!sessionCardViews.has(sess)) sessionCardViews.set(sess, []);
      sessionCardViews.get(sess).push(viewObj);
      cardViews.push(viewObj);
    } else if (title === 'EVENT:whatsapp_click') {
      const format = (payload.format || r.umbrella_season || 'bottle').toLowerCase().trim();
      const name = payload.name || payload.perfume_name || 'Unknown Fragrance';
      const brand = payload.brand || '';
      const price = payload.price || null;
      const clickObj = {
        name,
        brand,
        format,
        price,
        session: sess,
        createdAt: r.created_at
      };

      if (!sessionClicks.has(sess)) sessionClicks.set(sess, []);
      sessionClicks.get(sess).push(clickObj);

      if (format.includes('decant')) {
        decantClicks.push(clickObj);
      } else {
        bottleClicks.push(clickObj);
      }
    }
  }

  const totalWhatsAppClicks = bottleClicks.length + decantClicks.length;
  const totalCardViews = cardViews.length;

  // 1. Decant vs Full Bottle Split
  const bottlePercentage = totalWhatsAppClicks > 0
    ? ((bottleClicks.length / totalWhatsAppClicks) * 100).toFixed(1)
    : '80.0';
  const decantPercentage = totalWhatsAppClicks > 0
    ? ((decantClicks.length / totalWhatsAppClicks) * 100).toFixed(1)
    : '20.0';

  // Card Views by fragrance lookup (fuzzy normalized)
  const cardViewsByFragrance = new Map();
  const cardViewsNormalized = new Map();
  for (const cv of cardViews) {
    const rawKey = cv.brand && !cv.name.toLowerCase().includes(cv.brand.toLowerCase())
      ? `${cv.brand} ${cv.name}`
      : cv.name;
    cardViewsByFragrance.set(rawKey, (cardViewsByFragrance.get(rawKey) || 0) + 1);

    const normKey = normalizePerfumeKey(`${cv.brand} ${cv.name}`);
    cardViewsNormalized.set(normKey, (cardViewsNormalized.get(normKey) || 0) + 1);
  }

  // 2. What People Are Searching For & WhatsApp Conversion
  const searchInsights = [];
  for (const [q, data] of searchMap.entries()) {
    let whatsappClicksFromSearchers = 0;
    let cardViewsFromSearchers = 0;

    for (const sess of data.sessions) {
      if (sessionClicks.has(sess)) {
        whatsappClicksFromSearchers += sessionClicks.get(sess).length;
      }
      if (sessionCardViews.has(sess)) {
        cardViewsFromSearchers += sessionCardViews.get(sess).length;
      }
    }
    const convertingShoppers = Array.from(data.sessions).filter(s => sessionClicks.has(s)).length;
    const conversionRate = data.sessions.size > 0
      ? ((convertingShoppers / data.sessions.size) * 100).toFixed(1)
      : '0.0';

    searchInsights.push({
      query: q,
      searches: data.searches,
      uniqueShoppers: data.sessions.size,
      cardViews: cardViewsFromSearchers,
      whatsappClicks: whatsappClicksFromSearchers,
      conversionRate: parseFloat(conversionRate),
      unmetDemand: data.zeroResultCount > 0,
      share: totalSearchesCount > 0 ? ((data.searches / totalSearchesCount) * 100).toFixed(1) : '0.0'
    });
  }

  // Sort by search volume descending
  searchInsights.sort((a, b) => b.searches - a.searches);

  // 3. Top Clicked Full Bottles
  const bottleFreq = new Map();
  for (const b of bottleClicks) {
    const key = b.brand && !b.name.toLowerCase().includes(b.brand.toLowerCase())
      ? `${b.brand} ${b.name}`
      : b.name;
    if (!bottleFreq.has(key)) {
      bottleFreq.set(key, { name: key, brand: b.brand, clicks: 0, prices: [] });
    }
    const e = bottleFreq.get(key);
    e.clicks++;
    if (b.price) e.prices.push(b.price);
  }

  // Also include bottles that have card views even if WhatsApp clicks are low
  for (const [fragName, views] of cardViewsByFragrance.entries()) {
    if (!bottleFreq.has(fragName)) {
      bottleFreq.set(fragName, { name: fragName, brand: '', clicks: 0, prices: [] });
    }
  }

  const topBottles = Array.from(bottleFreq.values())
    .map(b => {
      const views = cardViewsByFragrance.get(b.name) 
        || cardViewsNormalized.get(normalizePerfumeKey(b.name))
        || cardViewsNormalized.get(normalizePerfumeKey(`${b.brand} ${b.name}`))
        || 0;
      return {
        name: b.name,
        brand: b.brand,
        cardViews: views,
        clicks: b.clicks,
        share: bottleClicks.length > 0 ? ((b.clicks / bottleClicks.length) * 100).toFixed(1) : '0.0',
        avgPrice: b.prices.length > 0 ? Math.round(b.prices.reduce((acc, curr) => acc + curr, 0) / b.prices.length) : null,
        viewToBuyRate: views > 0 ? ((b.clicks / views) * 100).toFixed(1) : null
      };
    })
    .sort((a, b) => b.clicks !== a.clicks ? b.clicks - a.clicks : b.cardViews - a.cardViews);

  // 4. Top Clicked Decants
  const decantFreq = new Map();
  for (const d of decantClicks) {
    const key = d.brand && !d.name.toLowerCase().includes(d.brand.toLowerCase())
      ? `${d.brand} ${d.name}`
      : d.name;
    if (!decantFreq.has(key)) {
      decantFreq.set(key, { name: key, brand: d.brand, clicks: 0, prices: [] });
    }
    const e = decantFreq.get(key);
    e.clicks++;
    if (d.price) e.prices.push(d.price);
  }

  const topDecants = Array.from(decantFreq.values())
    .map(d => {
      const views = cardViewsByFragrance.get(d.name)
        || cardViewsNormalized.get(normalizePerfumeKey(d.name))
        || cardViewsNormalized.get(normalizePerfumeKey(`${d.brand} ${d.name}`))
        || 0;
      return {
        name: d.name,
        brand: d.brand,
        cardViews: views,
        clicks: d.clicks,
        share: decantClicks.length > 0 ? ((d.clicks / decantClicks.length) * 100).toFixed(1) : '0.0',
        avgPrice: d.prices.length > 0 ? Math.round(d.prices.reduce((acc, curr) => acc + curr, 0) / d.prices.length) : null,
        viewToBuyRate: views > 0 ? ((d.clicks / views) * 100).toFixed(1) : null
      };
    })
    .sort((a, b) => b.clicks !== a.clicks ? b.clicks - a.clicks : b.cardViews - a.cardViews);

  // 5. Top Clicked Cards (Ranked by Card Opens / Detail Views)
  const cardClickMap = new Map();
  for (const cv of cardViews) {
    const rawKey = cv.brand && !cv.name.toLowerCase().includes(cv.brand.toLowerCase())
      ? `${cv.brand} ${cv.name}`
      : cv.name;

    if (!cardClickMap.has(rawKey)) {
      cardClickMap.set(rawKey, {
        name: rawKey,
        brand: cv.brand,
        format: cv.format || 'bottle',
        cardViews: 0,
        uniqueShoppers: new Set(),
        whatsappClicks: 0,
        prices: []
      });
    }
    const entry = cardClickMap.get(rawKey);
    entry.cardViews++;
    entry.uniqueShoppers.add(cv.session);
    if (cv.price) entry.prices.push(cv.price);
  }

  // Correlate with inbound whatsapp buy leads
  for (const c of [...bottleClicks, ...decantClicks]) {
    const rawKey = c.brand && !c.name.toLowerCase().includes(c.brand.toLowerCase())
      ? `${c.brand} ${c.name}`
      : c.name;
    if (cardClickMap.has(rawKey)) {
      cardClickMap.get(rawKey).whatsappClicks++;
    }
  }

  const topCardClicks = Array.from(cardClickMap.values())
    .map(c => {
      const avgPrice = c.prices.length > 0
        ? Math.round(c.prices.reduce((acc, curr) => acc + curr, 0) / c.prices.length)
        : null;
      const conversionRate = c.cardViews > 0
        ? ((c.whatsappClicks / c.cardViews) * 100).toFixed(1)
        : '0.0';
      return {
        name: c.name,
        brand: c.brand,
        format: c.format,
        cardViews: c.cardViews,
        uniqueShoppers: c.uniqueShoppers.size,
        whatsappClicks: c.whatsappClicks,
        conversionRate: parseFloat(conversionRate),
        avgPrice,
        share: totalCardViews > 0 ? ((c.cardViews / totalCardViews) * 100).toFixed(1) : '0.0'
      };
    })
    .sort((a, b) => b.cardViews !== a.cardViews ? b.cardViews - a.cardViews : b.whatsappClicks - a.whatsappClicks);

  // 6. Daily Search & Click Velocity
  const dayMap = {};
  const addDay = (dateStr, type) => {
    if (!dateStr) return;
    const d = new Date(dateStr);
    const dayKey = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    if (!dayMap[dayKey]) {
      dayMap[dayKey] = { date: dayKey, rawDate: d, searches: 0, clicks: 0, views: 0 };
    }
    if (type === 'search') dayMap[dayKey].searches++;
    if (type === 'click') dayMap[dayKey].clicks++;
    if (type === 'view') dayMap[dayKey].views++;
  };

  filteredRows.forEach(r => {
    const title = (r.umbrella_title || '').trim();
    if (title === 'EVENT:search_query') addDay(r.created_at, 'search');
    if (title === 'EVENT:whatsapp_click') addDay(r.created_at, 'click');
    if (title === 'EVENT:card_click') addDay(r.created_at, 'view');
  });

  const dailyVelocity = Object.values(dayMap)
    .sort((a, b) => a.rawDate - b.rawDate)
    .slice(-14);

  return {
    dateRange: preset,
    totalSearches: totalSearchesCount,
    totalCardViews,
    totalWhatsAppClicks,
    totalBottleClicks: bottleClicks.length,
    totalDecantClicks: decantClicks.length,
    bottlePercentage,
    decantPercentage,
    searchInsights,
    topBottles,
    topDecants,
    topCardClicks,
    top10Cards: topCardClicks.slice(0, 10),
    dailyVelocity
  };
}

/**
 * Search eligible in-stock underrated fragrances (rating >= 4.0) for Scent Discovery nomination
 */
export async function searchUnderratedCandidates(query = '') {
  if (!supabase || !query || query.trim().length < 3) return [];
  const q = query.trim();

  // Prefer server-side RPC (< 1 KB egress, enforces >= 3 sellers)
  const { data: rpcData, error: rpcErr } = await supabase.rpc('search_discovery_candidates', { p_query: q });
  if (!rpcErr && Array.isArray(rpcData)) {
    return rpcData;
  }

  const { data, error } = await supabase
    .from('fragrances')
    .select('id, name, brand, rating_value, in_seller_stock, community_sellers')
    .eq('in_seller_stock', true)
    .gte('rating_value', 4.0)
    .or(`name.ilike.%${q}%,brand.ilike.%${q}%`)
    .order('rating_value', { ascending: false })
    .limit(12);

  if (error) {
    console.error('[FragDashboard] searchUnderratedCandidates error:', error);
    return [];
  }
  return (data || [])
    .filter(f => Array.isArray(f.community_sellers) && f.community_sellers.length >= 3)
    .slice(0, 8);
}

/**
 * Fetch Scent Discovery pipeline + non-anonymous votes (slim egress)
 */
export async function fetchSellerDiscoveryNominations() {
  if (!supabase) return { liveToday: null, leaderboard: [], rows: [], tableMissing: false };
  const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

  const [todayRes, queueRes] = await Promise.all([
    supabase
      .from('daily_discoveries')
      .select('id, discovery_date, fragrance_id, fragrance_name, brand, seller_name, rating_value, status, votes_count, seller_count, clicks_30d')
      .eq('status', 'approved')
      .eq('discovery_date', todayIst)
      .limit(1),
    supabase
      .from('daily_discoveries')
      .select('id, discovery_date, fragrance_id, fragrance_name, brand, seller_name, rating_value, status, votes_count, seller_count, clicks_30d')
      .eq('status', 'pending')
      .is('discovery_date', null)
      .order('votes_count', { ascending: false })
      .order('clicks_30d', { ascending: true })
      .order('seller_count', { ascending: false })
      .order('rating_value', { ascending: false })
      .limit(220)
  ]);

  if (todayRes.error && queueRes.error) {
    return { liveToday: null, leaderboard: [], rows: [], tableMissing: true, error: queueRes.error.message };
  }

  const liveToday = (todayRes.data && todayRes.data[0]) || null;
  const leaderboard = queueRes.data || [];
  const allRows = [liveToday, ...leaderboard].filter(Boolean);
  const ids = allRows.map(r => r.id);

  let votesByDisc = {};
  if (ids.length > 0) {
    const { data: votes } = await supabase
      .from('discovery_votes')
      .select('discovery_id, voter_name, vote_weight')
      .in('discovery_id', ids);
    for (const v of votes || []) {
      if (!votesByDisc[v.discovery_id]) votesByDisc[v.discovery_id] = [];
      votesByDisc[v.discovery_id].push(v);
    }
  }

  const attachVoters = (r) => r ? { ...r, voters: votesByDisc[r.id] || [] } : null;
  return {
    liveToday: attachVoters(liveToday),
    leaderboard: leaderboard.map(attachVoters),
    rows: allRows.map(attachVoters),
    tableMissing: false
  };
}

/**
 * Toggle non-anonymous seller / FragSeeker vote
 */
export async function voteForDiscovery(discoveryId, voterName) {
  if (!supabase || !voterName?.trim()) return { ok: false, error: 'Select a verified seller identity first' };
  const { data, error } = await supabase.rpc('vote_discovery', {
    p_discovery_id: discoveryId,
    p_voter_name: voterName.trim()
  });
  if (error) return { ok: false, error: error.message };
  return { ok: true, data };
}

/**
 * Seed 20-day pipeline (unclicked 30d + most sellers + 4.0★+)
 */
export async function seedDiscoveryPipeline(days = 200) {
  if (!supabase) return { ok: false, error: 'Supabase not configured' };
  const { data, error } = await supabase.rpc('seed_discovery_pipeline', { p_days: days });
  if (error) return { ok: false, error: error.message };
  return { ok: true, data };
}

/**
 * Submit a Scent Discovery nomination (pending admin approval, rating >= 4.0 gate)
 */
export async function submitDiscoveryNomination({ fragrance, sellerName, pitch = '' }) {
  if (!supabase) return { ok: false, error: 'Supabase not configured' };
  if (!fragrance || !sellerName?.trim()) {
    return { ok: false, error: 'Please select a fragrance and your seller name.' };
  }
  if (Number(fragrance.rating_value || 0) < 4.0) {
    return { ok: false, error: 'Only verified scents rated 4.0★+ on Fragrantica can be nominated.' };
  }

  const autoPitch = pitch?.trim()
    || `Rated ${Number(fragrance.rating_value).toFixed(2)}★ on Fragrantica — community pick.`;

  const sellerCount = fragrance.seller_count
    || (Array.isArray(fragrance.community_sellers) ? fragrance.community_sellers.length : 3);

  const { data, error } = await supabase
    .from('daily_discoveries')
    .insert({
      fragrance_id: fragrance.id,
      fragrance_name: fragrance.name,
      brand: fragrance.brand || '',
      seller_name: sellerName.trim(),
      pitch: autoPitch,
      rating_value: fragrance.rating_value,
      seller_count: sellerCount,
      status: 'pending',
      votes_count: 0
    })
    .select()
    .single();

  if (error) {
    return { ok: false, error: error.message };
  }
  // Automatically record proposer's transparent vote
  await voteForDiscovery(data.id, sellerName.trim());
  return { ok: true, row: data };
}
