// Proxy for the MTA TrainTime backend. Trims the payload and adds caching + CORS.
const UPSTREAM = 'https://backend-unified.mylirr.org/arrivals/';
const TIMEOUT_MS = 8000;

// Short edge cache on errors so an upstream outage doesn't fan out to every poll.
const fail = (res, status, error) => {
  res.setHeader('Cache-Control', 's-maxage=5');
  res.status(status).json({ error });
};

const ENTITIES = {
  amp: '&', nbsp: ' ', quot: '"', lt: '<', gt: '>', apos: "'",
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', bull: '\u2022',
};

// Single pass, so `&amp;#39;` becomes `&#39;` and is not decoded again.
const decode = (s) =>
  s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? m;
    const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });

// Upstream sometimes sends null for an alert's header or text.
const strip = (html) =>
  decode(
    String(html ?? '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\n{2,}/g, '\n')
    .trim();

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const station = String(req.query.station || 'HUN').toUpperCase();
  if (!/^[A-Z0-9]{2,4}$/.test(station)) {
    fail(res, 400, 'bad station code');
    return;
  }
  try {
    const r = await fetch(UPSTREAM + station, {
      headers: { 'Accept-Version': '3.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) {
      fail(res, 502, `upstream ${r.status}`);
      return;
    }
    const j = await r.json();
    const trains = (j.arrivals || []).map((a) => ({
      id: a.train_id,
      num: a.train_num,
      time: a.time,
      dir: a.direction,
      branch: a.branch,
      stops: a.stops || [],
      track: a.track || null,
      schedTrack: a.sched_track || null,
      trackChange: !!a.track_change,
      nonstandard: !!a.nonstandard_track,
      canceled: !!a.status?.canceled,
      held: !!a.status?.held,
      otp: typeof a.status?.otp === 'number' ? a.status.otp : null,
      otpAt: a.status?.otp_location || null,
      peak: a.peak_code === 'P',
    }));
    const alerts = (j.alerts || []).map((a) => ({
      status: a.status,
      header: strip(a.header),
      text: strip(a.text),
      branches: a.branches || [],
      planned: !!a.is_planned,
    }));
    res.setHeader('Cache-Control', 's-maxage=15, stale-while-revalidate=30');
    res.status(200).json({ station, fetchedAt: Math.floor(Date.now() / 1000), trains, alerts });
  } catch (e) {
    console.error('arrivals', station, e);
    if (e?.name === 'TimeoutError') fail(res, 504, 'upstream timeout');
    else fail(res, 502, 'upstream error');
  }
}
